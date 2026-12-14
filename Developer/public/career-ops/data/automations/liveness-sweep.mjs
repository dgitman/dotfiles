// Daily liveness sweep of the postings career-ops is still holding: pending lines in data/pipeline.md and tracker rows
// in Evaluated. Runs node check-liveness.mjs over their URLs, then fixes what it can and reports what it cannot.
//   node data/automations/liveness-sweep.mjs [--dry-run]
// Fixed by this script: an expired pending item moves to Processed as expired; an expired Evaluated row goes to
// Discarded through set-status.mjs. A closed Applied row goes to Rejected once the application is more than
// APPLIED_REJECT_DAYS old (for Applied rows, "closed" also covers a posting that has read uncertain for
// APPLIED_UNCERTAIN_DAYS runs in a row) (applied date from the Notes, else status-log.tsv, else the row's Date: the same resolver
// followup-cadence.mjs uses); a younger one is only reported (a NOTIFY: line the first time it reads as expired, since
// employers often close the listing while still reviewing applicants). Interview and every other status are never
// touched.
// Printed for the daily job to turn into a popup: NOTIFY: lines (a posting that stayed unreadable for 3 days, or a
// batch of expiries too large to trust). A run that cannot check anything exits 1 so the job shows its error popup.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withPipelineLock } from '../../pipeline-lock.mjs';
import { splitTrackerCells, extractCellUrl } from '../../tracker-parse.mjs';
import { resolveAppliedDate, statusLogAppliedDates } from '../../followup-cadence.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(DIR, '..', '..');
const PIPELINE = join(ROOT, 'data', 'pipeline.md');
const TRACKER = join(ROOT, 'data', 'applications.md');
const STATE = join(DIR, 'liveness-state.json');
const MAX_AUTO_EXPIRE = 15; // more expiries than this in one run looks like a network or ATS problem, not real closures
const APPLIED_REJECT_DAYS = 30; // a closed Applied posting older than this many days since applying -> Rejected
const APPLIED_UNCERTAIN_DAYS = 7; // for Applied rows, this many consecutive uncertain runs counts as closed
const UNCERTAIN_NOTIFY_AT = 3; // consecutive daily runs before an unreadable posting is worth a popup
const DRY = process.argv.includes('--dry-run');
const today = new Date().toISOString().slice(0, 10);
const need = (ok, msg) => { if (!ok) throw new Error(msg); };
const SAFE_URL = /^https:\/\/[^\s'"`$;&|<>()\\]+$/;

export function pendingItems(text) {
  return text.split('\n').filter((l) => l.startsWith('- [ ] ')).map((l) => {
    const [url, company = '', role = ''] = l.slice(6).split('|').map((x) => x.trim());
    return { url, company, role, line: l };
  }).filter((i) => SAFE_URL.test(i.url));
}

export function evaluatedRows(text, status = 'Evaluated') {
  const lines = text.split('\n');
  const head = lines.find((l) => /^\|\s*#\s*\|/.test(l));
  need(head, 'tracker header row not found');
  const idx = Object.fromEntries(splitTrackerCells(head).map((c, i) => [c.trim().toLowerCase(), i]));
  for (const k of ['#', 'date', 'company', 'role', 'status']) need(idx[k] !== undefined, `tracker column ${k} not found`);
  const rows = [];
  for (const l of lines) {
    if (!/^\|\s*\d+\s*\|/.test(l)) continue;
    const c = splitTrackerCells(l);
    if ((c[idx.status] || '').trim() !== status) continue;
    let url = idx.url !== undefined ? extractCellUrl(c[idx.url] || '') : '';
    if (!url && idx.report !== undefined) {
      const m = (c[idx.report] || '').match(/\(([^)]+\.md)\)/);
      const f = m && join(ROOT, 'data', m[1]);
      if (f && existsSync(f)) {
        const u = readFileSync(f, 'utf8').slice(0, 3000).match(/\*\*URL:\*\*\s*(\S+)/);
        url = u ? u[1] : '';
      }
    }
    if (SAFE_URL.test(url || '')) rows.push({ num: c[idx['#']].trim(), date: c[idx.date].trim(), notes: idx.notes !== undefined ? c[idx.notes] || '' : '', company: c[idx.company].trim(), role: c[idx.role].trim(), url });
  }
  return rows;
}

const LINE = /^(?:✅|❌|⚠️)\s+(active|expired|uncertain)\s+(?:\(\w+\)\s+)?(https:\/\/\S+)/;
export function parseLiveness(stdout) {
  const out = new Map();
  for (const l of stdout.split('\n')) { const m = l.match(LINE); if (m) out.set(m[2], m[1]); }
  return out;
}

function loadState() {
  try { return JSON.parse(readFileSync(STATE, 'utf8')); } catch { return {}; }
}
function saveState(s) {
  writeFileSync(`${STATE}.tmp`, JSON.stringify(s, null, 1));
  renameSync(`${STATE}.tmp`, STATE);
}

async function main() {
  const pending = pendingItems(readFileSync(PIPELINE, 'utf8'));
  const trackerText = readFileSync(TRACKER, 'utf8');
  const rows = evaluatedRows(trackerText);
  const applied = evaluatedRows(trackerText, 'Applied');
  // LinkedIn is checked at most once per posting per run by the project rules, so this sweep never touches it.
  const urls = [...new Set([...pending, ...rows, ...applied].map((x) => x.url))].filter((u) => !/(^|\.)linkedin\.com\//.test(new URL(u).host));
  console.log(`checking ${urls.length} posting(s): ${pending.length} pending, ${rows.length} Evaluated, ${applied.length} Applied`);
  if (!urls.length) return;

  const tmp = join(process.env.TMPDIR || '/tmp', `liveness-${process.pid}.txt`);
  writeFileSync(tmp, urls.join('\n') + '\n');
  const r = spawnSync('node', ['check-liveness.mjs', '--file', tmp, '--throttle'], { cwd: ROOT, encoding: 'utf8', timeout: 25 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
  // check-liveness.mjs exits 1 whenever a URL is expired or uncertain; that is a result, not a failure.
  need(r.status === 0 || r.status === 1, `check-liveness.mjs exited ${r.status ?? r.signal}`);
  const verdict = parseLiveness(r.stdout);
  need(verdict.size >= Math.ceil(urls.length * 0.5), `check-liveness.mjs returned ${verdict.size} verdicts for ${urls.length} URLs`);

  const expired = urls.filter((u) => verdict.get(u) === 'expired');
  // The mass-expiry guard counts only postings this script would change; closed Applied postings are report-only.
  const fixable = new Set([...pending, ...rows].map((x) => x.url));
  const fixableExpired = expired.filter((u) => fixable.has(u));
  const state = loadState();
  const next = {};
  for (const u of urls) {
    if (verdict.get(u) === 'uncertain') next[u] = { days: (state[u]?.days || 0) + 1, first: state[u]?.first || today };
  }
  // Closed Applied rows past APPLIED_REJECT_DAYS since applying are changed too, so they count toward the guard.
  let slDates = new Map();
  try { slDates = statusLogAppliedDates(readFileSync(join(ROOT, 'data', 'status-log.tsv'), 'utf8')); } catch {}
  const ageDays = (iso) => Math.floor((Date.parse(today) - Date.parse(iso)) / 864e5);
  const unreadable = (u) => (next[u]?.days || 0) >= APPLIED_UNCERTAIN_DAYS;
  const closedApplied = applied.filter((a) => expired.includes(a.url) || unreadable(a.url)).map((a) => {
    const { appliedDate, appDateSource } = resolveAppliedDate(a, slDates.get(a.num) || slDates.get(Number(a.num)) || null);
    const age = appliedDate && /^\d{4}-\d{2}-\d{2}$/.test(appliedDate) ? ageDays(appliedDate) : NaN;
    return { ...a, appliedDate, appDateSource, age, why: expired.includes(a.url) ? 'posting closed' : `posting unreadable ${next[a.url].days} days in a row` };
  });
  const toReject = closedApplied.filter((a) => a.age > APPLIED_REJECT_DAYS);

  const guarded = fixableExpired.length + toReject.length > MAX_AUTO_EXPIRE;
  if (guarded) {
    console.log(`NOTIFY: ${fixableExpired.length + toReject.length} postings read as expired in one run; changed nothing (check the network or the ATS)`);
  } else {
    const gone = pending.filter((p) => expired.includes(p.url));
    // Read and write under the pipeline lock: the scanners append to this file while this runs.
    if (gone.length) await withPipelineLock(PIPELINE, () => {
      let text = readFileSync(PIPELINE, 'utf8');
      for (const item of gone) {
        const done = `- [x] ~~${item.url} | ${item.company} | ${item.role}~~ — posting expired (auto liveness check ${today})`;
        console.log(`FIXED: pipeline ${item.company} | ${item.role} -> Processed (expired)`);
        if (!DRY) text = text.replace(item.line, '').replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '\n') + done + '\n';
      }
      if (!DRY) writeFileSync(PIPELINE, text);
    }, { timeoutMs: 60_000 });
    for (const row of rows.filter((x) => expired.includes(x.url))) {
      console.log(`FIXED: tracker #${row.num} ${row.company} | ${row.role} -> Discarded (posting closed)`);
      if (DRY) continue;
      const s = spawnSync('node', ['set-status.mjs', '--row', row.num, 'Discarded', '--note', `Posting closed (auto liveness check ${today})`], { cwd: ROOT, encoding: 'utf8' });
      if (s.status !== 0) console.log(`NOTIFY: could not set tracker #${row.num} (${row.company}) to Discarded: ${(s.stderr || s.stdout).split('\n')[0]}`);
    }
  }

  // Applied rows: closed and older than APPLIED_REJECT_DAYS -> Rejected; younger ones are reported, with a popup once
  // per posting the first run it reads as expired.
  if (!guarded) {
    for (const a of toReject) {
      console.log(`FIXED: tracker #${a.num} ${a.company} | ${a.role} -> Rejected (${a.why}, applied ${a.appliedDate}, ${a.age}d, no response)`);
      if (DRY) continue;
      const s = spawnSync('node', ['set-status.mjs', '--row', a.num, 'Rejected', '--expect-status', 'Applied', '--note', `No response; ${a.why}, ${a.age}d after applying ${a.appliedDate} (auto liveness check ${today})`], { cwd: ROOT, encoding: 'utf8' });
      if (s.status !== 0) console.log(`NOTIFY: could not set tracker #${a.num} (${a.company}) to Rejected: ${(s.stderr || s.stdout).split('\n')[0]}`);
    }
  }
  const rejected = new Set(guarded ? [] : toReject.map((a) => a.url));
  const reportOnly = closedApplied.filter((a) => !rejected.has(a.url) && expired.includes(a.url));
  const seenClosed = new Set(state.__appliedExpired || []);
  const newlyClosed = reportOnly.filter((a) => !seenClosed.has(a.url));
  for (const a of reportOnly) console.log(`APPLIED-CLOSED: #${a.num} ${a.company} | ${a.role}${seenClosed.has(a.url) ? '' : ' (new)'}`);
  if (newlyClosed.length) {
    const names = newlyClosed.slice(0, 3).map((a) => `${a.company} #${a.num}`).join(', ');
    console.log(`NOTIFY: ${newlyClosed.length} Applied posting(s) newly closed: ${names}${newlyClosed.length > 3 ? ', ...' : ''} (status unchanged; see daily.log)`);
  }

  for (const [u, v] of Object.entries(next)) {
    if (v.days === UNCERTAIN_NOTIFY_AT) {
      const who = [...pending, ...rows, ...applied].find((x) => x.url === u);
      console.log(`NOTIFY: ${who?.company || u} ${who?.role || ''} unreadable for ${v.days} days; check by hand`.replace(/\s+/g, ' '));
    }
  }
  const active = urls.filter((u) => verdict.get(u) === 'active').length;
  console.log(`active ${active}, expired ${expired.length}, uncertain ${Object.keys(next).length}`);
  if (!DRY) saveState({ ...next, __appliedExpired: reportOnly.map((a) => a.url) });
}

try { await main(); } catch (e) { console.error(`liveness sweep failed: ${e.message}`); process.exit(1); }

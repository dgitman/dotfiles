// Weekly content audit of portals.yml: runs audit-portals.mjs --json and reports boards that newly broke.
//   node data/automations/portal-audit.mjs [--dry-run]
// This script fixes nothing. portals.yml is edited by hand and rewritten by the web app, so an unattended edit could
// clobber either; it only reports. A problem is an enabled board that errors, answers with zero postings, or has no
// provider and no scan_method (scan.mjs would skip it silently), plus a board that lost half its postings since the
// last run. Boards handed to the agent with scan_method: websearch are expected to have no provider and are ignored.
// Printed for the daily job to turn into a popup: NOTIFY: lines, only for problems that were not in the last run.
// The first run records a baseline and reports the count once. A run that cannot audit exits 1 for the error popup.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffAgainstBaseline } from '../../audit-portals.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(DIR, '..', '..');
const STATE = join(DIR, 'portal-audit-state.json');
const DRY = process.argv.includes('--dry-run');
const need = (ok, msg) => { if (!ok) throw new Error(msg); };

export function problemsOf(rows) {
  const out = {};
  for (const r of rows) {
    if (r.verdict === 'error' || r.verdict === 'empty') out[r.name] = r.verdict;
    else if (r.verdict === 'no-provider' && !/websearch/.test(r.detail || '')) out[r.name] = r.verdict;
  }
  return out;
}

function main() {
  const r = spawnSync('node', ['audit-portals.mjs', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 20 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  need(r.status === 0 || r.status === 1, `audit-portals.mjs exited ${r.status ?? r.signal}`);
  let rows;
  try { rows = JSON.parse(r.stdout); } catch { throw new Error('audit-portals.mjs did not print JSON'); }
  need(Array.isArray(rows) && rows.length > 0, 'audit-portals.mjs returned no rows');

  let prev = null;
  try { prev = JSON.parse(readFileSync(STATE, 'utf8')); } catch { /* first run */ }
  const problems = problemsOf(rows);
  const counts = rows.map((x) => ({ name: x.name, count: x.count }));

  if (!prev) {
    console.log(`baseline recorded: ${rows.length} boards, ${Object.keys(problems).length} with a problem`);
    console.log(`NOTIFY: portal audit baseline: ${Object.keys(problems).length} of ${rows.length} boards have a problem. Run node audit-portals.mjs --summary`);
  } else {
    const fresh = Object.entries(problems).filter(([n, v]) => prev.problems?.[n] !== v);
    const drops = diffAgainstBaseline(rows, prev.counts || []);
    for (const [n, v] of fresh.slice(0, 3)) console.log(`NOTIFY: portal ${n} is now ${v}`);
    for (const d of drops.slice(0, 3)) console.log(`NOTIFY: portal ${d.name} lost ${Math.round((d.lost / d.before) * 100)}% of its postings (${d.before} to ${d.after})`);
    const more = fresh.length + drops.length - Math.min(fresh.length, 3) - Math.min(drops.length, 3);
    if (more > 0) console.log(`NOTIFY: ${more} more portal problem(s); run node audit-portals.mjs --summary`);
    console.log(`audited ${rows.length} boards: ${Object.keys(problems).length} with a problem, ${fresh.length} new, ${drops.length} dropped`);
  }
  if (!DRY) {
    writeFileSync(`${STATE}.tmp`, JSON.stringify({ at: new Date().toISOString(), problems, counts }, null, 1));
    renameSync(`${STATE}.tmp`, STATE);
  }
}

try { main(); } catch (e) { console.error(`portal audit failed: ${e.message}`); process.exit(1); }

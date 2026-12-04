// Weekly sort of the keyword lists in portals.yml (order and inline tags only, never entry content).
//   node data/automations/sort-lists.mjs [--dry-run] [--file <portals.yml>]
// Lists: title_filter.positive, title_filter.negative, location_filter.always_allow, .allow, .block.
// Sort key: entry text without a word:/stem: prefix or leading punctuation, case-insensitive; stable.
// A comment line directly above an entry travels with it. Group-header comments that a sort would scatter
// ("# -- ... --" in title lists, any single-line comment in location_filter.block) become an inline tag
// "# [header]" on each entry under them. Text before the first entry and after the last one stays put.
// Safety: dry-run prints a diff and writes nothing; the entry multiset and the parsed YAML (modulo list order)
// must match before and after; a second sort of the output must change nothing; the file must not change
// during the run; backup in data/automations/sort-backups/; lock dir + atomic rename.
// Prints "CHANGED:"/"unchanged". Exit 1 on any failure (the daily job turns that into an error popup).
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, readdirSync, statSync, copyFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import * as yaml from 'js-yaml';
import { getCareerOpsRoot } from '../../path-resolver.mjs';

const TARGETS = [
  { path: ['title_filter', 'positive'], headers: 'dashed' },
  { path: ['title_filter', 'negative'], headers: 'dashed' },
  { path: ['location_filter', 'always_allow'], headers: 'dashed' },
  { path: ['location_filter', 'allow'], headers: 'dashed' },
  { path: ['location_filter', 'block'], headers: 'all' },
];
const sha = (s) => createHash('sha256').update(s).digest('hex');
const indentOf = (l) => l.match(/^\s*/)[0].length;
const isComment = (l) => /^\s*#/.test(l);
const isBlank = (l) => l.trim() === '';
const isEntry = (l) => /^\s*-\s+\S/.test(l);

export function parseEntry(line) {
  let rest = line.replace(/^\s*-\s+/, '');
  let value;
  if (rest[0] === '"' || rest[0] === "'") {
    const q = rest[0];
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === '\\' && q === '"') { i += 2; continue; }
      if (rest[i] === q) { if (q === "'" && rest[i + 1] === "'") { i += 2; continue; } break; }
      i++;
    }
    value = rest.slice(1, i);
  } else value = rest.replace(/\s+#.*$/, '').trim();
  return value;
}
export const sortKey = (v) => v.replace(/^(word|stem):/i, '').replace(/^[^\p{L}\p{N}]+/u, '').toLowerCase();

function findList(lines, path) {
  // Walk the key path by indentation; return {keyIdx, keyIndent} of the final key.
  let from = 0, minIndent = -1, idx = -1;
  for (const k of path) {
    idx = -1;
    let parentIndent = minIndent;
    for (let i = from; i < lines.length; i++) {
      const l = lines[i];
      if (isBlank(l) || isComment(l)) continue;
      const ind = indentOf(l);
      if (parentIndent >= 0 && ind <= parentIndent && i > from) break;
      if (new RegExp(`^\\s*${k}:\\s*(#.*)?$`).test(l) && (parentIndent < 0 || ind > parentIndent) && (minIndent < 0 || ind > minIndent)) { idx = i; minIndent = ind; break; }
    }
    if (idx < 0) return null;
    from = idx + 1;
  }
  return { keyIdx: idx, keyIndent: minIndent };
}

export function sortText(text) {
  const nl = text.endsWith('\n');
  const lines = text.split('\n');
  const out = lines.slice();
  // Process bottom-up so earlier line indices stay valid.
  const found = TARGETS.map((t) => ({ t, loc: findList(lines, t.path) })).filter((x) => x.loc).sort((a, b) => b.loc.keyIdx - a.loc.keyIdx);
  for (const { t, loc } of found) {
    let end = loc.keyIdx + 1;
    let lastEntry = -1, firstEntry = -1;
    for (let i = loc.keyIdx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (isBlank(l) || isComment(l)) { end = i + 1; continue; }
      if (isEntry(l) && indentOf(l) >= loc.keyIndent) { if (firstEntry < 0) firstEntry = i; lastEntry = i; end = i + 1; continue; }
      break;
    }
    if (firstEntry < 0) continue;
    if (t.headers === 'all') while (firstEntry > loc.keyIdx + 1 && isComment(lines[firstEntry - 1])) firstEntry--;
    // body = firstEntry..lastEntry. Parse into entries with prefaces.
    const entries = [];
    let preface = [], tag = '';
    for (let i = firstEntry; i <= lastEntry; i++) {
      const l = lines[i];
      if (isBlank(l)) continue;
      if (isComment(l)) {
        const body = l.replace(/^\s*#\s*/, '').trim();
        const dashed = /^--.*--$/.test(body);
        const nextIsEntryDirect = i + 1 <= lastEntry && isEntry(lines[i + 1]);
        if (dashed || (t.headers === 'all' && nextIsEntryDirect && preface.length === 0 && !/^\[/.test(body))) {
          if (dashed || t.headers === 'all') { tag = body.replace(/^-+\s*/, '').replace(/\s*-+$/, '').replace(/\s*\(.*$/, '').trim(); preface = []; continue; }
        }
        preface.push(l); continue;
      }
      let line = l;
      if (tag && !line.includes(`[${tag}]`)) {
        line = /\s#\s/.test(line) || /\s#$/.test(line) ? `${line}; [${tag}]` : `${line}  # [${tag}]`;
      }
      entries.push({ preface, line, key: sortKey(parseEntry(l)), val: parseEntry(l), i: entries.length });
      preface = [];
    }
    entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.i - b.i));
    const body = entries.flatMap((e) => [...e.preface, e.line]);
    // Comments left in `preface` after the last entry cannot happen (body ends at lastEntry).
    out.splice(firstEntry, lastEntry - firstEntry + 1, ...body);
    // line indices of lower lists are untouched because we go bottom-up and the body length may differ only
    // by removed header/blank lines, which only shifts lines below this list (already processed).
    lines.splice(firstEntry, lastEntry - firstEntry + 1, ...body);
  }
  return out.join('\n') + (nl && !out.join('\n').endsWith('\n') ? '' : '');
}

function getPath(o, p) { return p.reduce((a, k) => (a == null ? a : a[k]), o); }
function verify(before, after) {
  const a = yaml.load(before), b = yaml.load(after);
  const norm = (doc) => {
    const c = structuredClone(doc);
    for (const t of TARGETS) {
      const parent = getPath(c, t.path.slice(0, -1));
      const k = t.path[t.path.length - 1];
      if (parent && Array.isArray(parent[k])) parent[k] = parent[k].map(String).sort();
    }
    return JSON.stringify(c);
  };
  if (norm(a) !== norm(b)) throw new Error('verify failed: parsed YAML differs beyond list order');
  const vals = (txt) => txt.split('\n').filter(isEntry).map(parseEntry).sort().join('\n');
  if (vals(before) !== vals(after)) throw new Error('verify failed: entry set differs');
  if (sortText(after) !== after) throw new Error('verify failed: second sort changes the output (not idempotent)');
}


// ---- tracked_companies: sort entries inside each section; section headers and stray comments stay in place ----
const NAME_RE = /^  - name:\s*(.*?)\s*$/;
const companyKey = (line) => line.match(NAME_RE)[1].replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '').toLowerCase();

export function sortCompanies(text) { return sortNamedList(text, 'tracked_companies', true); }
export function sortNamedList(text, key, sections = false) {
  const lines = text.split('\n');
  const s = lines.indexOf(`${key}:`);
  if (s < 0) return text;
  let e = lines.findIndex((l, i) => i > s && /^\S/.test(l) && !l.startsWith('#'));
  if (e < 0) e = lines.length;
  // A line at column 0 (comment) ends the list region for our purposes.
  const cut = lines.findIndex((l, i) => i > s && /^\S/.test(l));
  if (cut >= 0 && cut < e) e = cut;
  const region = lines.slice(s + 1, e);
  const out = [];
  let i = 0;
  const lastNameIdx = region.map((l, n) => (NAME_RE.test(l) ? n : -1)).reduce((m, n) => Math.max(m, n), -1);
  const useBlank = region.slice(0, Math.max(lastNameIdx, 0)).some(isBlank); // keep the list's own separator style
  // Split into fixed lines (blanks, headers, standalone comments) and units (comment run + entry + body).
  const flush = (units) => {
    units.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.i - b.i));
    return units;
  };
  let units = [];
  const emit = () => { // write units back separated by one blank line, into `out`
    const sorted = flush(units);
    sorted.forEach((u, n) => { out.push(...u.lines); if (n < sorted.length - 1 && useBlank) out.push(''); });
    units = [];
  };
  while (i < region.length) {
    const l = region[i];
    if (isBlank(l)) {
      // blank lines between units are re-created by emit(); blank lines elsewhere are kept as fixed lines
      let j = i; while (j < region.length && isBlank(region[j])) j++;
      const between = units.length > 0 && j < region.length && (NAME_RE.test(region[j]) || (isComment(region[j]) && indentOf(region[j]) === 2 && !/^\s*#\s*--/.test(region[j])));
      if (!between && !(units.length === 0)) { emit(); }
      if (!between) out.push(...region.slice(i, j));
      i = j; continue;
    }
    // comment run directly above an entry
    let j = i; const run = [];
    while (j < region.length && isComment(region[j])) { run.push(region[j]); j++; }
    const attaches = run.length > 0 && j < region.length && NAME_RE.test(region[j])
      && indentOf(region[i]) === 2 && !run.some((c) => /^\s*#\s*--/.test(c) || /^\s*#\s+(- name:|[a-z_]+:)/.test(c));
    if (run.length > 0 && !attaches) { if (units.length) emit(); out.push(...run); i = j; continue; }
    if (NAME_RE.test(region[j])) {
      const body = [...run, region[j]];
      let k = j + 1;
      while (k < region.length && !isBlank(region[k]) && indentOf(region[k]) >= 4) { body.push(region[k]); k++; }
      units.push({ lines: body, key: companyKey(region[j]), i: units.length });
      i = k; continue;
    }
    // anything else: fixed line
    if (units.length) emit();
    out.push(l); i++;
  }
  if (units.length) emit();
  return [...lines.slice(0, s + 1), ...(sections ? sortSections(out) : out), ...lines.slice(e)].join('\n');
}

// Sort the "  # -- Title --" sections by title (case-insensitive, stable). Text before the first header stays on top.
const SECTION_RE = /^  # --/;
const sectionTitle = (h) => h.replace(/^\s*#\s*--\s*/, '').replace(/\s*--\s*$/, '').trim().toLowerCase();
export function sortSections(region) {
  const starts = region.map((l, i) => (SECTION_RE.test(l) ? i : -1)).filter((i) => i >= 0);
  if (starts.length < 2) return region;
  const pre = region.slice(0, starts[0]);
  let tailBlanks = 0;
  for (let i = region.length - 1; i >= 0 && isBlank(region[i]); i--) tailBlanks++;
  const secs = starts.map((st, n) => {
    let body = region.slice(st, n + 1 < starts.length ? starts[n + 1] : region.length);
    while (body.length && isBlank(body[body.length - 1])) body.pop();
    return { lines: body, key: sectionTitle(region[st]), i: n };
  });
  secs.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.i - b.i));
  const out = [...pre];
  while (out.length && isBlank(out[out.length - 1])) out.pop();
  if (out.length) out.push('');
  secs.forEach((sec, n) => { out.push(...sec.lines); if (n < secs.length - 1) out.push(''); });
  for (let i = 0; i < tailBlanks; i++) out.push('');
  return out;
}

const verifyCompanies = (b, a) => verifyNamedList('tracked_companies', true, b, a);
const verifyDayforce = (b, a) => verifyNamedList('dayforce_boards', false, b, a);
const verifyQueries = (b, a) => verifyNamedList('search_queries', false, b, a);
function verifyNamedList(KEY, sections, before, after) {
  const a = yaml.load(before), b = yaml.load(after);
  const key = (x) => JSON.stringify(x);
  const rest = (d) => { const c = structuredClone(d); delete c[KEY]; return key(c); };
  if (rest(a) !== rest(b)) throw new Error(`verify failed: YAML outside ${KEY} changed`);
  const ea = (a[KEY] || []).map(key).sort(), eb = (b[KEY] || []).map(key).sort();
  if (ea.length !== eb.length || ea.some((x, n) => x !== eb[n])) throw new Error(`verify failed: ${KEY} entry set differs`);
  const fixed = (t) => t.split('\n').filter((l) => /^\s*#\s*--/.test(l) || (isComment(l) && indentOf(l) === 2)).join('\n');
  const ord = (t) => t.split('\n').filter((l) => /^  # --/.test(l)).join('\n');
  const tcRegion = (t) => { const ls = t.split('\n'); const a = ls.indexOf(`${KEY}:`); const b = ls.findIndex((l, i) => i > a && /^\S/.test(l)); return ls.slice(a, b < 0 ? ls.length : b); };
  const hdrs = (t) => tcRegion(t).filter((l) => /^  # --/.test(l));
  if (hdrs(before).slice().sort().join('\n') !== hdrs(after).slice().sort().join('\n')) throw new Error('verify failed: section headers changed');
  const titles = hdrs(after).map(sectionTitle);
  if (sections && titles.some((x, n) => n && titles[n - 1] > x)) throw new Error('verify failed: section headers not in order');
  const owner = (t) => { const m = []; let h = '(top)'; for (const l of tcRegion(t)) { if (/^  # --/.test(l)) h = l; else if (NAME_RE.test(l)) m.push(`${h}|${l}`); if (/^\S/.test(l) && !l.startsWith('#') && l !== `${KEY}:`) h = '(end)'; } return m.sort().join('\n'); };
  if (owner(before) !== owner(after)) throw new Error('verify failed: an entry changed section');
  void ord;
  const sortedLines = (t) => t.split('\n').filter((l) => l.trim()).sort().join('\n');
  if (sortedLines(before) !== sortedLines(after)) throw new Error('verify failed: set of non-blank lines differs');
  void fixed;
  if (sortNamedList(after, KEY, sections) !== after) throw new Error('verify failed: sort not idempotent');
  if (!sections && hdrs(before).join('\n') !== hdrs(after).join('\n')) throw new Error('verify failed: header comments moved');
}

// ---- follow-ups: stable sort of "- next #N due (set D)" lines by set date, in the slots those lines occupy ----
const PIN = /^-\s+next\s+#(\d+)\s+(\d{4}-\d{2}-\d{2})(?:\s+\(set\s+(\d{4}-\d{2}-\d{2})\))?/i;
export function sortFollowups(text) {
  const lines = text.split('\n');
  const slots = [];
  lines.forEach((l, i) => { const m = l.match(PIN); if (m) slots.push({ i, line: l, d: m[3] || m[2], n: slots.length }); });
  const sorted = slots.slice().sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : a.n - b.n));
  const out = lines.slice();
  slots.forEach((slot, n) => { out[slot.i] = sorted[n].line; });
  return out.join('\n');
}
function verifyFollowups(before, after) {
  const pins = (t) => t.split('\n').filter((l) => PIN.test(l));
  if (pins(before).slice().sort().join('\n') !== pins(after).slice().sort().join('\n')) throw new Error('verify failed: set of follow-up lines differs');
  const nonPin = (t) => t.split('\n').map((l, i) => (PIN.test(l) ? null : `${i}:${l}`)).filter(Boolean).join('\n');
  if (nonPin(before) !== nonPin(after)) throw new Error('verify failed: non-pin lines moved or changed');
  const last = (t) => { const m = new Map(); for (const l of pins(t)) m.set(l.match(PIN)[1], l); return m; };
  const la = last(before), lb = last(after);
  for (const [n, l] of la) if (lb.get(n) !== l) throw new Error(`verify failed: the winning (last) line for #${n} changed`);
  if (sortFollowups(after) !== after) throw new Error('verify failed: follow-ups sort not idempotent');
}



// ---- data/blacklist.md: table rows sorted by Company (case-insensitive); everything else untouched ----
export function sortBlacklist(text) {
  const lines = text.split('\n');
  const hi = lines.findIndex((l) => /^\|\s*Company\s*\|/i.test(l));
  if (hi < 0 || !/^\|[\s:|-]+\|\s*$/.test(lines[hi + 1] || '')) return text;
  let a = hi + 2, b = a;
  while (b < lines.length && /^\|/.test(lines[b])) b++;
  const rows = lines.slice(a, b).map((l, i) => ({ l, i, k: (l.split('|')[1] || '').trim().toLowerCase() }));
  rows.sort((x, y) => (x.k < y.k ? -1 : x.k > y.k ? 1 : x.i - y.i));
  return [...lines.slice(0, a), ...rows.map((r) => r.l), ...lines.slice(b)].join('\n');
}
function verifyBlacklist(before, after) {
  if (before.split('\n').sort().join('\n') !== after.split('\n').sort().join('\n')) throw new Error('verify failed: blacklist lines differ');
  const hi = before.split('\n').findIndex((l) => /^\|\s*Company\s*\|/i.test(l));
  if (before.split('\n').slice(0, hi + 2).join('\n') !== after.split('\n').slice(0, hi + 2).join('\n')) throw new Error('verify failed: text above the rows changed');
  if (sortBlacklist(after) !== after) throw new Error('verify failed: blacklist sort not idempotent');
}


// ---- data/contacts.tsv: sort company groups by the tracker number of the group's last row ----
// File order is meaningful (contact-lookup.mjs lists a company's contacts most-recently-listed first; the vCard
// export lets the last line per contact win), so rows of one company stay together in their original order and
// whole groups move. A group's key is the tracker number of its LAST row; no number sorts last; ties break by
// company, then name of the group's first row, then original position.
const nfh = (raw) => String(raw ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
const contactCells = (l) => l.split('\t');
const isContactRow = (l) => l.trim() !== '' && !l.startsWith('#');
const trackerOf = (l) => { const m = (contactCells(l)[7] || '').match(/\d+/); return m ? Number(m[0]) : null; };
export function sortContacts(text) {
  const lines = text.split('\n');
  const slots = [];
  lines.forEach((l, i) => { if (isContactRow(l)) slots.push(i); });
  const groups = new Map();
  slots.forEach((i, n) => {
    const company = nfh(contactCells(lines[i])[1]);
    if (!groups.has(company)) groups.set(company, { rows: [], first: n, company });
    groups.get(company).rows.push(lines[i]);
  });
  const gs = [...groups.values()].map((g) => ({ ...g, tracker: trackerOf(g.rows[g.rows.length - 1]), name: nfh(contactCells(g.rows[0])[0]) }));
  gs.sort((a, b) => {
    if (a.tracker !== null && b.tracker === null) return -1;
    if (a.tracker === null && b.tracker !== null) return 1;
    if (a.tracker !== b.tracker) return a.tracker - b.tracker;
    return a.company < b.company ? -1 : a.company > b.company ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : a.first - b.first;
  });
  const flat = gs.flatMap((g) => g.rows);
  const out = lines.slice();
  slots.forEach((i, n) => { out[i] = flat[n]; });
  return out.join('\n');
}
function verifyContacts(before, after) {
  const A = before.split('\n'), B = after.split('\n');
  if (A.length !== B.length || A.slice().sort().join('\n') !== B.slice().sort().join('\n')) throw new Error('verify failed: contact rows differ');
  const fixed = (L) => L.map((l, i) => (isContactRow(l) ? null : `${i}:${l}`)).filter(Boolean).join('\n');
  if (fixed(A) !== fixed(B)) throw new Error('verify failed: comment/blank lines moved');
  const byKey = (L, keyOf) => { const m = new Map(); for (const l of L.filter(isContactRow)) { const k = keyOf(l); if (!m.has(k)) m.set(k, []); m.get(k).push(l); } return m; };
  const uid = (l) => { const c = contactCells(l); return `${nfh(c[0])}|${nfh(c[1])}`; };
  const co = (l) => nfh(contactCells(l)[1]);
  for (const [name, keyOf] of [['contact', uid], ['company', co]]) {
    const ma = byKey(A, keyOf), mb = byKey(B, keyOf);
    for (const [k, rows] of ma) if (rows.join('\n') !== (mb.get(k) || []).join('\n')) throw new Error(`verify failed: row order within a ${name} changed (${k})`);
  }
  if (sortContacts(after) !== after) throw new Error('verify failed: contacts sort not idempotent');
}

// ---- data/pipeline.md "## Processed": numbered rows ascending, then unnumbered rows by company, role ----
const ROW_RE = /^- \[.\]/;
const NUM_RE = /^- \[.\]\s+#(\d+)\b/;
function pipelineRowKey(line) {
  const m = line.match(NUM_RE);
  const body = line.replace(/^- \[.\]\s+/, '').replace(/^#(\d+|--)(\s*\|\s*|\s+)/, '').replace(/^\d+(\.\d+)?\/5\s+/, '').replace(/^skipped\s*\|\s*/i, '');
  const f = body.split(' | ').map((x) => x.trim());
  const ui = f.findIndex((x) => /^(~~)?https?:\/\//i.test(x));
  let company = ui >= 0 ? (f[ui + 1] || '') : (f[0] || '');
  let role = ui >= 0 ? (f[ui + 2] || '') : (f[1] || '');
  if (/^(skipped|already|duplicate)\b/i.test(company) || !company) {
    let host = '';
    try { host = new URL(f[ui].replace(/^~~/, '')).host; } catch { /* keep empty */ }
    role = company; company = host || company;
  }
  const norm = (x) => x.replace(/~~/g, '').toLowerCase();
  return { num: m ? Number(m[1]) : null, company: norm(company), role: norm(role) };
}
export function sortPipelineProcessed(text) {
  const lines = text.split('\n');
  const h = lines.findIndex((l) => /^##\s+Processed\s*$/i.test(l));
  if (h < 0) return text;
  let end = lines.findIndex((l, i) => i > h && /^#{1,2}\s/.test(l));
  if (end < 0) end = lines.length;
  // Segments: rows (with attached continuation lines) and fixed lines (blank, headings).
  const segs = [];
  for (let i = h + 1; i < end; i++) {
    const l = lines[i];
    if (ROW_RE.test(l)) segs.push({ unit: true, lines: [l] });
    else if (!isBlank(l) && !/^#{1,6}\s/.test(l) && segs.length && segs[segs.length - 1].unit) segs[segs.length - 1].lines.push(l);
    else segs.push({ unit: false, lines: [l] });
  }
  // Sort each run of consecutive rows on its own, so rows never cross a blank line or sub-heading.
  const out = [];
  let run = [];
  const flush = () => {
    run.forEach((u, i) => { u.k = pipelineRowKey(u.lines[0]); u.i = i; });
    run.sort((a, b) => {
      const an = a.k.num, bn = b.k.num;
      if (an !== null && bn === null) return -1;
      if (an === null && bn !== null) return 1;
      if (an !== null && an !== bn) return an - bn;
      return a.k.company < b.k.company ? -1 : a.k.company > b.k.company ? 1
        : a.k.role < b.k.role ? -1 : a.k.role > b.k.role ? 1 : a.i - b.i;
    });
    for (const u of run) out.push(...u.lines);
    run = [];
  };
  for (const sg of segs) { if (sg.unit) run.push(sg); else { flush(); out.push(...sg.lines); } }
  flush();
  return [...lines.slice(0, h + 1), ...out, ...lines.slice(end)].join('\n');
}
function verifyPipeline(before, after) {
  const A = before.split('\n'), B = after.split('\n');
  if (A.length !== B.length) throw new Error('verify failed: line count differs');
  if (A.slice().sort().join('\n') !== B.slice().sort().join('\n')) throw new Error('verify failed: multiset of lines differs');
  const h = A.findIndex((l) => /^##\s+Processed\s*$/i.test(l));
  if (A.slice(0, h + 1).join('\n') !== B.slice(0, h + 1).join('\n')) throw new Error('verify failed: text above/at the Processed heading changed');
  let end = A.findIndex((l, i) => i > h && /^#{1,2}\s/.test(l)); if (end < 0) end = A.length;
  if (A.slice(end).join('\n') !== B.slice(end).join('\n')) throw new Error('verify failed: text after the Processed section changed');
  const fixed = (L) => L.map((l, i) => (!ROW_RE.test(l) && (isBlank(l) || /^#{1,6}\s/.test(l)) ? `${i}:${l}` : null)).filter(Boolean).join('\n');
  if (fixed(A) !== fixed(B)) throw new Error('verify failed: blank/heading lines moved');
  if (sortPipelineProcessed(after) !== after) throw new Error('verify failed: pipeline sort not idempotent');
}

async function runJob({ name, file, sortFn, verifyFn, dry, autoDir, locker, resortInLock = false }) {
  let original = readFileSync(file, 'utf8');
  let sorted = sortFn(original);
  if (sorted === original) { console.log(`unchanged: ${name} already sorted`); return; }
  verifyFn(original, sorted);
  if (dry) {
    const tmp = join(tmpdir(), `sort-lists-${process.pid}-${name}`);
    writeFileSync(tmp, sorted);
    const d = spawnSync('diff', ['-u', file, tmp], { encoding: 'utf8' });
    const lines = (d.stdout || '').split('\n');
    const changed = lines.filter((l) => /^[-+][^-+]/.test(l)).length;
    console.log(process.env.SORT_DIFF_FULL ? d.stdout : lines.slice(0, 400).join('\n'));
    console.log(`dry run (${name}): ${changed} changed lines in diff, nothing written`);
    rmSync(tmp);
    return;
  }
  await locker(async () => {
    const bdir = join(autoDir, 'sort-backups');
    mkdirSync(bdir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const base = file.split('/').pop();
    const backup = join(bdir, `${base}.${stamp}`);
    const old = readdirSync(bdir).filter((n) => n.startsWith(`${base}.`)).sort();
    for (const n of old.slice(0, -8)) rmSync(join(bdir, n));
    const cur = readFileSync(file, 'utf8');
    if (sha(cur) !== sha(original)) {
      if (!resortInLock) throw new Error(`${base} changed during the run; nothing written`);
      // Lock held now, so nobody else is writing: redo the sort on the fresh text.
      original = cur; sorted = sortFn(cur); verifyFn(cur, sorted);
      if (sorted === cur) { console.log(`unchanged: ${name} already sorted`); return; }
    }
    copyFileSync(file, backup);
    const tmp = `${file}.sort-tmp`;
    writeFileSync(tmp, sorted);
    renameSync(tmp, file);
    console.log(`CHANGED: ${name} sorted (backup ${backup})`);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry-run');
  const includeNew = !args.includes('--keyword-only'); // tracked_companies + follow-ups included by default (David, 2026-11-07)
  const fi = args.indexOf('--file');
  const root = getCareerOpsRoot();
  const file = fi >= 0 ? args[fi + 1] : join(root, 'portals.yml');
  const autoDir = join(root, 'data', 'automations');
  const dirLocker = (fn) => {
    const lock = join(autoDir, '.sort-lists.lock');
    try { mkdirSync(lock); } catch {
      if (Date.now() - statSync(lock).mtimeMs > 10 * 60_000) { rmSync(lock, { recursive: true }); mkdirSync(lock); }
      else throw new Error('another sort is running (lock held)');
    }
    return Promise.resolve().then(fn).finally(() => rmSync(lock, { recursive: true, force: true }));
  };
  await runJob({ name: 'portals.yml keyword lists', file, sortFn: sortText, verifyFn: verify, dry, autoDir, locker: dirLocker });
  if (!includeNew) return;
  await runJob({ name: 'portals.yml dayforce_boards', file, sortFn: (t) => sortNamedList(t, 'dayforce_boards'), verifyFn: verifyDayforce, dry, autoDir, locker: dirLocker });
  await runJob({ name: 'portals.yml search_queries', file, sortFn: (t) => sortNamedList(t, 'search_queries'), verifyFn: verifyQueries, dry, autoDir, locker: dirLocker });
  const ct = join(root, 'data', 'contacts.tsv');
  if (existsSync(ct)) await runJob({ name: 'contacts.tsv', file: ct, sortFn: sortContacts, verifyFn: verifyContacts, dry, autoDir, locker: dirLocker, resortInLock: true });
  const bl = join(root, 'data', 'blacklist.md');
  if (existsSync(bl)) await runJob({ name: 'blacklist.md', file: bl, sortFn: sortBlacklist, verifyFn: verifyBlacklist, dry, autoDir, locker: dirLocker });
  await runJob({ name: 'portals.yml tracked_companies', file, sortFn: sortCompanies, verifyFn: verifyCompanies, dry, autoDir, locker: dirLocker });
  const fu = join(root, 'data', 'follow-ups.md');
  const { withFollowupsLock } = await import('../../followup-seed.mjs');
  const pipe = join(root, 'data', 'pipeline.md');
  const { withPipelineLock, LockTimeoutError } = await import('../../pipeline-lock.mjs');
  const pipeLocker = async (fn) => {
    try { await withPipelineLock(pipe, fn, { timeoutMs: 3000, retryMs: 100 }); }
    catch (e) { if (e instanceof LockTimeoutError) console.log('skipped: pipeline lock held; will retry next week'); else throw e; }
  };
  await runJob({ name: 'pipeline.md Processed', file: pipe, sortFn: sortPipelineProcessed, verifyFn: verifyPipeline, dry, autoDir, locker: pipeLocker, resortInLock: true });
  await runJob({ name: 'follow-ups.md', file: fu, sortFn: sortFollowups, verifyFn: verifyFollowups, dry, autoDir, locker: (fn) => withFollowupsLock(fu, fn) });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(`ERROR: ${e.message}`); process.exit(1); });
}

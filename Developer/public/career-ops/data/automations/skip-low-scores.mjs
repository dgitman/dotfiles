// Backstop for the "auto-skip below 3.8" house rule (modes/_custom.md).
// Scans the whole tracker, not just the roles evaluated in this run, so rows added by other
// sessions, workers or manual evaluations are caught too. Any row that is still "Evaluated"
// with a numeric score under 3.8 is set to SKIP through set-status.mjs (locked, validated,
// atomic). Rows in any other status (Applied, Interview, Offer, Hired, Rejected, Discarded,
// SKIP) and rows with no numeric score (N/A) are never touched.
//   node data/automations/skip-low-scores.mjs [--dry-run] [--threshold 3.8]
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getCareerOpsRoot, resolveTrackerPath } from '../../path-resolver.mjs';
import { SCORE_CELL_RE, parseScore, parseTrackerRow, resolveColumns } from '../../tracker-parse.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOTE = 'auto-skipped: score below 3.8';

export function lowScoreRows(lines, threshold) {
  const colmap = resolveColumns(lines);
  return lines.map((l) => parseTrackerRow(l, colmap)).filter(Boolean)
    .filter((r) => r.status === 'Evaluated'
      && SCORE_CELL_RE.test(r.score.replace(/\*\*/g, ''))
      && parseScore(r.score) < threshold);
}

function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry-run');
  const ti = args.indexOf('--threshold');
  const threshold = ti >= 0 ? parseFloat(args[ti + 1]) : 3.8;
  const tracker = resolveTrackerPath(getCareerOpsRoot());
  if (!tracker || !existsSync(tracker)) { console.log('no tracker found'); return; }
  const lines = readFileSync(tracker, 'utf8').split('\n');
  const rows = lowScoreRows(lines, threshold);
  if (!rows.length) { console.log(`no Evaluated rows under ${threshold}`); return; }
  let changed = 0, failed = 0;
  for (const r of rows) {
    const label = `#${r.num} ${r.company} | ${r.role} | ${r.score}`;
    if (dry) { console.log(`would skip ${label}`); continue; }
    const res = spawnSync('node', ['set-status.mjs', '--row', String(r.num), 'SKIP', '--note', NOTE, '--expect-status', 'Evaluated'],
      { cwd: ROOT, encoding: 'utf8' });
    if (res.status === 0) { changed++; console.log(`skipped ${label}`); }
    else { failed++; console.log(`FAILED ${label}: ${(res.stderr || res.stdout).trim().split('\n').pop()}`); }
  }
  if (!dry) console.log(`${changed} row(s) set to SKIP${failed ? `, ${failed} failed` : ''}`);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

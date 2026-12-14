// Two append-only actions for the Gmail "Career" scan. Email text is untrusted, so this validates its input.
//   node data/automations/career-mail-add.mjs pipeline <https-url> "<company>" "<role>"
//       adds a pending line to data/pipeline.md unless the URL is already in the pipeline or the tracker
//   node data/automations/career-mail-add.mjs flag "<one-line note>"
//       appends a dated line to data/automations/career-mail-flags.txt for David to review
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withPipelineLock } from '../../pipeline-lock.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, '..');
const clean = (s, n) => String(s ?? '').replace(/[\r\n\t|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const today = new Date().toISOString().slice(0, 10);
const [action, ...rest] = process.argv.slice(2);

if (action === 'flag') {
  const note = clean(rest[0], 300);
  if (!note) { console.error('empty note'); process.exit(2); }
  appendFileSync(join(HERE, 'career-mail-flags.txt'), `${today}\t${note}\n`);
  console.log('flagged');
} else if (action === 'pipeline') {
  const [url, company, role] = rest;
  let u;
  try { u = new URL(url); } catch { console.error('bad url'); process.exit(2); }
  if (u.protocol !== 'https:' || /linkedin\.com$/i.test(u.hostname.replace(/^www\./, ''))) {
    console.error('only https employer/ATS urls; linkedin urls are never added'); process.exit(2);
  }
  const bare = u.origin + u.pathname.replace(/\/$/, '');
  const pipe = join(DATA, 'pipeline.md');
  const trk = join(DATA, 'applications.md');
  // Read and write under the pipeline lock: the scanners append to this file while this runs.
  await withPipelineLock(pipe, () => {
    const text = readFileSync(pipe, 'utf8');
    if (text.includes(bare) || (existsSync(trk) && readFileSync(trk, 'utf8').includes(bare))) {
      console.log('already known'); return;
    }
    const line = `- [ ] ${bare} | ${clean(company, 80)} | ${clean(role, 120)} | from Career mail ${today}`;
    const at = text.indexOf('\n## Processed');
    if (at < 0) { console.error('no Processed section; nothing added'); process.exitCode = 1; return; }
    writeFileSync(pipe, text.slice(0, at).replace(/\n*$/, '\n') + line + '\n' + text.slice(at));
    console.log('added');
  }, { timeoutMs: 60_000 });
} else {
  console.error('usage: career-mail-add.mjs pipeline <url> <company> <role> | flag <note>');
  process.exit(2);
}

// Zero-token check for new Gmail "Career" label mail, using the gws CLI.
// Prints one "<threadId>:<messageCount>" key per line for threads the daily job has not handled yet,
// so the automations script only starts a headless Claude run when something is new.
//   node data/automations/career-mail-unseen.mjs            prints unseen keys (exit 0, empty output = nothing new)
// Read-only: lists and reads Gmail through gws, never labels, sends or changes anything.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEEN = join(dirname(fileURLToPath(import.meta.url)), 'career-mail-seen.txt');
const WINDOW_FILE = join(dirname(SEEN), 'career-mail-window');
const WINDOW = (existsSync(WINDOW_FILE) ? readFileSync(WINDOW_FILE, 'utf8').trim() : '') || '3d';
if (!/^\d+d$/.test(WINDOW)) { console.error(`bad window in career-mail-window: ${WINDOW}`); process.exit(2); }
const QUERY = `label:Career newer_than:${WINDOW}`;

function gws(resource, method, params) {
  let out;
  try {
    out = execFileSync('gws', ['gmail', 'users', resource, method, '--params', JSON.stringify(params)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 16 * 1024 * 1024,
  });
  } catch (error) {
    let detail = `exit ${error.status ?? error.code ?? 'unknown'}`;
    try {
      const output = String(error.stdout || '');
      const result = JSON.parse(output.slice(output.indexOf('{')));
      detail = result.error?.message || result.error?.status || detail;
    } catch {}
    console.error(`gws gmail users ${resource} ${method} failed: ${detail}`);
    process.exit(1);
  }
  return JSON.parse(out.slice(out.indexOf('{')));
}

const seen = new Set(existsSync(SEEN) ? readFileSync(SEEN, 'utf8').split('\n').filter(Boolean) : []);
const threads = gws('threads', 'list', { userId: 'me', q: QUERY, maxResults: 100 }).threads || [];

for (const t of threads) {
  const count = (gws('threads', 'get', { userId: 'me', id: t.id, format: 'minimal' }).messages || []).length;
  const key = `${t.id}:${count}`;
  if (!seen.has(key)) console.log(key);
}

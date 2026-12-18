// Zero-token check for new Gmail "Career" label mail, using gwscli (Google's Workspace CLI).
// Prints one "<threadId>:<messageCount>" key per line for threads the daily job has not handled yet,
// so the automations script only starts a headless Claude run when something is new.
//   node data/automations/career-mail-unseen.mjs            prints unseen keys (exit 0, empty output = nothing new)
// Read-only: only runs `gwscli gmail search_threads`, never labels, sends or changes anything.
// Switched from gws on 2026-12-07: gws's own OAuth app is in Testing mode, so its sign-in expired every 7 days.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEEN = join(dirname(fileURLToPath(import.meta.url)), 'career-mail-seen.txt');
const WINDOW_FILE = join(dirname(SEEN), 'career-mail-window');
const WINDOW = (existsSync(WINDOW_FILE) ? readFileSync(WINDOW_FILE, 'utf8').trim() : '') || '3d';
if (!/^\d+d$/.test(WINDOW)) { console.error(`bad window in career-mail-window: ${WINDOW}`); process.exit(2); }
const QUERY = `label:Career newer_than:${WINDOW}`;
const MAX_PAGES = 10; // 50 threads a page
const RETRIES = 1;
const RETRY_DELAY_MS = 15000;

function searchThreads(pageToken) {
  const args = ['gmail', 'search_threads', '--query', QUERY, '--view', 'THREAD_VIEW_SUMMARY', '--pageSize', '50'];
  if (pageToken) args.push('--pageToken', pageToken);
  let out;
  // Retry once after a pause: a DNS blip or a transient server error should not raise the sign-in alert.
  for (let attempt = 1; ; attempt++) {
    try {
      out = execFileSync('gwscli', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
      break;
    } catch (error) {
      // Keep the whole message (stderr and stdout, whitespace collapsed, capped) so the log shows the real cause.
      const detail = `${error.stderr || ''} ${error.stdout || ''}`.replace(/\s+/g, ' ').trim().slice(0, 2000) || `exit ${error.status ?? error.code ?? 'unknown'}`;
      console.error(`gwscli gmail search_threads failed (attempt ${attempt}/${RETRIES + 1}): ${detail}`);
      if (attempt > RETRIES) process.exit(1);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_DELAY_MS);
    }
  }
  const start = out.indexOf('{');
  if (start < 0) { console.error(`gwscli gmail search_threads returned no JSON: ${out.slice(0, 200)}`); process.exit(1); }
  return JSON.parse(out.slice(start));
}

const seen = new Set(existsSync(SEEN) ? readFileSync(SEEN, 'utf8').split('\n').filter(Boolean) : []);
let pageToken = '';
for (let page = 0; page < MAX_PAGES; page++) {
  const result = searchThreads(pageToken);
  for (const t of result.threads || []) {
    if (!Number.isInteger(t.messageCount)) { console.error(`thread ${t.id} has no messageCount`); process.exit(1); }
    const key = `${t.id}:${t.messageCount}`;
    if (!seen.has(key)) console.log(key);
  }
  pageToken = result.nextPageToken || '';
  if (!pageToken) break;
}

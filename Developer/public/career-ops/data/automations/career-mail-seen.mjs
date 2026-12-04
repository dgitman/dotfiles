// Remembers which Gmail "Career" label threads the daily job already handled.
// A key is "<threadId>:<messageCount>", so a thread is seen again when a new message arrives in it.
//   node data/automations/career-mail-seen.mjs unseen <key...>   prints the keys not yet recorded
//   node data/automations/career-mail-seen.mjs mark <key...>     records keys as handled
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = join(dirname(fileURLToPath(import.meta.url)), 'career-mail-seen.txt');
const [cmd, ...keys] = process.argv.slice(2);
const seen = new Set(existsSync(FILE) ? readFileSync(FILE, 'utf8').split('\n').filter(Boolean) : []);
const ok = (k) => /^[0-9a-f]+:\d+$/i.test(k);

if (cmd === 'unseen') {
  for (const k of keys) if (ok(k) && !seen.has(k)) console.log(k);
} else if (cmd === 'mark') {
  const fresh = [...new Set(keys.filter((k) => ok(k) && !seen.has(k)))];
  if (fresh.length) appendFileSync(FILE, fresh.join('\n') + '\n');
  console.log(`marked ${fresh.length}`);
} else {
  console.error('usage: career-mail-seen.mjs unseen|mark <threadId:messageCount...>');
  process.exit(2);
}

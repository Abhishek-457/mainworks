import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

type Truthy<T> = Exclude<T, false | 0 | '' | null | undefined>;

/** GY-3943: polls `condition` every `pollMs` until it answers a truthy value, and returns it; fails naming `what` after `timeoutMs`. */
export async function until<T>(condition: () => T | Promise<T>, what: string, timeoutMs = 10_000, pollMs = 20): Promise<Truthy<T>> {
  for (const deadline = Date.now() + timeoutMs; ;) {
    const value = await condition();
    if (value) return value as Truthy<T>;
    if (Date.now() > deadline) assert.fail(`timed out waiting until ${what}`);
    await sleep(pollMs);
  }
}

/** GY-5826: the text of `file`, or undefined while it is not there. Another process replaces a file a wait reads — a remote session's
 * mirror runs `git clean`, then `read-tree`, over this machine's worktree — so a file that exists for one look can be gone for the
 * read after it. One read that answers "not yet" is the only look that never fails on that. */
export async function readWhenPresent(file: string): Promise<string | undefined> {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/** GY-4716: waits until `file` holds content and returns it; a writer creates the file before it writes, so existence alone can read ''. */
export const untilWritten = (file: string, what: string, timeoutMs = 10_000, pollMs = 20) =>
  until(async () => (await readWhenPresent(file)) || undefined, what, timeoutMs, pollMs);

/** GY-5826: waits until `file` holds exactly the text of `other` and returns it: a session's mirrored file is not here until it reads the same as the host's. */
export const untilMirrors = (file: string, other: string, what: string, timeoutMs = 10_000, pollMs = 20) =>
  until(async () => { const [text, expected] = await Promise.all([readWhenPresent(file), readWhenPresent(other)]); return text && text === expected ? text : undefined; }, what, timeoutMs, pollMs);

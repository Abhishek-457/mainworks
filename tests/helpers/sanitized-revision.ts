import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './git-repo.js';

// Follow-up to #6124, which only replaces three pins: history sanitization rewrote two release
// commits the upgrade fixtures pin and, in doing so, unquoted the one `worker-east` object key of
// src/host-shim.ts, leaving the checked-out release's TypeScript broken. No private history is
// embedded here: for exactly those two known pins the fixture builds a corrected revision inside
// the test's own scratch Git store, from the pinned commit's original tree, changing only that one
// literal key and nothing else. The repository's own objects and refs are never touched — the
// corrected commit is a dangling commit-tree in the scratch store, dated as the pinned commit so
// the same pin always yields the same corrected revision.
const file = 'src/host-shim.ts';
const brokenKey = 'worker-east:';
const fixedKey = `'worker-east':`;
const identity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

/** Pre-#6124 pin → its exact mapped successor in the sanitized history (the commit needing the fix). */
export const sanitizedPinSuccessors: Record<string, string> = {
  'bf767934126052b8d8e0258d4d3ce992e54a4036': '670c7bb0ad77addce63be41931b639ee2aaf6e79',
  '65a4cc1f52eeead8acf4fb3e1798d0b1988b57b4': '41c08086287132208788d158861353f4d062b7f7',
};

/**
 * The revision a fixture may check out in the scratch repository `repo`: `requested` itself, except
 * for the two known sanitized pins, whose corrected revision is built here with git plumbing (a
 * private temporary index, `hash-object`, `write-tree` and `commit-tree` under the fixture
 * identity). A pre-#6124 pin is handled through its exact mapped successor when the pin itself is
 * no longer present, so #6124 may land in either order; explicit custom revisions pass through
 * untouched.
 */
export function sanitizedRevision(repo: string, requested: string, successors: Record<string, string> = sanitizedPinSuccessors): string {
  const present = (commit: string) => { try { git(repo, 'cat-file', '-e', `${commit}^{commit}`); return true; } catch { return false; } };
  const successor = successors[requested];
  const pin = successor && !present(requested) && present(successor) ? successor : requested;
  // A known pin whose key sanitization already re-quoted (or never broke) stands as it is.
  if (!Object.values(successors).includes(pin) || !present(pin) || occurrencesIn(pin, repo) === 0) return pin;
  return correctedCommit(repo, pin);
}

/** The exact bytes of `file` in `pin`'s tree — untrimmed, so the corrected blob keeps the file's final newline. */
function blobAt(repo: string, pin: string): string {
  const bytes = execFileSync('git', ['-C', repo, 'cat-file', 'blob', `${pin}:${file}`], { maxBuffer: 64_000_000, env: { ...process.env, ...identity }, stdio: ['ignore', 'pipe', 'pipe'] });
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error(`${pin} ${file} is not UTF-8 text`);
  return text;
}

/** How many times the sanitized (unquoted) key appears in `file` of `pin`'s tree. */
function occurrencesIn(pin: string, repo: string): number {
  return blobAt(repo, pin).split(brokenKey).length - 1;
}

/** One corrected commit over `pin`: the original tree with only that one key re-quoted. */
function correctedCommit(repo: string, pin: string): string {
  const occurrences = occurrencesIn(pin, repo);
  if (occurrences !== 1) throw new Error(`${pin} holds ${occurrences} unquoted ${brokenKey} keys in ${file}, expected exactly 1`);
  const env = { ...process.env, ...identity };
  const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: blobAt(repo, pin).replace(brokenKey, fixedKey), encoding: 'utf8', env, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const mode = git(repo, 'ls-tree', pin, '--', file).split('\t')[0].split(' ')[0];
  // A private index inside the scratch store's own Git directory, never a bare temporary directory (GY-421).
  const index = join(git(repo, 'rev-parse', '--absolute-git-dir'), `mainworks-fixture-index-${process.pid}`);
  const withIndex = { ...env, GIT_INDEX_FILE: index };
  let tree = '';
  try {
    execFileSync('git', ['-C', repo, 'read-tree', `${pin}^{tree}`], { env: withIndex, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['-C', repo, 'update-index', '--cacheinfo', `${mode},${blob},${file}`], { env: withIndex, stdio: ['ignore', 'pipe', 'pipe'] });
    tree = execFileSync('git', ['-C', repo, 'write-tree'], { env: withIndex, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } finally { rmSync(index, { force: true }); }
  const when = `${git(repo, 'show', '-s', '--format=%ct', pin)} +0000`;
  return execFileSync('git', ['-C', repo, 'commit-tree', tree, '-p', pin,
    '-m', `fixture: quote the ${file} ${brokenKey.replace(':', '')} key sanitization unquoted in ${pin.slice(0, 12)}`],
    { env: { ...env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

import { failureText, writeFailure } from '../disk-space.js';
// Concern: removing ended attempts' worktrees, managed checkouts and shared installs, and preparing assignment worktrees: the dispatch cycle's one shared base fetch.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { statfs, readdir, lstat, rm, mkdir, symlink, writeFile, readFile, unlink } from 'node:fs/promises';
import { resolve, dirname, basename } from 'node:path';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { type FilesystemProbe, type SessionCheckout, type CheckoutKind, worktreeRoot, verifyWorktreeRoot, worktreeRootMinFreeBytes, allocateSessionCheckout, removeSessionCheckout, writableDirectories } from '../install/worktree-root.js';
import type { MasterConfig } from './profiles.js';
import { assertOutsideWorktrees } from '../private-file.js';
import { stopProcessesUnder } from '../session-processes.js';
import { stateDirectory } from '../install/layout.js';
import { clearStaleMaintenanceLock } from './stale-maintenance-lock.js';

/*
 * Assignment worktrees are the loop's largest consumer of disk: every attempt checks the
 * repository out again. One install is shared by the worktrees that can use it, and the loop
 * removes an attempt's worktree once the attempt ends (`removeAttemptWorktree`).
 */

/** The dependency trees a package manager recreates from the lockfile. */
export const dependencyDirectories = ['node_modules'] as const;
export const lockfiles = ['package-lock.json'] as const;
export const worktreesDirectory = (root: string) => resolve(stateDirectory(root), 'worktrees');
export { failureText } from '../disk-space.js';

/** Free space on the volume holding a path, as the kernel reports it to this user. */
export async function freeBytes(path: string): Promise<number | null> {
  try { const info = await statfs(path); return Number(info.bavail) * Number(info.bsize); } catch { return null; }
}

/**
 * Remove an ended attempt's assignment worktree with `git worktree remove`: unforced, Git keeps a
 * tree with uncommitted changes; `force` (a done item's, a day after it ended) discards them. The
 * branch it had checked out survives either way. A shared install linked
 * into the tree is unlinked first, since it is no work of the attempt's, and whatever still runs
 * under it is stopped first: the attempt is over even when Git keeps the tree. A directory the attempt
 * left read-only (an npm install's 0555 trees) is made user-writable first, so Git can unlink its
 * entries; symlinks are never followed out of the tree. Whether a tree was removed:
 * one already gone, or a path that is not directly inside `worktreesDirectory`, is nothing to do.
 */
export async function removeAttemptWorktree(root: string, path: string, run: ChildRun, force = false): Promise<boolean> {
  const target = resolve(path);
  if (dirname(target) !== worktreesDirectory(root) || !existsSync(target)) return false;
  await stopProcessesUnder(target);
  for (const name of dependencyDirectories) if ((await lstat(resolve(target, name)).catch(() => null))?.isSymbolicLink()) await unlink(resolve(target, name));
  await writableDirectories(target);
  await preserveDetachedHead(root, target, run);
  try { await Promise.resolve(run('git', ['-C', root, 'worktree', 'remove', ...(force ? ['--force'] : []), target])); }
  catch (error) {
    // Git no longer registers the directory (an earlier partial removal or prune): nothing else will remove it.
    if (!/is not a working tree/.test(String((error as { stderr?: unknown }).stderr ?? '') + String((error as Error).message))) throw error;
    await rm(target, { recursive: true, force: true });
  }
  return true;
}

/** Where a removed worktree's commits that no branch or remote held stay reachable (GY-3279): `<KEY>-<ATTEMPT>`, the worktree's own name. */
const preservedRefPrefix = 'refs/mainworks/preserved/';
/** A worktree's HEAD is the only name its detached commits have: before the tree goes, a HEAD on no branch and no remote gets a ref of its own. */
async function preserveDetachedHead(root: string, target: string, run: ChildRun): Promise<void> {
  const git = async (...args: string[]) => String(await run('git', ['-C', target, ...args])).trim();
  try {
    if (await git('rev-parse', '--abbrev-ref', 'HEAD') !== 'HEAD') return;
    const head = await git('rev-parse', 'HEAD');
    if (!await git('for-each-ref', '--count=1', '--contains', head, 'refs/heads', 'refs/remotes')) await git('update-ref', `${preservedRefPrefix}${basename(target)}`, head);
  } catch { /* no readable HEAD: nothing to keep */ }
}
/** The next attempt's handoff for commits an earlier attempt's removed worktree left on no branch: the refs that keep them. */
export async function preservedWorkNote(root: string, key: string, run: ChildRun): Promise<string> {
  const refs = String(await Promise.resolve(run('git', ['-C', root, 'for-each-ref', '--format=%(refname)', `${preservedRefPrefix}${key}-*`])).catch(() => '')).trim().split('\n').filter(Boolean);
  return refs.length ? `Earlier attempts left commits on no branch, kept at ${refs.join(', ')}. Read them with git log and git show, and bring what is sound into your branch with git cherry-pick or git merge instead of redoing it. ` : '';
}

/**
 * Allocate one session's directory under the managed worktree root. The root is verified on every
 * launch, not only at setup — a volume fills, and a configuration is edited — and the allocated
 * directory is held to the same rule as every other path Mainworks owns: outside every worktree.
 */
export async function allocateManagedCheckout(root: string, config: MasterConfig, kind: CheckoutKind, key: string, sha: string, id: string, probe?: FilesystemProbe): Promise<SessionCheckout> {
  const base = worktreeRoot(root, config);
  await assertOutsideWorktrees(root, base, 'The managed worktree root', { create: true });
  await verifyWorktreeRoot(base, { minFreeBytes: worktreeRootMinFreeBytes(config), probe });
  let checkout: SessionCheckout;
  try { checkout = await allocateSessionCheckout(base, kind, key, sha, id); }
  catch (error) { throw writeFailure(error, `Allocating a ${kind} checkout under the managed worktree root`, base); }
  try { await assertOutsideWorktrees(root, checkout.directory, 'An ephemeral checkout'); }
  catch (error) { await removeSessionCheckout(root, base, checkout.directory).catch(() => {}); throw error; }
  return checkout;
}
/** Remove a settled session's checkout; the reason when it could not be, never a throw. */
export async function settleCheckout(root: string, directory: string | undefined, run?: ChildRun): Promise<string | null> {
  if (!directory) return null;
  try { await removeSessionCheckout(root, dirname(directory), directory, run); return null; }
  catch (error) { return writeFailure(error, 'Removing the ephemeral checkout', directory).message.slice(0, 500); }
}
/**
 * One dependency install, shared by every worktree that can use it. A fresh attempt must start
 * from a clean checkout of its exact head; what it must not do is spend another gigabyte, and the
 * first minutes of its session, on a private copy of dependencies it resolves identically.
 *
 * A worktree created under the repository already resolves the repository's own install by the
 * runtime's ordinary upward lookup, so the right answer there is to install nothing and say so. A
 * worktree outside it gets a mirror instead: a real directory of links, one per installed package,
 * so the repository's `node_modules/` ignore rule still covers it and the checkout stays clean.
 * Either way the install must answer for this exact head — the same lockfile, byte for byte — and a
 * worktree that already has an install of its own is reported and left exactly as it is.
 */
const sharedInstallMarker = '.mainworks-shared';
interface SharedDependency { name: string; source: string; how: 'reachable' | 'mirrored' }
export interface SharedDependencies { shared: SharedDependency[]; skipped: { name: string; reason: string }[] }
export async function shareDependencies(root: string, worktree: string): Promise<SharedDependencies> {
  const shared: SharedDependency[] = [], skipped: { name: string; reason: string }[] = [];
  for (const name of dependencyDirectories) {
    const own = resolve(worktree, name);
    if (await lstat(own).catch(() => null)) {
      const mirrored = await sharedInstallSource(own);
      if (mirrored) shared.push({ name, source: mirrored, how: 'mirrored' });
      else skipped.push({ name, reason: `The worktree already has its own ${name}; it is left exactly as it is` });
      continue;
    }
    // What the runtime would resolve from this worktree, before anything is created for it.
    const reachable = await reachableInstall(worktree, name);
    if (reachable) {
      const compatible = await compatibleInstall(dirname(reachable), worktree);
      if (compatible === true) shared.push({ name, source: reachable, how: 'reachable' });
      else skipped.push({ name, reason: compatible });
      continue;
    }
    const source = resolve(root, name);
    if (!(await lstat(source).catch(() => null))?.isDirectory()) { skipped.push({ name, reason: `No shared ${name} install is reachable from ${worktree}` }); continue; }
    const compatible = await compatibleInstall(root, worktree);
    if (compatible !== true) { skipped.push({ name, reason: compatible }); continue; }
    try {
      const entries = await readdir(source);
      await mkdir(own, { recursive: true });
      await Promise.all(entries.map(entry => symlink(resolve(source, entry), resolve(own, entry))));
      // Written last, so a half-made mirror is never mistaken for a complete one.
      await writeFile(resolve(own, sharedInstallMarker), `${source}\n`);
      shared.push({ name, source, how: 'mirrored' });
    } catch (error) {
      // A partial mirror would resolve some imports and fail others, which is worse than none.
      await rm(own, { recursive: true, force: true }).catch(() => {});
      skipped.push({ name, reason: writeFailure(error, `Sharing ${name} into ${worktree}`).message });
    }
  }
  return { shared, skipped };
}
/** The install the runtime resolves from a worktree by its ordinary upward lookup, if any. */
async function reachableInstall(worktree: string, name: string): Promise<string | null> {
  for (let directory = dirname(worktree), parent = dirname(directory); ; directory = parent, parent = dirname(directory)) {
    const candidate = resolve(directory, name);
    if ((await lstat(candidate).catch(() => null))?.isDirectory()) return candidate;
    if (parent === directory) return null;
  }
}
/** The install a worktree's dependency directory mirrors, or null when it is the worktree's own. */
async function sharedInstallSource(target: string): Promise<string | null> {
  const marker = await readFile(resolve(target, sharedInstallMarker), 'utf8').catch(() => null);
  return marker?.trim() || null;
}
/** An install answers for a head only when that head resolves the same lockfile, byte for byte. */
async function compatibleInstall(installed: string, worktree: string): Promise<true | string> {
  for (const name of lockfiles) {
    const [a, b] = await Promise.all([readFile(resolve(installed, name)).catch(() => null), readFile(resolve(worktree, name)).catch(() => null)]);
    if (!a || !b) return `${name} is missing from ${installed} or from this head, so no existing install can be matched to it`;
    if (createHash('sha256').update(a).digest('hex') !== createHash('sha256').update(b).digest('hex')) return `${name} differs from the install at ${installed}, so this head installs its own dependencies`;
  }
  return true;
}

/*
 * GY-1836: preparing an attempt worktree is host work beside the coordinator; the one network round
 * trip in it — a fetch of the managed base branch — is the dispatcher cycle's to make once. Every
 * preparation of one dispatch snapshot (the loop's cycle, an executor tick) shares the tip of a
 * single fetch and creates its worktree from the coordinator's object store at that tip, and the
 * time each preparation took is recorded beside the other dispatch facts, so `master status` can
 * rank the day's preparations. What branch, base or candidate a worktree holds never changes.
 */
/** The child runner a preparation runs its git through: `workerCommand`'s shape. */
export type PrepareRun = (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: ('ignore' | 'pipe' | 'inherit')[] }) => string | Buffer | Promise<string | Buffer>;
/** How many recent cycles' shared fetches are kept beyond those a queued launch still holds (holdCycleBase). */
const retainedCycleFetches = 8;
const cycleBaseFetches = new Map<string, { cycle: string; tip: Promise<string> }>();
const cycleHolds = new Map<string, number>();
/** Drops the oldest fetches no queued launch holds until the bound is met; a held cycle's tip is never dropped. */
function trimCycleFetches() {
  let unheld = [...cycleBaseFetches.values()].filter(entry => !cycleHolds.has(entry.cycle)).length;
  for (const [key, entry] of cycleBaseFetches) {
    if (unheld <= retainedCycleFetches) return;
    if (!cycleHolds.has(entry.cycle)) { cycleBaseFetches.delete(key); unheld -= 1; }
  }
}
/**
 * GY-5105: a fetch of origin/main that failed. It is the host's step, not the chosen account's:
 * the loop backs off no runtime or account for it and retries the item next pass.
 */
export class BaseFetchError extends Error { readonly name = 'BaseFetchError'; }
/** One base fetch per checkout at a time, so this process's dispatches never race each other on the ref lock. */
const checkoutFetches = new Map<string, Promise<unknown>>();
const oneFetchPerCheckout = <T>(root: string, step: () => Promise<T>): Promise<T> => {
  const next = (checkoutFetches.get(root) ?? Promise.resolve()).then(step, step);
  checkoutFetches.set(root, next.catch(() => {}));
  return next;
};
/** Another process (a worker's sync, the merge writer) holding the same ref lock: wait and fetch again. */
const lockRace = /cannot lock ref|Unable to create '.*\.lock'/;
/**
 * The tip of `baseBranch` that one fetch of origin holds. A preparation without a cycle fetches
 * for itself, exactly as it always did (a hand dispatch is its own cycle). On a dispatcher's
 * snapshot instant, the cycle's first preparation fetches and the rest await the same promise — one
 * fetch of origin for every worktree that cycle prepares, each created from the object store at
 * that tip, however many cycles later a queued launch prepares (holdCycleBase). A fetch that failed
 * is not kept: the branch it left unheld is fetched once more, by the next preparation that needs
 * it, instead of every launch of the cycle failing on one outage.
 */
export function cycleBaseTip(root: string, baseBranch: string, cycle: string | undefined, run: PrepareRun, env?: NodeJS.ProcessEnv): Promise<string> {
  const fetchOnce = () => Promise.resolve(run('git', ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] }));
  const fetch = () => oneFetchPerCheckout(resolve(root), async () => {
    // GY-5709: the fetch starts git's auto-maintenance, which a lock left by a killed maintenance stops for good.
    await clearStaleMaintenanceLock(run, root, env);
    for (let attempt = 1; ; attempt += 1) {
      try { await fetchOnce(); break; }
      catch (error) {
        const text = `${String((error as { stderr?: unknown } | null)?.stderr ?? '').trim()} ${failureText(error)}`.trim();
        if (attempt < 5 && lockRace.test(text)) { await new Promise(done => setTimeout(done, 100 * attempt)); continue; }
        throw new BaseFetchError(`Fetching origin/${baseBranch} failed on this host: ${text.split('\n').filter(Boolean).join(' ').slice(0, 400)}`, { cause: error });
      }
    }
    const base = String(await Promise.resolve(run('git', ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}`], { cwd: root, env }))).trim();
    if (!/^[0-9a-f]{40}$/i.test(base)) throw new BaseFetchError('Worker launcher could not resolve the current managed base branch');
    return base;
  });
  if (!cycle) return fetch();
  const key = `${resolve(root)}\n${baseBranch}\n${cycle}`;
  const held = cycleBaseFetches.get(key);
  if (held) return held.tip;
  const shared: Promise<string> = fetch().catch(error => { if (cycleBaseFetches.get(key)?.tip === shared) cycleBaseFetches.delete(key); throw error; });
  cycleBaseFetches.set(key, { cycle, tip: shared });
  trimCycleFetches();
  return shared;
}

/**
 * GY-3351: whether this host reaches origin the way cycleBaseTip's fetch does — one `git ls-remote`
 * under the checkout's own credential, never prompting. Null when origin answered, else git's
 * failure text, for doctor's git-remote line.
 */
export async function remoteFetchProbe(root: string): Promise<string | null> {
  try { await defaultChildRun('git', ['ls-remote', '--heads', 'origin'], { cwd: root, timeoutMs: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }); return null; }
  catch (error: any) { return (String(error?.stderr ?? '').trim() || String(error?.message ?? error)).split('\n').filter(Boolean).join(' ').slice(0, 400); }
}


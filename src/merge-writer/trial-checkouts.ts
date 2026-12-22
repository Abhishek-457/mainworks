// Concern: the trial checkouts under the trials folder (~/.gy/trials) — gy-c trial places and gy-b kept-build places —
// and their taking-back: a dead owner's at once, an unowned one after an hour, a kept build no trial took for a day (GY-2020, GY-4971, GY-5750).
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { directoryBytes } from '../daemon/leftovers.js';
import { removeTree } from '../install/worktree-root.js';
import { readTempOwner, tempOwnerGone, tempOwnerMarker } from '../tmp-reclaim.js';

export const trialCheckoutPrefix = 'gy-c';
export const keptBuildPlacePrefix = 'gy-b';
const abandonedTrialCheckouts = new Set<string>();
/** GY-4971: how old a checkout under the trials folder with no owner marker must be before it is taken back. */
export const unownedCheckoutAgeMs = 3_600_000;
/** GY-4971: a kept built tree's place names the entry that links to it, so a sweep keeps the place while that entry does — GY-5750: until a day passes without a trial taking it. */
export const keptPlaceEntry = (place: string) => `${place}.entry`;
/** GY-5750: how long a kept built tree stays since a trial last took it (each take rewrites its entry file). */
export const keptPlaceAgeMs = 24 * 3_600_000;
/** The entry a kept place's file names while it is the link to that place's checkout; null once it is gone or leads elsewhere. */
const keptPlaceLinked = async (place: string) => {
  const entry = (await readFile(keptPlaceEntry(place), 'utf8').catch(() => ''))?.trim();
  return entry && await Promise.all([realpath(entry), realpath(join(place, 'checkout'))]).then(([linked, own]) => linked === own, () => false) ? entry : null;
};
/** A running trial holds a kept built tree through a `.lock` or `.use-*` claim on its entry (trial-environment.ts) whose owner lives. */
const keptEntryHeld = async (entry: string) => {
  for (const name of await readdir(dirname(entry)).catch(() => [] as string[])) {
    if (name.endsWith('.owner') || !(name === `${basename(entry)}.lock` || name.startsWith(`${basename(entry)}.use-`))) continue;
    const owner = await readTempOwner(join(dirname(entry), name)).catch(() => null);
    if (!owner || !tempOwnerGone(owner)) return true;
  }
  return false;
};
const older = (path: string, ageMs: number) => stat(path).then(found => Date.now() - found.mtimeMs >= ageMs, () => false);
const unownedStale = async (directory: string, ageMs: number) => {
  if (!await older(directory, ageMs)) return false;
  const entry = await keptPlaceLinked(directory);
  return !entry || (await older(keptPlaceEntry(directory), keptPlaceAgeMs) && !await keptEntryHeld(entry));
};
/**
 * Takes back what a prefix names under `root` whose owner marker names a process that is gone; with `unownedAfterMs`
 * (the trials folder's default), also one with no marker older than that — a kept built tree only once a day passed
 * without a trial taking it. Answers the directories that went, with the bytes they held.
 */
export async function sweepTrialCheckouts(root: string, prefixes: readonly string[] = [trialCheckoutPrefix, keptBuildPlacePrefix], unownedAfterMs: number | null = unownedCheckoutAgeMs): Promise<{ removed: string[]; bytes: number }> {
  const removed: string[] = [];
  let bytes = 0;
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    if (!prefixes.some(prefix => name.startsWith(prefix))) continue;
    const marker = /\.(?:owner|entry)$/.exec(name);
    // A marker whose directory is gone: its trial was killed between removing the two.
    if (marker) { if (!existsSync(join(root, name.slice(0, marker.index)))) await rm(join(root, name), { force: true }).catch(() => {}); continue; }
    const directory = join(root, name), owner = await readTempOwner(directory).catch(() => null);
    const gone = owner ? abandonedTrialCheckouts.has(directory) || tempOwnerGone(owner) : unownedAfterMs !== null && await unownedStale(directory, unownedAfterMs);
    if (!gone) continue;
    try {
      // A swept kept build is no longer built: its entry goes as a trial's own taking-back removes it, so a later trial of that commit builds again.
      const size = await directoryBytes(directory) ?? 0, entry = await keptPlaceLinked(directory);
      if (entry) await rm(`${entry}.built`, { force: true }).catch(() => {});
      await removeTree(directory); await rm(tempOwnerMarker(directory), { force: true }); await rm(keptPlaceEntry(directory), { force: true });
      if (entry) await rm(entry, { force: true }).catch(() => {});
      abandonedTrialCheckouts.delete(directory); removed.push(directory); bytes += size;
    } catch { /* the next */ }
  }
  return { removed, bytes };
}
/** The same taking-back for callers that only need what went. */
export async function reclaimTrialCheckouts(root: string, prefixes?: readonly string[], unownedAfterMs?: number | null): Promise<string[]> {
  return (await sweepTrialCheckouts(root, prefixes, unownedAfterMs)).removed;
}
export async function clearTrialCheckout(directory: string, remove: (path: string) => Promise<void> = removeTree): Promise<void> {
  try { await remove(directory); } catch (error) { abandonedTrialCheckouts.add(directory); throw error; }
  await rm(tempOwnerMarker(directory), { force: true }).catch(() => {});
}

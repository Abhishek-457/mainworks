// Concern: GY-4917 — the loop releases a typed hold once its condition holds: the named item is
// done (merged and served, GY-4933), the named commit is served, or the named instant has passed.
import type { HoldUntil, Work } from '../model.js';
import type { GitRunner } from '../merge-writer/local-observation.js';

/**
 * `served` when it is `sha` or descends from it, else null. GY-5021: each checkout in `gits` is asked in
 * turn — the loop's own may lack a served commit the deploy fetched — and one that answers decides;
 * when none can resolve both commits, the error names them and git's words, and the hold stays.
 */
export async function commitServed(sha: string, served: string | null | undefined, gits: readonly GitRunner[]): Promise<string | null> {
  if (!served) return null;
  if (served.startsWith(sha)) return served;
  const errors: string[] = [];
  for (const git of gits) {
    const result = await git(['merge-base', '--is-ancestor', sha, served]);
    if (result.status === 0) return served;
    if (result.status === 1) return null;
    errors.push(result.stderr.trim() || `git exited ${result.status}`);
  }
  throw new Error(`git could not compare ${sha.slice(0, 12)} with the served commit ${served.slice(0, 12)}: ${errors.join('; ')}`);
}

type Deployed = (sha: string) => Promise<string | null>;

/** Why the hold's condition holds now, or null while it does not. */
export async function holdCleared(until: HoldUntil, work: readonly Work[], now: number, deployed?: Deployed): Promise<string | null> {
  if (until.kind === 'item') {
    // GY-4933: a merged item clears the hold once its merge is served; one closed unmerged, once done.
    const named = work.find(item => item.key === until.key && item.stage === 'done'), merge = named?.delivery?.mergeSha;
    if (!named) return null;
    if (!merge) return `${until.key} is done`;
    const served = deployed && await deployed(merge);
    return served ? `${until.key}'s merge ${merge.slice(0, 12)} is in the served commit ${served.slice(0, 12)}` : null;
  }
  if (until.kind === 'time') return Date.parse(until.at) <= now ? `${until.at} has passed` : null;
  return deployed && await deployed(until.sha) ? `${until.sha.slice(0, 12)} is deployed` : null;
}

/** The held items whose condition holds, with the reason each is released, and those whose check failed. */
export async function clearedHolds(work: readonly Work[], now: number, deployed?: Deployed) {
  const cleared: { item: Work; reason: string }[] = [], failed: { item: Work; error: string }[] = [];
  for (const item of work) {
    if (!item.hold || !item.holdUntil || item.stage === 'done') continue;
    const reason = await holdCleared(item.holdUntil, work, now, deployed).catch(error => { failed.push({ item, error: error instanceof Error ? error.message : String(error) }); return null; });
    if (reason) cleared.push({ item, reason: `Hold cleared: ${reason}` });
  }
  return { cleared, failed };
}

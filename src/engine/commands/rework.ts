import { record } from '../../store/mutations.js';
import { admin, releaseLeadHold, demand } from '../../model.js';
import { clearLaunchRefusal, recordRework } from '../../pipeline-speed.js';
import type { Ctx, Prepare } from './types.js';
import { preserveAssignment } from '../leases.js';
import { checkoutRoot, gitRunnerFor, resolveLandingBranch } from '../../merge-writer/local-observation.js';

/** GY-4779: a rework naming `revertedBy` reads, before the transaction, that the base branch holds that commit and which merge it reverts. */
export async function prepare({ engine, data }: Prepare) {
  if (!data.revertedBy) return;
  if (engine.gitRunner === undefined) engine.gitRunner = gitRunnerFor(checkoutRoot());
  demand(engine.gitRunner, 'The control plane has no checkout to read the base branch from', 503);
  const landing = await resolveLandingBranch(engine.gitRunner, engine.baseBranch);
  const base = `refs/remotes/origin/${landing}`;
  demand((await engine.gitRunner(['merge-base', '--is-ancestor', data.revertedBy, base])).status === 0, `${landing} does not hold ${data.revertedBy.slice(0, 12)} yet`, 409);
  data.revertsMerge = /This reverts commit ([0-9a-f]{40})\./.exec((await engine.gitRunner(['log', '-1', '--format=%B', data.revertedBy])).stdout)?.[1] ?? null;
}

/** GY-4779: a delivered item whose merge the base branch has reverted is no longer delivered: it reopens, and `run` sends it back to rework. */
export function screen({ data, work }: Ctx) {
  if (!data.revertedBy) return;
  demand(work.stage === 'done' && !work.closure && work.delivery?.mergeSha.toLowerCase() === data.revertsMerge, `${data.revertedBy.slice(0, 12)} does not revert ${work.key}'s delivered merge`, 409);
  work.stage = 'build';
  delete work.delivery;
  if (work.observation) work.observation = { ...work.observation, merged: false, mergeSha: null, mergedAt: null };
}

export async function run(c: Ctx) {
  const { db, actor, data, now, work } = c;
  if (actor.role !== 'operator-agent') admin(actor);
  demand(!work.observation?.merged, 'Merged work requires a follow-up task');
  work.reworkRequested = true;
  work.finishedBlockerHead = null;
  clearLaunchRefusal(work);
  // The round's brief: the next worker's request carries this reason and the attempt ledger (master/rework-brief.ts).
  const at = now.toISOString();
  const binding = data.binding ?? null;
  work.lastRework = { reason: data.reason, binding, at };
  work.reworkHistory = [...(work.reworkHistory ?? []), { attempt: work.submission?.epoch ?? work.epoch, reason: data.reason, binding, at }];
  // Reassignment discards whatever assignment still stood: its end is recorded here, the
  // last moment it is visible, and the item is claimable again.
  preserveAssignment(work);
  if (work.lease) await record(db, work, 'mainworks', 'lease.expired', { details: { owner: work.lease.owner, epoch: work.lease.epoch, expiresAt: work.lease.expiresAt, submission: work.submission, cause: 'rework', at: now.toISOString() } });
  recordRework(work, now);
  work.lease = null;
  // Reopening implementation is the authorized recovery for send-back.
  // A plan rejection remains owned by its originating lead and can only
  // be superseded by that lead's later approve-plan ruling.
  if (work.leadHold?.action === 'send-back') releaseLeadHold(work);
}

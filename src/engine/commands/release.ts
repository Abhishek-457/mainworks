import { record } from '../../store/mutations.js';
import { wakeJob } from '../../store.js';
import { activeLease } from '../../model.js';
import { submittedBranchMoved } from '../../model/assignment.js';
import { dropAttempt, endAttempt, stopLaunchRefusals } from '../../pipeline-speed.js';
import type { Ctx } from './types.js';
import { endedBySubmission } from '../leases.js';

/** GY-5028: the cause a release that states none records, so no attempt ends without one. */
export const releasedWithoutCause = 'the lease holder released it without stating a cause';

export async function run(c: Ctx) {
  const { db, actor, data, now, work } = c;
  endedBySubmission(work, data.epoch);
  activeLease(work, actor, data.epoch, now);
  if (data.failure) await record(db, work, actor.id, 'workspace.failed', { details: { epoch: data.epoch, message: data.failure.message, at: now.toISOString() } });
  // GY-1286: a rework workspace refused because the PR branch moved past the observed head can
  // only be built once that head is observed, so the release wakes the observation, prioritized.
  if (data.failure?.message.startsWith(submittedBranchMoved) && work.submission) await wakeJob(db, work.id, true);
  // GY-3905: a release always ends the attempt; its epoch is never reused, so a late command under it is refused.
  // GY-5028: the ending always names a cause: the failure, else the stated cause, else releasedWithoutCause.
  // GY-5833, GY-5869: an attempt whose session found no machine with room never started: it leaves the timeline as no attempt,
  // its claim and this release staying in the ledger, and its assignment/session records carry the authoritative notStarted mark.
  if (data.notStarted) {
    dropAttempt(work, data.epoch);
    if (work.lastAssignment && work.lastAssignment.epoch === data.epoch && work.lastAssignment.owner === actor.id) work.lastAssignment.notStarted = true;
    for (const session of work.sessions ?? []) {
      if (session.kind === 'implementation' && session.principal === actor.id
        && (session.epoch ?? Number(/:(\d+)$/.exec(session.id)?.[1])) === data.epoch) session.notStarted = true;
    }
  }
  else endAttempt(work, data.epoch, 'released', now, data.failure?.message ?? data.cause ?? releasedWithoutCause);
  work.lease = null;
  stopLaunchRefusals(work, now);
}

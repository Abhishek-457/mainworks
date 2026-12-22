import { decisionWork } from '../store/decision-read.js';
import { recordDispatch } from '../engine/evaluate.js';
import { once, record } from '../store/mutations.js';
import type pg from 'pg';
import { demand, operatorScopeIncludes, type Principal, type Work } from '../model.js';
import { endImplementationSessions } from '../model/sessions.js';
import { closeRefusal, closureRefRefusal, commitRef, itemRef, type Closure } from '../model/closure.js';
import { closeSchema } from '../model-boundary/closure.js';
import { deliveredObservationRefusal } from '../model/loop-observation.js';
import { dispatchHistoryLimit, type DispatchRequest } from '../model/dispatch.js';
import { humanRequestBlocker, retainedHumanRequests, type HumanRequest } from '../model/human-request.js';
import { endAttempt } from '../pipeline-speed.js';
import { save } from '../store.js';
import { authenticated } from './receipts.js';
import type { Services } from './routes.js';
import { gitRunnerFor } from '../merge-writer/local-observation.js';
import { setting } from '../setting.js';

type Db = pg.PoolClient;

/**
 * Close a work item that will never be delivered (`mainworks master close`): a duplicate, work a
 * delivered change already superseded, or work nobody wants any more. One transaction under the
 * coordination lock moves the item to the terminal stage with a `closure` record, cancels every
 * open review and producer request, withdraws an open human-only request so the Needs-you page
 * stops listing it, retires the item's action rows through the ordinary evaluation, and appends
 * `work.closed` with the actor and the reason. A live worker lease is ended by the closure, as a
 * release. Commit ancestry is read from the checkout before the transaction, never inside it.
 */
export async function closeWork(services: Services, caller: Principal, id: string, body: unknown, key: string) {
  const data = closeSchema.parse(body);
  const ref = data.ref ?? null;
  const receiptInput = { id, close: data };
  // A superseding commit must already be on the base branch; asked outside the transaction.
  let ancestry: { base: string; contained: boolean } | null = null;
  if (data.kind === 'superseded' && ref && !itemRef.test(ref) && commitRef.test(ref)) {
    const { engine } = services;
    if (engine.gitRunner === undefined) engine.gitRunner = gitRunnerFor(setting('REPOSITORY_ROOT') ?? process.cwd());
    demand(engine.gitRunner, 'The control plane has no checkout to verify that the superseding commit is on the base branch', 503);
    const baseRef = `refs/remotes/origin/${engine.baseBranch}`;
    const tip = await engine.gitRunner(['rev-parse', '--verify', '--quiet', baseRef]);
    demand(tip.status === 0 && tip.stdout.trim(), `The control plane's checkout does not hold ${baseRef}, so ${ref} cannot be verified against the base branch`, 503);
    ancestry = { base: tip.stdout.trim(), contained: (await engine.gitRunner(['merge-base', '--is-ancestor', ref, baseRef])).status === 0 };
  }
  return services.engine.store.transaction(async (db: Db, now: Date): Promise<Work> => {
    const actor = await authenticated(services, db, now, caller);
    return once(db, actor, key, receiptInput, async () => {
    demand(['admin', 'coordinator', 'operator-agent'].includes(actor.role), 'Only the master (coordinator or operator agent) or an admin may close work', 403);
    const all = await decisionWork(db, [id, ref]);
    const work = all.find(item => item.id === id || item.key === id); demand(work, 'Work item not found', 404);
    demand(operatorScopeIncludes(actor, work!), 'Work item is outside this operator-agent scope', 403);
    const refused = closeRefusal(work!); demand(!refused, refused!, 409);
    const badRef = closureRefRefusal(work!, all, data.kind, ref) ?? (data.kind === 'delivered-observation' ? deliveredObservationRefusal(work!, all, ref!, now) : null); demand(!badRef, badRef!, 422);
    if (ancestry) demand(ancestry.contained, `Commit ${ref} is not an ancestor of the base branch (${ancestry.base.slice(0, 12)}); an item is superseded only by work that landed`, 422);
    const closure: Closure = { kind: data.kind, reason: data.reason, ref, by: actor.id, at: now.toISOString(), from: work!.stage };
    const settled = settleOpenRequests(work!, closure, now);
    // A lease, lapsed or live, ends here, as released.
    if (work!.lease) { endAttempt(work!, work!.lease.epoch, 'released', now, `the item was closed as ${data.kind}`); work!.lease = null; }
    Object.assign(work!, { closure, stage: 'done', stageEnteredAt: now.toISOString(), blocker: null });
    endImplementationSessions(work!, `${work!.key} was closed as ${data.kind}`, now);
    services.engine.evaluate(work!, all, now);
    // Nothing closed may be merged, whatever its last gates said.
    Object.assign(work!, { mergeAuthorization: null });
    // The engine's own ledger entries for this evaluation (see waits.ts); internal to its transactions.
    await recordDispatch(db, work!, now);
    for (const request of settled.cancelled) await record(db, work!, 'mainworks', 'dispatch.cancelled', { details: { ...request, at: now.toISOString() } });
    await save(db, work!, actor.id, 'work.closed', now, { closure, actor: actor.id, reason: data.reason, cancelled: settled.cancelled.map(request => request.id), withdrawn: settled.withdrawn?.id ?? null, agentRequests: settled.agentRequests });
    return work!;
    });
  });
}

/** Cancel the item's open dispatch requests, withdraw its human-only request and resolve its agent requests. */
function settleOpenRequests(work: Work, closure: Closure, now: Date) {
  const at = now.toISOString(), resolution = `item closed as ${closure.kind}: ${closure.reason}`.slice(0, 2000);
  const cancelled: DispatchRequest[] = [];
  if (work.autoDispatch) {
    const state = work.autoDispatch;
    for (const request of [state.review, ...state.producers]) if (request && request.state === 'requested') cancelled.push({ ...request, state: 'cancelled', resolvedAt: at, resolution });
    work.autoDispatch = { review: null, producers: [], history: [...state.history, ...cancelled].slice(-dispatchHistoryLimit) };
  }
  let withdrawn: HumanRequest | null = null;
  if (work.humanRequest && !work.humanRequest.answer) {
    withdrawn = { ...work.humanRequest, answer: { by: closure.by, at, outcome: 'withdrawn', text: 'withdrawn: item closed', waitedMs: Math.max(0, now.getTime() - Date.parse(work.humanRequest.at)) } };
    work.humanRequests = [...(work.humanRequests ?? []), withdrawn].slice(-retainedHumanRequests);
    work.humanRequest = null;
    if (work.blocker?.startsWith(humanRequestBlocker)) { work.blocker = null; work.blockedAt = null; }
  }
  let agentRequests = 0;
  for (const request of work.agentRequests ?? []) {
    if (request.state !== 'open') continue;
    request.state = 'resolved'; request.resolvedAt = at; request.resolution = resolution; agentRequests++;
  }
  return { cancelled, withdrawn, agentRequests };
}

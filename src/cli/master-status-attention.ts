// Concern: the attention lines `mainworks master status` shows — each a pure predicate over one input, split from report assembly (GY-5226).
import { signedOutLines } from '../model/incidents.js';
import { runtimeLaunchBroken, runtimeLaunchFailurePrefix, shellBroken, shellFailurePrefix } from '../model/account-quota.js';
import { herdrEnvironmentCause } from '../master/herdr.js';
import type { Work } from '../model/work.js';
import type { DaemonState } from '../daemon/state.js';
import { herdrSnapshotKey } from '../daemon/cycle.js';
import { liveCooldowns } from '../daemon/sessions.js';
import { unlaunchableLine, unlaunchableNext, workerAccounts } from '../master/worker-pool.js';
import { unspecifiedModel, type FleetView } from '../model/registry.js';
import { formatAge } from '../model/duration.js';
import { standingHostCauses, type DispatchCursor } from '../dispatch/cursor.js';
import { liveReviewRequest } from '../model/dispatch.js';
import { staleReviewReason, type ReviewRecord } from '../reviewer.js';
import { allowanceSentence, allowanceWarning, holdSentence } from '../model/allowance.js';
import type { LockHold, SlowQuery } from '../store/slow-queries.js';
/**
 * GY-5108: one line per hold with no release condition held for over 12 hours (an older hold without
 * `heldAt` counts from its stage entry). A resume time written only in a hold's reason is never acted
 * on — GY-4772 sat 22 hours that way — so the line names the item, how long, the reason and both ways out.
 */
const staleHoldMs = 12 * 3_600_000;
export const staleHoldAttention = (open: readonly Work[], now: number) => open
  .filter(item => item.hold && !item.holdUntil && now - Date.parse(item.heldAt ?? item.stageEnteredAt) > staleHoldMs)
  .map(item => { const since = item.heldAt ?? item.stageEnteredAt, reason = item.holdReason?.trim(); return { subject: item.key,
    text: `${item.key} has been held for ${formatAge(since, now)} with no release condition${reason ? `: ${reason}` : ''}`,
    next: `Resume it with mainworks lead release ${item.key} REASON; to keep waiting, release it, then mainworks lead hold ${item.key} --until ISO REASON so the loop lifts it at that instant` }; });
/** GY-4121: each host cause once, with how many items it blocks and the operator's one-line fix. */
export const hostCauseAttention = (cursor: Pick<DispatchCursor, 'hostCauses' | 'failures'>) => standingHostCauses(cursor).map(cause => ({ subject: 'this host',
  text: `${cause.key[0]!.toUpperCase()}${cause.key.slice(1)} blocks ${cause.items.length} item${cause.items.length === 1 ? '' : 's'} (${cause.items.join(', ')}); their retries are paused`,
  next: cause.tool ? `${cause.fix}, or mainworks master host-causes clear once fixed` : cause.fix }));
/** GY-5087: one standing attention line when the loop's Herdr snapshot failed, naming the missing piece and its fix. */
export const herdrSnapshotAttention = (state: Pick<DaemonState, 'actions'> | null | undefined) => {
  const action = state?.actions?.[herdrSnapshotKey];
  if (!action || action.state !== 'failed') return [];
  const cause = herdrEnvironmentCause(action.detail);
  return [{
    subject: 'Herdr',
    text: action.detail,
    next: cause?.fix ?? 'Fix the Herdr error named above and restart the loop unit; this clears on the next cycle Herdr answers',
  }];
};
/** GY-5085: a host cause the batch gate or its diagnostics hit on another repository's install, standing as the fault reporter's line: filed nowhere for want of an upstream, or refused by one that is asked again later. */
export const gateHostCauseAttention = (state: Pick<DaemonState, 'actions'> | null | undefined) =>
  Object.entries(state?.actions ?? {}).filter(([key, action]) => key.startsWith('host-cause:') && action.state === 'failed')
    .map(([, action]) => ({ subject: 'the batch gate', text: action.detail, next: /Could not file it to the upstream install/.test(action.detail)
      ? 'The next gate or diagnostics run that hits the cause asks the upstream install again an hour later; once the host is fixed, the Lead clears this line with mainworks lead host-causes clear'
      : 'Once the host is fixed, the Lead clears this line with mainworks lead host-causes clear' }));
/** GY-4490: the server's last reconciliation time in one line, flagged when it exceeds 10 seconds. */
export interface LastReconcile { at: string; ms: number }
export const slowReconcileBoundMs = 10_000;
export const reconciliationLine = (last: LastReconcile | null, now: number): string | null => {
  if (!last || !Number.isFinite(last.ms)) return null;
  const duration = last.ms >= 1000 ? `${(last.ms / 1000).toFixed(1)} s` : `${Math.round(last.ms)} ms`;
  return `Last reconciliation: ${duration} (${formatAge(Date.parse(last.at), now)} ago)${last.ms > slowReconcileBoundMs ? ' — slow, over 10 s bound' : ''}`;
};
export const slowReconcileAttention = (last: LastReconcile | null, now: number) =>
  last && last.ms > slowReconcileBoundMs
    ? [{ subject: 'reconciliation', text: `The server's last reconciliation took ${(last.ms / 1000).toFixed(1)} s (${formatAge(Date.parse(last.at), now)} ago), over the 10 s bound`,
      next: 'Check CPU contention on the control-plane host; trial containers and builder sessions must run at lower priority than the server' }]
    : [];
/** GY-3757: one line naming the slowest database query of the last 10 minutes, when the server reports one past 3 s. */
export const slowQueryAttention = (slowest: SlowQuery | null, now: number) => slowest ? [{ subject: 'database',
  text: `The slowest database query of the last 10 minutes took ${(slowest.ms / 1000).toFixed(1)} s, ${formatAge(slowest.at, now)} ago${slowest.caller ? `, asked by ${slowest.caller}` : ''}: ${slowest.name}`,
  next: 'File a fix for the query it names if it repeats' }] : [];
/** GY-3799: one line naming the longest coordination-lock hold of the last 10 minutes, when one held it 1 s or more. */
export const lockHoldAttention = (hold: LockHold | null, now: number) => hold ? [{ subject: 'database',
  text: `The longest coordination-lock hold of the last 10 minutes was ${(hold.ms / 1000).toFixed(1)} s, ${formatAge(hold.at, now)} ago, by ${hold.name}`,
  next: 'File a fix moving its slow work out of the transaction if it repeats' }] : [];
/**
 * GY-3421: an item whose review request the loop could not launch — every launch refused, its
 * attempts spent, or reviewer capacity exhausted — one line naming the item, why no reviewer is
 * eligible and what would make one eligible. GY-3729: none while a reviewer session is live on the
 * item's current head — the same pending record master review refuses a second launch for.
 */
export function reviewLaunchAttention(open: readonly Work[], cursor: Pick<DispatchCursor, 'failures' | 'abandoned' | 'capacity'> & Partial<Pick<DispatchCursor, 'hostCauses'>>, now: number, reviews: readonly ReviewRecord[] = []) {
  const capacity = cursor.capacity.review && Date.parse(cursor.capacity.review.recheckAt) > now ? cursor.capacity.review : null;
  return open.flatMap(item => {
    const request = liveReviewRequest(item);
    const live = reviews.some(record => record.state === 'pending' && record.key === item.key && !staleReviewReason(record, [...open]));
    // GY-4121: a refusal for a standing host cause is named once, on the cause's own line.
    if (request && cursor.hostCauses?.[cursor.failures[request.id]?.hostCause ?? '']) return [];
    const reason = request && !live && ((cursor.abandoned[request.id] ?? cursor.failures[request.id])?.reason ?? capacity?.reason);
    return reason ? [{ subject: item.key, text: `${item.key}'s review of ${request.sha.slice(0, 12)} has no reviewer: ${reason}`,
      next: `Make a reviewer account eligible — log it in, wait for its reset, or add one to the reviewer role (mainworks master registry role set reviewer ACCOUNT[,ACCOUNT…] --reason R) — then mainworks master review ${item.key}` }] : [];
  });
}
/** GY-3441: each enabled account serving a role that is held as not logged in, with why, so a skipped reviewer is named. */
/** The registry as the worker count reads it: the view's roles under their role names. */
export const workerFleet = (fleet: FleetView | null) => fleet?.roles ? { runtimes: fleet.runtimes ?? [], accounts: fleet.accounts ?? [], roles: fleet.roles.map(role => ({ ...role, name: role.role })) } : null;
/** GY-3730: one attention line naming the worker accounts no worker launch can start; they are not counted as workers. */
export const unlaunchableWorkerAttention = (fleet: FleetView | null) => { const fleetView = workerFleet(fleet), line = fleetView && unlaunchableLine(workerAccounts(fleetView).unlaunchable);
  return line ? [{ subject: 'workers', text: line, next: unlaunchableNext }] : []; };
export const launchCooldownAttention = (state: Pick<DaemonState, 'launchCooldowns'>, now: number) => liveCooldowns(state, now).map(entry =>
  ({ subject: `account ${entry.account} on ${entry.host}`, text: `${entry.account} is cooled down on ${entry.host} until ${entry.until}: ${entry.reason}`, next: `Nothing to do; ${entry.account} launches on ${entry.host} again after ${entry.until}` }));
export const loggedOutAttention = (fleet: (Pick<FleetView, 'accounts'> & Partial<Pick<FleetView, 'roles' | 'runtimes'>>) | null) => signedOutLines(fleet).map(({ account, text }) =>
  ({ subject: `account ${account}`, text, next: text.slice(text.indexOf(': ') + 2) }));
/** GY-3499: `NAME: about 24% of this week left, back Sun 22 Nov 05:00`, one line per account; GY-5606: one held for its provider's limit says how long and when it is back. */
export const accountAllowances = (fleet: Pick<FleetView, 'accounts'> | null, now: number) => (fleet?.accounts ?? []).map(account => `${account.name}: ${holdSentence(account, now) ?? allowanceSentence(account.usage, now)}`);
/** GY-3499: each account with live sessions past 80% of a window; the row goes once the window resets or a reading drops under 80%. */
export const allowanceAttention = (fleet: Pick<FleetView, 'accounts'> | null, now: number) => (fleet?.accounts ?? []).flatMap(account => { const row = allowanceWarning(account, now); return row ? [row] : []; });
/** GY-3596: each enabled account caught running a model other than its own, naming both. */
export const wrongModelAttention = (fleet: Pick<FleetView, 'accounts'> | null) => (fleet?.accounts ?? []).filter(account => account.enabled && account.quota === 'broken' && account.reason?.startsWith('ran on ')).map(account =>
  ({ subject: `account ${account.name}`, text: `${account.name} ${account.reason}; it takes no new session`, next: `Make ${account.name} run ${account.model}, or register the model it runs; its next live check, within 30 minutes, clears the hold` }));
/** GY-5055, GY-5260: each runtime that cannot start on a machine — its shell (GY-5055), or its binary under the session confinement (GY-5260) — with the failure line; it takes no session there until a live check passes. */
export const brokenShellAttention = (fleet: Pick<FleetView, 'accounts'> | null) => [...new Map((fleet?.accounts ?? []).filter(account => account.enabled && (shellBroken(account) || runtimeLaunchBroken(account)))
  .map(account => [`${account.runtime}@${account.host}`, runtimeLaunchBroken(account)
    ? { subject: `runtime ${account.runtime}`, text: `The ${account.runtime} runtime cannot start on ${account.host}: ${account.reason!.slice(runtimeLaunchFailurePrefix.length)}`,
      next: `Repair the ${account.runtime} install on ${account.host}; its next live check, within 30 minutes, lets it launch there again` }
    : { subject: `runtime ${account.runtime}`, text: `The ${account.runtime} runtime cannot start its shell on ${account.host}: ${account.reason!.slice(shellFailurePrefix.length)}`,
      next: `Repair the sandbox on ${account.host}; a live check that runs a shell command, within 30 minutes, returns ${account.runtime}` }])).values()];
/** GY-3788: each enabled account whose live check hit its own environment fault, recorded once as attention while leaving the account usable. */
export const checkFaultAttention = (fleet: Pick<FleetView, 'accounts'> | null) => (fleet?.accounts ?? []).filter(account => account.enabled && account.fault).map(account =>
  ({ subject: `account ${account.name}`, text: `${account.name}: ${account.fault}`, next: `Fix the live check environment for ${account.name}; the account stays usable and its next passing check clears this` }));
/** GY-3302: each enabled account serving a role whose model names no concrete id runs its runtime's default, perhaps a free model. */
export const unspecifiedModelAttention = (fleet: Pick<FleetView, 'accounts'> | null) => (fleet?.accounts ?? []).filter(account => account.enabled && account.roles.length).flatMap(account => {
  const text = unspecifiedModel(account);
  return text ? [{ subject: `account ${account.name}`, text, next: `mainworks master registry model set ${account.model} --id ID --reason REASON names the model it runs` }] : [];
});

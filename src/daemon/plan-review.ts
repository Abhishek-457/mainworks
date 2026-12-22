// Concern: GY-5233 — the Lead's plan review. A goal finishing, a goal whose open items none can move
// for 30 minutes, and reactive fixes over 30% of the last day's merges each wake the Lead once per
// episode with one review prompt; the subject drops when the episode ends.
import { createHash } from 'node:crypto';
import type { Work } from '../model/work.js';
import { isClosed } from '../model/closure.js';
import { goalName } from '../model/project-memory.js';
import type { MasterSessionState } from './state.js';
import type { MasterCause } from './master-stalled-delivery.js';
import { isReactiveItem } from './stall-alarm.js';

export const planReviewPrefix = 'plan-review:';
const dayMs = 24 * 3_600_000;
/** A goal whose open items none can move this long wakes the Lead. */
export const goalStallMs = 30 * 60_000;
/** Reactive fixes over this share of the last day's merges wake the Lead. */
export const reactiveShare = 0.3;

const doneAt = (item: Work) => Date.parse(item.delivery?.mergedAt ?? item.stageEnteredAt);
const goalKey = (kind: string, goal: string) => `${planReviewPrefix}${kind}:${createHash('sha1').update(goal).digest('hex').slice(0, 16)}`;

/** The plan-review causes this cycle. `movable` says whether an open item can move; the stall clock per goal is kept on `master.planStalls`. */
export function planReviewCauses(work: readonly Work[], master: MasterSessionState, now: number, movable: (item: Work) => boolean): MasterCause[] {
  const live = work.filter(item => !isClosed(item)), goals = new Map<string, Work[]>(), causes: MasterCause[] = [], stalls: Record<string, string> = {};
  for (const item of live) if (item.goal) goals.set(goalName(item.goal), [...goals.get(goalName(item.goal)) ?? [], item]);
  for (const [goal, items] of goals) {
    const open = items.filter(item => item.stage !== 'done');
    if (!open.length) {
      const last = items.reduce((a, b) => doneAt(b) > doneAt(a) ? b : a);
      if (now - doneAt(last) < dayMs)
        causes.push({ key: goalKey('goal-done', goal), digest: last.key, detail: `Milestone "${goal}" is done: its last item ${last.key} merged. Review the plan: check what shipped against the milestone's outcome, close stale items, and file what the milestone still needs or set the next milestone.` });
      continue;
    }
    if (open.some(item => movable(item) && !item.blocker)) continue;
    const since = master.planStalls[goal] ?? new Date(now).toISOString();
    stalls[goal] = since;
    if (now - Date.parse(since) >= goalStallMs)
      causes.push({ key: goalKey('goal-stalled', goal), digest: since.slice(0, 40), detail: `Milestone "${goal}" has ${open.length} open item(s) and none could move since ${since}: each is held, blocked or waits on an unfinished item. Review the plan: unblock, split, reorder or drop items so the milestone moves.` });
  }
  master.planStalls = stalls;
  // GY-5597: the same merges and reactive rule as the flow numbers' 24 hours, so the wake's share is the one `lead status` shows.
  const merged = work.filter(item => { const at = Date.parse(item.delivery?.mergedAt ?? item.observation?.mergedAt ?? ''); return at > now - dayMs && at <= now; });
  const reactive = merged.filter(isReactiveItem);
  if (merged.length && reactive.length / merged.length > reactiveShare)
    causes.push({ key: `${planReviewPrefix}reactive`, digest: 'episode', detail: `Reactive fixes are ${reactive.length} of ${merged.length} merges in the last 24 hours (${Math.round(100 * reactive.length / merged.length)}%, over 30%). Review the plan: find what keeps breaking and file its root fix ahead of new features.` });
  return causes;
}

/** The last plan review a wake or launch delivered: when, and the causes' prompts. */
export function recordPlanReview(master: MasterSessionState, causes: readonly MasterCause[], at: string) {
  const review = causes.filter(cause => cause.key.startsWith(planReviewPrefix));
  if (review.length) master.lastReview = { at, cause: review.map(cause => cause.detail).join('\n').slice(0, 2000) };
}

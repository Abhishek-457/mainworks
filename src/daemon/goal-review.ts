// Concern: GY-5104 — on the deploy that makes a goal's last open item live, the loop launches one goal
// review of it (src/goal-review.ts); the served commit read is the deploy alert's (delivery-alerts.ts).
// The goals a deploy made live stay on the cursor until a review of them settles, so a review whose
// launch failed is tried again rather than lost with the deploy that owed it.
import type { Cycle } from './cycle.js';
import { goalReviewLookbackMs, goalReviewsOwed, goalsMadeLive, goalsUnread, openItems } from '../model/goal-review.js';

const running = new Set<string>();

/** Launches the goal review this cycle owes, beside the cycle (one at a time: each spends a browser and a model run); answers the launched run. */
export async function goalReviewStep(cycle: Pick<Cycle, 'config' | 'state' | 'effects' | 'snapshot' | 'clock' | 'log'>): Promise<Promise<unknown>[]> {
  const { config, state, effects, snapshot, clock, log } = cycle;
  const reads = effects.mergeWriter, launch = effects.goalReview;
  if (config.forPerson || !launch || !reads?.git) return [];
  const cursor = state.goalReview;
  const before = JSON.stringify(cursor);
  const served = (await reads.serveRecord?.().catch(() => null))?.commit ?? (await Promise.resolve(effects.servingCommit?.()).catch(() => null)) ?? null;
  if (served && served !== cursor.served) {
    // What this deploy newly serves. The first served commit the loop reads bounds no range: a goal it
    // already serves live is found by its items merged this week, the window the Goals page keeps one open.
    const range = cursor.served ? [`${cursor.served}..${served}`] : ['--since', new Date(clock - goalReviewLookbackMs).toISOString(), served];
    const listed = await reads.git(['rev-list', ...range]).catch(() => null);
    // A checkout that has not fetched the served commit answers nothing: that deploy is read again next cycle, not crossed off.
    if (listed !== null) {
      const newly = new Set(listed.split('\n').map(line => line.trim()).filter(Boolean));
      cursor.pending = [...new Set([...cursor.pending, ...goalsMadeLive(snapshot.work, newly)])].slice(-100);
      cursor.served = served;
    }
  }
  // GY-5430: a goal that passed with no reading standing (before readings were kept, or read before an item went live) is owed one again.
  cursor.pending = [...new Set([...cursor.pending, ...goalsUnread(snapshot.work)])].slice(-100);
  const { due, settled } = goalReviewsOwed(snapshot.work, cursor.pending, clock);
  cursor.pending = cursor.pending.filter(goal => !settled.includes(goal));
  if (JSON.stringify(cursor) !== before) await effects.persist(state);
  const next = due[0];
  if (!next || running.size) return [];
  running.add(next.goal);
  log(`[mainworks-master] cycle ${state.cycle}: goal review of "${next.goal}" launched`);
  return [Promise.resolve().then(() => launch({ ...next, open: openItems(snapshot.work) })).catch(error => log(`[mainworks-master] goal review of "${next.goal}" failed: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => running.delete(next.goal))];
}

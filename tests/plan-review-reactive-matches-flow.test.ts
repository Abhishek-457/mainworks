import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planReviewCauses } from '../src/daemon/plan-review.js';
import type { MasterSessionState } from '../src/daemon/state.js';
import { flowItems } from '../src/server/flow.js';
import { flowNumbers } from '../src/flow-numbers.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5597: the plan review's reactive-share wake counts the merges the flow numbers mark reactive
// (a fault, a repair, a hotfix, priority 0), not every item of type bug, so its percent is the
// reactive share `lead status` flow reports for the same 24 hours.
const now = Date.parse('2026-12-08T09:00:00Z'), hourAgo = '2026-12-08T08:00:00Z', twoDaysAgo = '2026-12-06T08:00:00Z';
const merged = (key: string, extra: Record<string, unknown> = {}, at = hourAgo) =>
  workFixture({ key, stage: 'done', stageEnteredAt: at, delivery: { mergedAt: at } as any, ...extra });
const review = (work: ReturnType<typeof merged>[]) =>
  planReviewCauses(work, { planStalls: {} } as unknown as MasterSessionState, now, () => true).find(cause => cause.key === 'plan-review:reactive');
const flow24h = (work: ReturnType<typeof merged>[]) => flowNumbers(flowItems(work, [], new Map(), new Map(), now), 24, now);

test('unit:plan-review-reactive-matches-flow — the wake counts flow-reactive merges and its percent equals the 24h flow share', () => {
  const work = [
    merged('GY-1', { type: 'feature', priority: 0, title: 'Repair the nightly export' }),
    merged('GY-2', { faultKey: 'sre:stock-sync', title: 'The stock sync stopped answering' }),
    merged('GY-3', { title: 'Hotfix: checkout answers 500 on an empty cart' }),
    merged('GY-4', { type: 'chore', yardRepair: true, title: 'Trial-host disk-floor cleanup' }),
    merged('GY-5', { type: 'bug', title: 'Tooltip clips at 390 px' }),
    merged('GY-6', { type: 'bug', title: 'Cart badge off by one' }),
    merged('GY-7'), merged('GY-8'), merged('GY-9'),
    merged('GY-10', { priority: 0 }, twoDaysAgo),
  ];
  const flow = flow24h(work);
  assert.equal(flow.merges, 9);
  assert.equal(flow.reactiveMerges, 3, 'the flow numbers mark the fault, the hotfix and the priority-0 repair reactive, not the yard repair (GY-5381)');
  const share = Math.round(100 * flow.reactiveMerges! / flow.merges);
  assert.match(review(work)?.detail ?? '', new RegExp(`Reactive fixes are ${flow.reactiveMerges} of ${flow.merges} merges in the last 24 hours \\(${share}%, over 30%\\)`),
    'the wake reads the same count and share as the flow');

  // Bugs that are not repairs are no reactive spike: one reactive merge of six is under 30% in both.
  const bugs = [merged('GY-1', { priority: 0 }), merged('GY-5', { type: 'bug' }), merged('GY-6', { type: 'bug' }), merged('GY-11', { type: 'bug' }), merged('GY-7'), merged('GY-8')];
  assert.equal(flow24h(bugs).reactiveMerges, 1);
  assert.equal(review(bugs), undefined, 'four bug-type merges of six do not wake the Lead when the flow counts one reactive');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planReviewCauses } from '../src/daemon/plan-review.js';
import type { MasterSessionState } from '../src/daemon/state.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5381: a yard repair (a host fault such as a trial-host disk-floor cleanup) is no reactive fix
// in the 24h reactive-fix ratio, so host faults alone never wake the Lead's plan review. GY-5597: the
// ratio's merges are the flow numbers' merges, so host faults stay in the denominator.
const now = Date.parse('2026-12-08T09:00:00Z'), mergedAt = '2026-12-08T08:00:00Z';
const merged = (key: string, extra: Record<string, unknown> = {}) =>
  workFixture({ key, stage: 'done', stageEnteredAt: mergedAt, delivery: { mergedAt } as any, ...extra });
const reactive = (work: ReturnType<typeof merged>[]) =>
  planReviewCauses(work, { planStalls: {} } as unknown as MasterSessionState, now, () => true).find(cause => cause.key === 'plan-review:reactive');

test('unit:plan-review-excludes-host-faults — yard repairs and host faults are never reactive fixes in the 24h ratio', () => {
  const cleanup = merged('GY-1', { type: 'bug', priority: 0, title: 'Trial-host disk-floor cleanup', yardRepair: true });
  assert.equal(reactive([cleanup]), undefined, 'a host-fault yard repair alone is no reactive spike');
  const hostFault = merged('GY-9', { type: 'bug', title: 'Host cause: disk-floor', faultKey: 'host-cause:disk-floor' });
  assert.equal(reactive([hostFault]), undefined, 'a host-fault item alone is no reactive spike');
  assert.equal(reactive([cleanup, hostFault, merged('GY-2', { type: 'chore', yardRepair: true }), merged('GY-3')]), undefined,
    'yard repairs and host faults never count as reactive fixes');

  const fault = merged('GY-4', { faultKey: 'sre:stock-sync' });
  assert.match(reactive([fault, merged('GY-5'), cleanup])?.detail ?? '', /Reactive fixes are 1 of 3 merges in the last 24 hours \(33%, over 30%\)/,
    'only the real fault is reactive; the yard repair is a merge');
  assert.equal(reactive([fault, merged('GY-5'), merged('GY-6'), hostFault]), undefined, 'one reactive fix of four merges is under 30%');
});

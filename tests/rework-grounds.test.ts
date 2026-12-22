import { test } from 'node:test';
import assert from 'node:assert/strict';
import { neededRework } from '../src/daemon/rework.js';
import type { Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-163, 2026-09-24: a new head arrived with the previous head's review findings still open. The
// loop asked for rework at once; the approver refused it as premature, since the reviewer had not
// judged the head. The reviewer then requested changes on that head, and the loop never asked
// again: both requests were keyed on the head alone, and the refusal barred the key. A rework
// binding therefore names its grounds beside the head.

const head = 'a'.repeat(40), base = 'b'.repeat(40), at = '2026-09-24T06:00:00.000Z';

function item(reviews: { state: string; reviewer: string; submittedAt?: string }[]): Work {
  const candidate = { sha: head, baseSha: base, pr: 154, branch: 'mainworks/gy-163-1', author: 'worker' };
  return workFixture({
    id: 'gy-163', key: 'GY-163', title: 'Held fixes', type: 'bug', priority: 0, criteria: [{ id: 'AC-1', text: 'Specified work', proofs: ['e2e:fixture'] }],
    stage: 'review', revision: 4, policyRevision: 2, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 2, candidate, submission: { epoch: 2, pr: 154 }, gates: [],
    observation: { candidate, checks: [], reviews: reviews.map(review => ({ submittedAt: at, ...review, sha: head })), merged: false, mergeSha: null, mergeable: true, protected: true,
      files: ['src/a.ts'], scopeFiles: [], at, baseTip: base, baseTree: base, baseTipContained: true } as never,
  });
}
const decide = (work: Work) => neededRework(work);

test('unit:rework-waits-for-review-and-keys-its-grounds — an unreviewed head is not sent back, and a verdict on the head is a request keyed on that verdict', () => {
  // Not yet reviewed: no rework is asked for.
  assert.equal(decide(item([])), null, 'rework before the head is reviewed is premature');
  // The reviewer requests changes on that head: a rework keyed on the verdict, not the head alone.
  const verdict = decide(item([{ state: 'CHANGES_REQUESTED', reviewer: 'mainworks-reviewer[bot]' }]));
  assert.equal(verdict?.binding, `${head}:verdict:mainworks-reviewer[bot]`);
  // An approved head owes no rework.
  assert.equal(decide(item([{ state: 'APPROVED', reviewer: 'mainworks-reviewer[bot]' }])), null);
});

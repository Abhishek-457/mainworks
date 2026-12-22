import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewPrompt } from '../src/reviewer.js';
import { reviewStandard } from '../src/review-prompt.js';
import { mergeOne,mergeQueue } from '../src/merge-writer/executor.js';
import { mergePortsFixture } from './helpers/merge-writer-cycle.js';
import { workFixture } from './helpers/work-fixture.js';

const head = 'a'.repeat(40), base = 'b'.repeat(40);
// GY-3044 was held for results of these cases before the approval that starts their trial.
const cases = ['create-work-item', 'board', 'work-item-detail'];
const criteria = cases.map((name, i) => ({
  id: `AC-${i + 1}`, text: `Bind e2e/cases/${name}.json to the implemented user flow.`, proofs: [`e2e:${name}`],
}));
const binding = { key: 'GY-3044', pr: 1, sha: head, baseSha: base, policyRevision: 1 };

test('integration:reviewer-stage-order — GY-3044 briefs allow approval before trusted trial results while judging bound case implementation', () => {
  const prompts = [
    reviewPrompt({ repository: 'owner/project' }, binding, undefined, undefined, criteria),
    reviewPrompt({ repository: 'owner/project' }, binding, undefined, undefined, criteria,
      undefined, undefined, undefined, undefined, undefined, { head, baseTip: base }),
    reviewStandard({ key: binding.key, head, base }, criteria),
  ];
  for (const prompt of prompts) {
    for (const criterion of criteria) assert.ok(prompt.includes(`[${criterion.id}] ${criterion.text}`));
    assert.match(prompt, /from code and test coverage, including bound E2E cases/);
    assert.match(prompt, /missing later trusted results do not block review/);
    assert.match(prompt, /missing or inadequate test implementation can/);
    assert.match(prompt, /the batch gate then runs its test\/E2E proofs on main and reverts it if they fail/);
    assert.match(prompt, /Never waive gates or ask workers for trusted evidence/);
    assert.match(prompt, /Post APPROVE or REQUEST_CHANGES before merge/);
    assert.doesNotMatch(prompt, /checks one case|check one case/);
  }
});

test('integration:reviewer-stage-order — approval lands the GY-3044 head without evidence or a trial; its bound E2E cases are the batch gate\'s to run on main', async () => {
  const work = workFixture({
    id: 'work-3044', key: binding.key, title: 'Create and inspect work', risk: 'sensitive', criteria, stage: 'build',
    createdAt: new Date(0).toISOString(), stageEnteredAt: new Date(0).toISOString(),
    submission: { epoch: 1, pr: 1 }, candidate: { sha: head, baseSha: base },
    observation: { source: 'control-plane', merged: false, candidate: { sha: head }, files: ['src/store/schema.ts'] },
    gates: [{ name: 'build', passed: true }, { name: 'review', passed: false }, { name: 'test', passed: false }],
  } as never);
  assert.equal(mergeQueue([work], {}, 0).next, null, 'an unapproved head is owed nothing');
  work.gates.find(gate => gate.name === 'review')!.passed = true;
  assert.equal(mergeQueue([work], {}, 0).next, work, 'approval makes the head due with no trusted results yet');
  const order: string[] = [];
  const ports = mergePortsFixture({
    now: () => 0, fetch: async () => base,
    merge: async mergedHead => { assert.equal(mergedHead, head); return { mergeSha: head, files: ['tests/flows.test.ts'] }; },
    trial: async () => { order.push('trial'); throw new Error('no trial runs before the landing'); },
    push: async sha => { assert.equal(sha, head); order.push('push'); return 'pushed'; },
  });
  assert.equal((await mergeOne(ports, work)).outcome, 'merged');
  assert.deepEqual(order, ['push']);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSchema } from '../src/model-boundary/work.js';
import { evaluate } from '../src/model-boundary/gates.js';
import { type Observation, type Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-406 gave the control-plane App a ruleset bypass the main guard still lands its reverts with.
// GY-1234 removed the repair lane built on it: under GitHub delivery GitHub merges on its own
// branch protection, so there is no Mainworks merge path left to repair.

const head = 'a'.repeat(40), base = 'b'.repeat(40);

test('unit:legacy-repair-field — stored repair fields load and evaluate without affecting gates', () => {
  // A new item cannot carry the retired field.
  assert.equal(createSchema.safeParse({ title: 't', criteria: [{ id: 'AC-1', text: 'x', proofs: ['unit:x'] }], repair: 'merge-path' }).success, false);

  // An item stored before the removal — its document as work_items holds it — loads and evaluates.
  const candidate = { sha: head, baseSha: base, pr: 206, branch: 'mainworks/gy-9-1', author: 'worker' };
  const stored = JSON.stringify(workFixture({ id: 'work-9', key: 'GY-9', title: 'Fix the merge path', type: 'bug', priority: 0, criteria: [{ id: 'AC-1', text: 'Merges', proofs: ['unit:merges'] }],
    systemDriven: undefined, repair: 'merge-path', stage: 'build', revision: 9, epoch: 1, candidate, submission: { epoch: 1, pr: 206 }, gates: [],
    createdAt: '2026-09-25T00:00:00.000Z', updatedAt: '2026-09-25T00:00:00.000Z', stageEnteredAt: '2026-09-25T00:00:00.000Z',
    observation: { at: '2026-09-25T00:01:00.000Z', candidate, reviews: [], checks: [], protected: true, mergeable: true, merged: false, prState: 'open', draft: false } as unknown as Observation }));
  const loaded = JSON.parse(stored) as Work;
  assert.equal(loaded.repair, 'merge-path');
  const evaluated = evaluate(loaded, [loaded], new Date('2026-09-25T00:02:00.000Z'));
  assert.deepEqual(evaluated.gates.map(gate => gate.name).slice(0, 2), ['ready', 'build']);
  assert.equal(evaluated.gates.find(gate => gate.name === 'test')?.passed, false, 'judged by its gates like any other item');
  const plain = JSON.parse(stored) as Work; delete plain.repair;
  assert.deepEqual(evaluated, evaluate(plain, [plain], new Date('2026-09-25T00:02:00.000Z')), 'the retired field changes nothing');
});

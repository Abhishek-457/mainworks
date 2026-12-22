import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateOutcomeReason, runGate } from '../src/batch-gate.js';
import { git } from './helpers/git-repo.js';
import { stepGateWorld } from './helpers/step-gate-world.js';

// GY-5608: a gate run keeps running an e2e case past its first failing step, so a case with three independently failing
// steps names all three, each with its test file, in one outcome, and one revert takes out all three culprits.

test('unit:gate-reports-every-failing-step — three independently failing steps of one case are reported with their test files in one outcome', { timeout: 180_000 }, async () => {
  const w = await stepGateWorld('every-failing-step', async land => {
    await land.merge('gy-1', 'docs/notes.md', 'notes\n', 'GY-1: notes', 'Merge GY-1: notes');
    await land.merge('gy-2', 'src/a.ts', 'export const a = 2;\n', 'GY-2: a', 'Merge GY-2: a');
    await land.merge('gy-3', 'src/b.ts', 'export const b = 2;\n', 'GY-3: b', 'Merge GY-3: b');
    await land.merge('gy-4', 'tests/c.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { c } from '../src/c.ts';\ntest('c', () => assert.equal(c, 2));\n", 'GY-4: c', 'Merge GY-4: c');
  });
  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', JSON.stringify(outcome));
  if (outcome.outcome !== 'reverted') return;
  assert.equal(outcome.check, 'e2e:page');
  assert.deepEqual(outcome.steps, [
    'step 2 module a works (tests/a.test.ts): culprit GY-2',
    'step 3 module b works (tests/b.test.ts): culprit GY-3',
    'step 4 module c works (tests/c.test.ts): culprit GY-4',
  ], 'every failing step, its test file and its culprit');
  assert.match(gateOutcomeReason(outcome)!, /step 2 module a works \(tests\/a\.test\.ts\)[^]*step 3 module b works \(tests\/b\.test\.ts\)[^]*step 4 module c works \(tests\/c\.test\.ts\)/);
  assert.equal(outcome.culprit, 'GY-2, GY-3, GY-4', 'the three culprits are reverted together');
  assert.equal(w.revertTrials.length, 1, 'one revert trial');
  assert.equal(w.pushes.length, 1, 'one revert pushed');
  const main = git(w.yard.origin, 'rev-parse', 'main');
  assert.equal(git(w.yard.origin, 'show', `${main}:src/a.ts`).trim(), 'export const a = 1;');
  assert.equal(git(w.yard.origin, 'show', `${main}:src/b.ts`).trim(), 'export const b = 1;');
  assert.match(git(w.yard.origin, 'show', `${main}:tests/c.test.ts`), /assert\.equal\(c, 1\)/);
  assert.equal(git(w.yard.origin, 'show', `${main}:docs/notes.md`).trim(), 'notes', 'GY-1 stays on main');
});

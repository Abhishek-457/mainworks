import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate } from '../src/batch-gate.js';
import { git } from './helpers/git-repo.js';
import { stepGateWorld } from './helpers/step-gate-world.js';

// GY-5646: a case failing the same way twice blames first the last landing that touched a file its test imports, and reverts
// only that landing without a bisect; when that suspect's revert still fails, the existing bisection decides as it does without the guess.

type Batch = Parameters<typeof stepGateWorld>[1];
const onMain = (main: string, path: string) => git(main, 'show', `main:${path}`).trim();

test('e2e:batch-gate-touch-blame — the last landing that touched a file the failing case\'s test imports is reverted first with no bisect; the innocent landing stays', { timeout: 200_000 }, async () => {
  // AC-1: GY-2 is innocent; GY-3 changed src/a.ts, which tests/a.test.ts imports.
  const w = await stepGateWorld('touch-blame', async land => {
    await land.merge('gy-1', 'docs/notes.md', 'notes\n', 'GY-1: notes', 'Merge GY-1: notes');
    await land.merge('gy-2', 'docs/innocent.md', 'innocent\n', 'GY-2: innocent', 'Merge GY-2: innocent');
    await land.merge('gy-3', 'src/a.ts', 'export const a = 3;\n', 'GY-3: a', 'Merge GY-3: a');
  });
  const { tip, verified, origin } = w.yard;
  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', JSON.stringify(outcome));
  if (outcome.outcome !== 'reverted') return;
  assert.equal(outcome.culprit, 'GY-3', 'only the landing that changed a file the failing case\'s test imports is reverted');
  assert.deepEqual(outcome.steps, ['step 2 module a works (tests/a.test.ts): culprit GY-3']);
  assert.deepEqual(w.gateRuns, [tip, tip, verified], 'the batch, the failing case\'s second run and the probe on the verified commit: no prefix runs, so nothing is bisected');
  assert.equal(w.revertTrials.length, 1, 'one revert trial, of the suspect');
  assert.equal(w.pushes.length, 1, 'one revert pushed');
  assert.equal(onMain(origin, 'docs/innocent.md'), 'innocent', 'GY-2 stays on main');
  assert.equal(onMain(origin, 'docs/notes.md'), 'notes', 'GY-1 stays on main');
  assert.equal(onMain(origin, 'src/a.ts'), 'export const a = 1;', 'GY-3 alone came out');
});

test('e2e:batch-gate-touch-blame — a suspect whose own revert still fails the case hands over to the bisection, which ends as it does without the first guess', { timeout: 200_000 }, async () => {
  // AC-2: GY-2 broke the test itself; GY-3, the last landing touching a file the test imports, is innocent, so its revert still fails the case.
  const batch: Batch = async land => {
    await land.merge('gy-1', 'docs/notes.md', 'notes\n', 'GY-1: notes', 'Merge GY-1: notes');
    await land.merge('gy-2', 'tests/a.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from '../src/a.ts';\ntest('a', () => assert.equal(a, 2));\n", 'GY-2: test', 'Merge GY-2: test');
    await land.merge('gy-3', 'src/a.ts', '// harmless\nexport const a = 1;\n', 'GY-3: comment', 'Merge GY-3: comment');
  };
  const guessed = await stepGateWorld('touch-blame-fallback', batch);
  const outcome = await runGate(guessed.ports, guessed.record);
  assert.equal(outcome.outcome, 'reverted', JSON.stringify(outcome));
  if (outcome.outcome !== 'reverted') return;
  assert.equal(outcome.culprit, 'GY-2', 'the bisection names the landing that broke the test');
  assert.equal(guessed.revertTrials.length, 2, 'the suspect\'s revert was tried, then the culprit\'s');
  assert.ok(guessed.gateRuns.includes(guessed.merges[0]!), 'a prefix of the batch ran: the bisection');
  assert.ok(guessed.logs.some(line => /e2e:page still fails with GY-3 reverted; no run showed it the culprit, so the batch is bisected/.test(line)), 'the gate says the suspect was dropped');
  assert.equal(onMain(guessed.yard.origin, 'src/a.ts'), '// harmless\nexport const a = 1;', 'GY-3 stays on main');
  assert.match(onMain(guessed.yard.origin, 'tests/a.test.ts'), /assert\.equal\(a, 1\)/, 'GY-2 alone came out');
  // Today's behaviour: the same batch with no map from the failing step to its test's files bisects from the start and ends the same way.
  const plain = await stepGateWorld('touch-blame-plain', batch);
  const bisected = await runGate({ ...plain.ports, testScope: undefined }, plain.record);
  assert.equal(bisected.outcome, 'reverted', JSON.stringify(bisected));
  if (bisected.outcome !== 'reverted') return;
  assert.equal(bisected.culprit, outcome.culprit);
  assert.equal(bisected.check, outcome.check);
  assert.equal(plain.revertTrials.length, 1, 'without the guess, one revert trial');
  assert.equal(git(plain.yard.origin, 'rev-parse', 'main^{tree}'), git(guessed.yard.origin, 'rev-parse', 'main^{tree}'), 'both end with the same main');
});

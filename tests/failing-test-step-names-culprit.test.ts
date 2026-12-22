import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate } from '../src/batch-gate.js';
import { stepGateWorld } from './helpers/step-gate-world.js';

// GY-5608: an e2e step that runs tests/X.test.ts and fails names, without a bisect, the landing that last changed that
// test file or a file it imports; a failing step that runs no test file bisects the batch as before.

test('unit:failing-test-step-names-culprit — a failing step running a test file names the last landing changing it or its imports; a step with no mapped file bisects', { timeout: 180_000 }, async () => {
  const mapped = await stepGateWorld('step-culprit-mapped', async land => {
    await land.merge('gy-1', 'docs/notes.md', 'notes\n', 'GY-1: notes', 'Merge GY-1: notes');
    await land.merge('gy-2', 'src/a.ts', '// a\nexport const a = 1;\n', 'GY-2: comment', 'Merge GY-2: comment');
    await land.merge('gy-3', 'src/a.ts', '// a\nexport const a = 3;\n', 'GY-3: a', 'Merge GY-3: a');
    await land.merge('gy-4', 'src/other.ts', 'export const other = 1;\n', 'GY-4: other', 'Merge GY-4: other');
  });
  const outcome = await runGate(mapped.ports, mapped.record);
  assert.equal(outcome.outcome, 'reverted', JSON.stringify(outcome));
  assert.equal(outcome.outcome === 'reverted' && outcome.culprit, 'GY-3', 'the last landing changing a file the test imports');
  assert.deepEqual(outcome.outcome === 'reverted' && outcome.steps, ['step 2 module a works (tests/a.test.ts): culprit GY-3']);
  assert.deepEqual(mapped.gateRuns.filter(commit => mapped.merges.slice(0, -1).includes(commit)), [], 'no prefix of the batch runs: the step named the culprit');

  const unmapped = await stepGateWorld('step-culprit-unmapped', async land => {
    await land.merge('gy-1', 'docs/notes.md', 'notes\n', 'GY-1: notes', 'Merge GY-1: notes');
    await land.merge('gy-2', 'docs/page.md', 'gone\n', 'GY-2: page', 'Merge GY-2: page');
    await land.merge('gy-3', 'src/other.ts', 'export const other = 1;\n', 'GY-3: other', 'Merge GY-3: other');
  });
  const bisected = await runGate(unmapped.ports, unmapped.record);
  assert.equal(bisected.outcome, 'reverted', JSON.stringify(bisected));
  assert.equal(bisected.outcome === 'reverted' && bisected.culprit, 'GY-2');
  assert.deepEqual(bisected.outcome === 'reverted' && bisected.steps, ['step 5 the page reads ok']);
  assert.ok(unmapped.gateRuns.some(commit => unmapped.merges.slice(0, -1).includes(commit)), 'a step with no mapped file bisects the batch');
});

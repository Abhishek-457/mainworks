import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5313: GY-5071 made a reverted verdict name the base breaks filed for its batch (knownRed), and
// updated tests/main-batch-gate.test.ts and tests/base-break-never-blocks.test.ts, but not the
// outcome tests/gate-settles-fast.test.ts expects. Run that real test through the suite's own
// runner to pin the fix.
test('unit:gate-settles-fast-pinned — tests/gate-settles-fast.test.ts expects the reverted verdict to name the known-red checks filed for its batch', async () => {
  const result = await runTests({
    args: ['--test-name-pattern=integration:gate-probes-in-one-run', 'tests/gate-settles-fast.test.ts'],
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, output);
  assert.match(output, /integration:gate-probes-in-one-run/);
  assert.match(output, /\bpass 1\b/, output);
  assert.match(output, /\bfail 0\b/, output);
});

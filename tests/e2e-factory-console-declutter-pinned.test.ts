import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5534: the scheduled full run of 00b23de4 failed e2e:factory-console-declutter at AC-3: the Lead
// conversation feed was 441 px tall at 1440x900, under its 450 px bound. GY-5425's goal-velocity line
// took a 21 px row of its own under the status line, above the feed. The two lines now share one row
// where the width allows and wrap on a phone, so the feed keeps its height.
test('unit:e2e-factory-console-declutter-pinned — the Lead feed keeps 450 px at 1440x900 beside the goal-velocity line', { timeout: 300_000 }, async () => {
  const result = await runTests({
    browser: true,
    args: ['browser-tests/factory-console-declutter.spec.ts', '--reporter=line', '--retries=0'],
    environment: process.env,
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b7 passed\b/, output);
});

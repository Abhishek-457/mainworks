import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5549: the post-verify sweep of 65a4cc1f failed factory-console-declutter AC-3: the Lead feed was
// 440.84 px at 1440x900, under its 450 px bound. GY-5425's goal-velocity line took a 21 px row of its own
// above the feed. The status and velocity lines now share one row (GY-5534, web/pages/master.css), so the
// feed keeps its height. This runs AC-3 itself and fails when the two lines stack again.
test('unit:test-browser-tests-factory-console-declutter-spec-ts-pinned — the Lead feed keeps 450 px at 1440x900 with the velocity line beside the status line', { timeout: 300_000 }, async () => {
  const result = await runTests({
    browser: true,
    args: ['browser-tests/factory-console-declutter.spec.ts', '-g', 'AC-3: Lead displays an unclipped conversation', '--reporter=line', '--retries=0'],
    environment: process.env,
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b1 passed\b/, output);
});

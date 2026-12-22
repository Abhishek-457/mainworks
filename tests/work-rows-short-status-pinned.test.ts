import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5020: browser-tests/work-rows-short-status.spec.ts flaked 3 times in 24 hours after GY-4955:
// the Work heading does not render until /api/work-snapshot and /api/board answer, so under host load
// the 15 s heading wait timed out before the Work list loaded. Waiting for the Work list's loaded
// state keeps every assertion and timeout unchanged; a 15.5 s late snapshot pins it.
test('unit:work-rows-short-status-pinned — the Work short-status spec passes every assertion when the Work list loads after 15 s', { timeout: 180_000 }, async () => {
  const late = 15_500;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/work-rows-short-status.spec.ts', '--reporter=line', '--retries=0'],
    environment: { ...process.env, BROWSER_BURST_LATE_LOAD_MS: String(late) },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, new RegExp(`work-rows-short-status: late load ${late} ms`), output);
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b1 passed\b/, output);
});

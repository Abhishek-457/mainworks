import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5569: the batch gate on b46dfc3bb3e3 failed e2e:ui-goals at 390 px: opening "Faster trials", the
// Milestone region was not found within expect's 5000 ms. The region renders once the goal's done items
// are read (work-snapshot?view=closed&goal=), which the spec answers after 1.5 s and a loaded host later
// still, so that one 5 s window covered the read as well as the render. The spec now waits for that read
// to be answered before it checks, so the window covers only the render. No assertion or timeout changed.
// Holding every opened goal's read 5.5 s (BROWSER_BURST_LATE_LOAD_MS) pins it at both widths.
test('unit:e2e-ui-goals-pinned — crowded goals show their facts when each goal\'s done items answer after 5 s', { timeout: 420_000 }, async () => {
  const late = 5500;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/ui-goals.spec.ts', '--grep', 'crowded goals with failed and stale states', '--reporter=line', '--retries=0'],
    environment: { ...process.env, BROWSER_BURST_LATE_LOAD_MS: String(late) },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  const held = output.split(`ui-goals: late goal read ${late} ms`).length - 1;
  assert.ok(held >= 12, `each width holds the read of every goal it opens (six each):\n${output}`);
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b2 passed\b/, output);
});

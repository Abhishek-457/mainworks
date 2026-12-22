import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5251: the trial path reran e2e:shipped-tests-agree, the first flaky check of its day, at open()'s
// first wait: the Work heading not visible after 5000 ms. That one window had to cover sign-in's status
// read, the first snapshot of 1,200 items and its board, and the render, on a loaded test machine.
// open() now waits for firstDashboardLoad(page), so the 5 s window covers only the render (the GY-4922
// fix); no timeout is lengthened. Holding sign-in's first open snapshot 5.5 s (BROWSER_BURST_LATE_LOAD_MS)
// pins it at both widths, with no retry to hide a first-try failure.
test('unit:e2e-shipped-tests-agree-pinned — Shipped, Tests and Test cases open when sign-in\'s first snapshot answers after 5 s', { timeout: 240_000 }, async () => {
  const late = 5500;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/shipped-tests-agree.spec.ts', '--reporter=line', '--retries=0'],
    environment: { ...process.env, BROWSER_BURST_LATE_LOAD_MS: String(late) },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  for (const width of [390, 1280]) {
    const marker = `shipped-tests-agree: late load ${late} ms (${width}px)`;
    assert.equal(output.split(marker).length - 1, 1, `sign-in's first snapshot is held once at ${width}px:\n${output}`);
  }
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b2 passed\b/, output);
});

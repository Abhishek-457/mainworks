import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5134: the scheduled full run on d08873ff2af8 failed e2e:lead-conversation-above-fold at its
// first locator after sign-in: locator('#lead-message') "element(s) not found" after 5000 ms.
// That one 5 s window had to cover sign-in's status read, the first open snapshot and board
// (over 4,030 items on a loaded host), and the render. Waiting for firstDashboardLoad (the
// GY-4922 fix) leaves the 5 s window for the render alone. Holding sign-in's first snapshot
// 5.5 s (BROWSER_BURST_LATE_LOAD_MS) pins it.
test('unit:e2e-lead-conversation-above-fold-pinned — the Lead viewport spec opens when sign-in snapshot answers after 5 s', { timeout: 180_000 }, async () => {
  const late = 5500;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/lead-conversation-above-fold.spec.ts', '--grep', 'e2e:lead-conversation-above-fold$', '--reporter=line'],
    environment: { ...process.env, BROWSER_BURST_LATE_LOAD_MS: String(late), LEAD_VIEWPORT_DONE_COUNT: '10' },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  for (const width of [1280, 390]) {
    assert.match(output, new RegExp(`lead-conversation-above-fold: late load ${late} ms \\(${width}px\\)`), output);
  }
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b1 passed\b/, output);
});

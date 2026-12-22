import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5093: the post-verify sweep of e430ebf3b208 failed e2e:ui-delivery in its 566-case library
// tests (both roles): locator('.scenario-list > details') resolved to 0 elements for the whole
// 5000 ms, while build-host sat at load 55-90 on 24 cores. The spec's first row check came straight
// after sign-in, so that one 5 s window had to cover sign-in's status read, the first snapshot and
// board, the library's read of 566 case files and the render. The spec now waits for the page's own
// scenarios/library read to be answered (the GY-4922 fix), so the window covers only the render.
// No assertion or timeout changed. A read held 5.5 s (BROWSER_BURST_LATE_LOAD_MS) pins it.
test('unit:e2e-ui-delivery-pinned — the 566-case library spec shows its five rows when the library read answers after 5 s', { timeout: 240_000 }, async () => {
  const late = 5500;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/ui-delivery.spec.ts', '--grep', 'large case library stays short', '--reporter=line'],
    environment: { ...process.env, BROWSER_BURST_LATE_LOAD_MS: String(late) },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  const marker = `ui-delivery: late load ${late} ms`;
  assert.equal(output.split(marker).length - 1, 2, `each role's library read is held once:\n${output}`);
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b2 passed\b/, output);
});

// GY-5201: the batch gate on c6d8291061db failed e2e:ui-delivery in the GY-5174 serving test
// (Observed serving at line 49) and retained controls as admin (Delivery heading at line 243):
// both hit expect's 5000 ms timeout immediately after signInWithLink because that window had to
// cover sign-in's status read, firstLoad's /api/work-snapshot and /api/board, and the render.
// Waiting for firstDashboardLoad(page) around sign-in makes the 5 s window cover only the render.
// Holding sign-in's first open snapshot 5.5 s (BROWSER_BURST_LATE_LOAD_MS) pins both cases.
test('unit:e2e-ui-delivery-pinned — Delivery specs render after sign-in when the first snapshot answers after 5 s', { timeout: 240_000 }, async () => {
  const late = 5500;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/ui-delivery.spec.ts', '--grep', 'without healthUrl|retained controls and API authorization as admin', '--reporter=line', '--retries=0'],
    environment: { ...process.env, BROWSER_BURST_LATE_LOAD_MS: String(late) },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  const marker = `ui-delivery: late first load ${late} ms`;
  assert.equal(output.split(marker).length - 1, 2, `each spec's first open snapshot is held once:\n${output}`);
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b2 passed\b/, output);
});

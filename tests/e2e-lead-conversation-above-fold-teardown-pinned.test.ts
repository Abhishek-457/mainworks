import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5290: three diagnostics runs in 24 h hung in the first test's teardown. page.unrouteAll({ behavior: 'wait' })
// waits for every route handler in flight with no timeout, so one stalled read held it until the 900 s test
// timeout closed the browser, and the run reported that timeout, not the step. LEAD_VIEWPORT_TEARDOWN_STALL_MS holds
// one status read 60 s in flight at each width's teardown; a teardown that waited for the reads adds both to the spec.
test('unit:e2e-lead-conversation-above-fold-teardown-pinned — teardown does not wait on a status read still in flight', { timeout: 240_000 }, async () => {
  const stall = 60_000;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/lead-conversation-above-fold.spec.ts', '--grep', 'e2e:lead-conversation-above-fold$', '--reporter=json'],
    environment: { ...process.env, LEAD_VIEWPORT_DONE_COUNT: '10', LEAD_VIEWPORT_TEARDOWN_STALL_MS: String(stall) },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, output);
  const report = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
  const { duration, stdout } = report.suites[0].specs[0].tests[0].results[0];
  const logged = stdout.map((entry: { text?: string; buffer?: string }) => entry.text ?? Buffer.from(entry.buffer!, 'base64').toString()).join('\n');
  for (const width of [1280, 390]) assert.match(logged, new RegExp(`lead-conversation-above-fold: stalled status read ${stall} ms \\(${width}px\\)`), output);
  assert.ok(duration < 2 * stall, `teardown waited for a held read: the spec took ${duration} ms with one status read held ${stall} ms at each width's teardown`);
});

// A read held 3 s wakes while the file's next test runs in the same worker, after the context closed: its route.fetch()
// then fails, and the teardown that stopped waiting must take that failure itself (behavior 'ignoreErrors'). With the
// plain unrouteAll() it is unhandled, and the next test fails: "route.fetch: Target page, context or browser has been
// closed" while running route callback.
test('unit:e2e-lead-conversation-above-fold-teardown-pinned — a status read stalled at teardown fails neither this test nor the next', { timeout: 180_000 }, async () => {
  const result = await runTests({
    browser: true,
    args: ['browser-tests/lead-conversation-above-fold.spec.ts', '--workers=1', '--reporter=line'],
    environment: { ...process.env, LEAD_VIEWPORT_DONE_COUNT: '10', LEAD_VIEWPORT_TEARDOWN_STALL_MS: '3000' },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b2 passed\b/, output);
});

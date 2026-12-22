import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5593: the batch gate on 7fb54dc55bc2 failed e2e:ui-goals twice on a loaded host. A test opened a goal and checked its
// Milestone regions within expect's 5000 ms while the real plane's reads were still on their way: the goal's done items, then
// its anchor item, whose why is the Target and decides the Outcome check. GY-5430 also reloaded right after its sign-in link,
// before the link's code was exchanged (the code leaves the address bar at once), so the page reopened on the sign-in form.
// Every goal the spec opens now goes through openGoal, which waits for both reads to be answered, and GY-5430 waits for the
// dashboard before it reloads. No assertion or timeout changed. The spec's seam holds each page load, sign-in exchange, goal
// read and item read 5.5 s (BROWSER_BURST_LATE_LOAD_MS), so every race happens on every run.
test('unit:e2e-ui-goals-pinned — an opened goal\'s facts and review, and a reload after a sign-in link, hold when the plane answers after 5 s', { timeout: 600_000 }, async () => {
  const late = 5500;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/ui-goals.spec.ts', '--grep', 'AC-1/2/3|GY-5220|GY-5243|GY-5430|GY-5455', '--reporter=line', '--retries=0'],
    environment: { ...process.env, BROWSER_BURST_LATE_LOAD_MS: String(late) },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  const held = (kind: string) => output.split(`ui-goals: late ${kind} ${late} ms`).length - 1;
  assert.ok(held('page load') >= 10, `each test's page loads and reloads are held:\n${output}`);
  assert.ok(held('sign-in exchange') >= 4, `each test's sign-in link has its exchange held:\n${output}`);
  assert.ok(held('goal read') >= 12, `the goals each test opens have their reads held:\n${output}`);
  assert.ok(held('item read') >= 10, `each opened goal's anchor read is held:\n${output}`);
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b5 passed\b/, output);
});

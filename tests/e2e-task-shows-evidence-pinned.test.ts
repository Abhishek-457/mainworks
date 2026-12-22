import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5000: the scheduled full run on 1aaa54b failed e2e:task-shows-evidence at open()'s first wait,
// locator('article.item-page') "element(s) not found" after 5000 ms. That one locator window had to
// cover sign-in's status read, the first snapshot and board, and the render, on a loaded trial host
// (9 tests in 32.5 s with 8 workers; 11 s on an idle one). open() now waits for the first load to be
// answered, so the 5 s window covers only the render (the GY-4922 fix). A snapshot held 5.5 s pins it.
test('unit:e2e-task-shows-evidence-pinned — the Task page spec opens its task when the first snapshot answers after 5 s', { timeout: 180_000 }, async () => {
  const late = 5500;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/task-shows-evidence.spec.ts', '--grep', 'a released task waiting for a Builder', '--reporter=line'],
    environment: { ...process.env, BROWSER_BURST_LATE_LOAD_MS: String(late) },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, new RegExp(`task-shows-evidence: late load ${late} ms`), output);
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b1 passed\b/, output);
});

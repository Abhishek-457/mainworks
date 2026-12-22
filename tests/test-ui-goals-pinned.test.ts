import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5807: the browser assertions pass, but the two delayed-read workloads used to share
// one file and exceed the trial runner's 300 s per-file bound. Exercise that real runner:
// without the split it times out; after the split both workloads run in their own files.
test('unit:test-ui-goals-pinned — the delayed-read file finishes inside the trial runner bound', { timeout: 420_000 }, async () => {
  const result = await runTests({ args: ['tests/e2e-ui-goals-pinned.test.ts'], stdio: 'pipe' });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /unit:e2e-ui-goals-pinned/, output);
});

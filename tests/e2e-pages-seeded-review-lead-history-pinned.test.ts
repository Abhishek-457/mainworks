import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5713: the post-verify sweep of 57f083cb4ec1 failed GY-5348 among others; on a loaded host it fails at 'Lead still reads its
// history'. Lead reads its done items only once its snapshot has rendered, and on a starved browser that render outlasts the
// 500 ms of quiet network the spec waited on, so the spec moved on before the read it judges was made. It now waits for Lead's
// own history read. The injected condition, through a seam in the spec: the browser runs the Lead page at a sixtieth of its speed.
test('unit:e2e-pages-seeded-review-pinned — Lead\'s history read is recorded when a starved browser makes it after the network went quiet', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/seeded/GY-5348.spec.ts', '--grep', 'GY-5348', '--reporter=line'],
    environment: { ...process.env, PAGES_SEEDED_REVIEW_CPU_STARVED: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /the Lead page ran at a sixtieth of its speed/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

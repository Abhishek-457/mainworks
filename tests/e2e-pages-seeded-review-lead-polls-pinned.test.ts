import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5623: the batch gate's e2e:pages-seeded-review failed on 5b312d19466f and passed on its re-run. With eight browsers on the
// host, GY-5421 and GY-5422 failed the same way: the spec added a Lead decision or filing and waited 20 s for the Lead page to show
// it, but only the page's next real 15 s poll (5 s for the status poll) reads it, and that poll came after the wait or the 30 s test
// budget the page's slow load had spent. The specs now fire that poll on the page clock. The injected condition, through a seam in
// the spec: the page's clock stops, so none of its polls fires on its own. Neither the host nor any wait bound changes.
test('unit:e2e-pages-seeded-review-pinned — the Lead page shows a live decision and filing when none of its polls fires on its own', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/seeded/GY-5421.spec.ts', 'browser-tests/seeded/GY-5422.spec.ts', '--reporter=line'],
    environment: { ...process.env, PAGES_SEEDED_REVIEW_POLLS_HELD: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /the page's own polls never fired while the spec waited/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b2 passed\b/, output);
});

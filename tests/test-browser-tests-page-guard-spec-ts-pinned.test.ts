import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// GY-5710: the post-verify sweep's browser-tests/ run timed browser-tests/page-guard.spec.ts out at 120 s on
// build-host at load 110.9 on 24 cores (no verdict, only "Test timeout of 120000ms exceeded"), and the walk alone
// ran 61.5-72.8 s against its 60 s bound at load 91-98. The guard's route handler read every JSON answer with
// response.json() and re-serialized it to fulfill the request: 67 MB per walk, 52 MB of it the closed ledger's
// 500-item pages (about 730 KB each) that Lead and Releases read again on each simulated merge, on the one
// Node thread that also serves the control plane and drives the browser. More than half the walk was the
// disclosure loop on #lead and #delivery, where each click waited 0.6-1.6 s for that thread. A paged answer is
// never an unbounded fetch and only a poll is rewritten after a merge, so a paged answer that is not a poll
// now passes through untouched: the same walk, checks and limits ran 28.0 s at load 70-87 (45.6 s before).
// The reading runs inside Playwright's own realm, where no preload seam can charge for it, so the pin reads
// the handler: the pass-through stands before any body is read, and each check that needs a body keeps it.
// The cold seed shared the walk's 120 s too (40-70 s on a loaded host), so with the walk holding its own 60 s
// the test still ended as a bare timeout at load 115-142: the seed is now built in a beforeAll hook with its
// own bound, and the walk's test timeout and 60 s bound are as they were.
test('unit:test-browser-tests-page-guard-spec-ts-pinned — the guard passes a paged answer that is not a poll through untouched, and still reads every answer its checks need', () => {
  const spec = readFileSync('browser-tests/page-guard.spec.ts', 'utf8');
  const handler = spec.slice(spec.indexOf("await page.route('**/api/**'"), spec.indexOf('// Sign in as the owner'));
  assert.ok(handler.length > 0, 'the route handler is found');

  const through = handler.indexOf('if (hasPaging && !isPollingSnapshot) {\n          await route.fulfill({ response }).catch(() => {});\n          return;\n        }');
  assert.ok(through > 0, 'a paged answer that is not a poll is passed through untouched');
  const read = handler.indexOf('const body = await response.json()');
  assert.ok(read > through, 'it is passed on before any body is read');
  const rewritten = [...handler.matchAll(/route\.fulfill\(\{ response, json: body \}\)/g)];
  assert.ok(rewritten.length > 0 && rewritten.every(match => match.index! > read), 'only an answer that was read is re-serialized');

  assert.match(handler, /if \(!hasPaging\) \{\s+const big = largestUnpagedCollection\(body\);/, 'every unpaged answer is still checked for an unbounded collection');
  assert.match(handler, /if \(isPollingSnapshot && simulatedMergeOffset > 0 && body && typeof body === 'object' && body\.counts && typeof body\.counts\.delivered === 'number'\) \{\s+body\.counts\.delivered \+= simulatedMergeOffset;/, 'a poll is still rewritten after a simulated merge');
  assert.match(handler, /if \(status >= 500\) \{/, 'every answer\'s status is still checked');
});

test('unit:test-browser-tests-page-guard-spec-ts-pinned — the cold seed is built outside the walk\'s budget, and the walk keeps its test timeout and its 60 s', () => {
  const spec = readFileSync('browser-tests/page-guard.spec.ts', 'utf8');
  const hook = spec.slice(spec.indexOf('test.beforeAll('), spec.indexOf("test('e2e:page-guard"));
  assert.match(hook, /await serveSeed\(/, 'the seed is started in the beforeAll hook');
  assert.match(hook, /test\.beforeAll\(async \(\) => \{\s+test\.setTimeout\(SEED_TIMEOUT_MS\);/, 'the hook sets its own bound with test.setTimeout, the one way Playwright reads a hook\'s timeout');
  assert.doesNotMatch(hook, /\}, SEED_TIMEOUT_MS\)/, 'no timeout is passed as a second argument, which Playwright drops');
  const walk = spec.slice(spec.indexOf("test('e2e:page-guard"));
  assert.doesNotMatch(walk, /await serveSeed\(|ensureDashboardBuilt\(/, 'the walk builds no seed and no dashboard');
  assert.match(walk, /test\.setTimeout\(120_000\);/, 'the walk keeps its test timeout');
  assert.match(walk, /toBeLessThan\(60_000\)/, 'the walk keeps its 60 s bound');
});

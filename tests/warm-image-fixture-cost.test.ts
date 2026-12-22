import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

// Smoke also runs the complete warm-image-serves-the-head workload once; elapsed time belongs in trial timings.
test('unit:warm-image-fixture-cost — warm-image fixture avoids copying the full src tree, loads the real built CLI bundle, and uses a deterministic shard barrier instead of the fixed 300 ms sleep', async () => {
  const source = await readFile(new URL('./warm-image-serves-the-head.test.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /cp\(join\(source,\s*'src'\)/, 'fixture should not copy and re-bundle the whole src/ tree');
  assert.doesNotMatch(source, /setTimeout\(resolve,\s*300\)/, 'verifyHeadScript should not pay a fixed 300 ms sleep');
  assert.match(source, /builtEntry\(source,\s*'cli'\)/, 'reuses the real built Mainworks CLI bundle for the warm-start CPU and compile-cache checks');
  assert.match(source, /dist\/\.shard-/, 'uses a deterministic two-shard overlap barrier to catch concurrent dist/ rewrites');
  assert.match(source, /warmCommitOnHosts/, 'keeps warm-image build and push workload');
  assert.match(source, /HEAD_SEEN=/, 'keeps head rebuild and concurrent shard assertions');
  assert.match(source, /this machine keeps the two newest warm images/, 'keeps warm-image retention assertions');
  assert.match(source, /SIGINT.*SIGTERM/, 'keeps in-process CLI signal assertions');
  const launchEntry = JSON.parse(await readFile(new URL('./helpers/compiled-launch-tests.d/warm-image-serves-the-head.json', import.meta.url), 'utf8'));
  assert.equal(launchEntry, 'tests/warm-image-serves-the-head.test.ts', 'declared on the compiled launch path');
});

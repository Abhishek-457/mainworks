import assert from 'node:assert/strict';
import test from 'node:test';
import * as images from '../src/merge-writer/remote-shard-images.js';
import * as shards from '../src/merge-writer/remote-shards.js';

// GY-5382: warm-image building, tagging, pruning and host distribution live in their own module; remote-shards.ts
// runs shards with them and keeps re-exporting them, so every existing importer reaches the same functions.
test('unit:remote-shard-images-module — warm images are built, tagged, pruned and sent from remote-shard-images.ts', () => {
  for (const name of ['ensureWarmImage', 'warmImageTag', 'warmLockHash', 'warmImagesInUse', 'warmInUseDirectory', 'catalogImage', 'sendWarmCommitToHosts'] as const)
    assert.equal(typeof images[name], 'function', `${name} is exported from remote-shard-images.ts`);
  assert.equal(shards.ensureWarmImage, images.ensureWarmImage, 'remote-shards.ts re-exports the one warm-image build');
  assert.equal(shards.warmImageTag('sha256:' + 'a'.repeat(64), 'b'.repeat(64), 'c'.repeat(40)), `mainworks-warm:${'a'.repeat(12)}-${'b'.repeat(12)}-${'c'.repeat(12)}`);
});

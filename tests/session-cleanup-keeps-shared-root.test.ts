import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { readdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { allocateSessionCheckout, removeSessionCheckout } from '../src/install/worktree-root.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('session cleanup removes an empty root and concurrent launches recreate it (GY-4631)', async () => {
  const { root } = await gitRepo({ label: 'cleanup-shared-root' });
  const base = await temporaryDirectory('cleanup-shared-root-sessions');
  const allocate = () => allocateSessionCheckout(base, 'review', 'GY-1', 'a'.repeat(40), randomUUID());
  const first = await allocate();
  await writeFile(join(first.directory, 'evidence'), 'failed registration');
  await removeSessionCheckout(root, base, first.directory);
  await assert.rejects(readdir(base), { code: 'ENOENT' }, 'cleanup removes the empty shared parent');
  const [second, third] = await Promise.all([allocate(), allocate()]);
  assert.notEqual(second.directory, third.directory);
  await removeSessionCheckout(root, base, second.directory);
  assert.deepEqual(await readdir(base), [third.directory.split('/').at(-1)]);
  await removeSessionCheckout(root, base, third.directory);
  await assert.rejects(readdir(base), { code: 'ENOENT' });
  for (let attempt = 0; attempt < 100; attempt++) {
    const previous = await allocate();
    const [, next] = await Promise.all([removeSessionCheckout(root, base, previous.directory), allocate()]);
    await writeFile(join(next.directory, 'evidence'), 'live session');
    assert.deepEqual(await readdir(base), [next.directory.split('/').at(-1)]);
    await removeSessionCheckout(root, base, next.directory);
  }
});

// Force the real empty-root removal precisely between the allocator's two mkdir calls.
test('session allocation retries a removed parent, but still refuses duplicate sessions (GY-4631)', async t => {
  const base = await temporaryDirectory('cleanup-parent-race');
  const mkdir = fs.mkdir;
  let removed = false;
  t.mock.method(fs, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
    const result = await mkdir(...args);
    if (args[0] === base && !removed) {
      removed = true;
      await fs.rmdir(base);
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    const id = randomUUID();
    const checkout = await allocateSessionCheckout(base, 'review', 'GY-1', 'a'.repeat(40), id);
    assert.equal(removed, true);
    await writeFile(join(checkout.directory, 'evidence'), 'live session after parent removal');
    assert.deepEqual(await readdir(base), [checkout.directory.split('/').at(-1)]);
    await assert.rejects(allocateSessionCheckout(base, 'review', 'GY-1', 'a'.repeat(40), id), { code: 'EEXIST' });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

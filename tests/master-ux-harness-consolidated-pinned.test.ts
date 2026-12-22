import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, cp, stat, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { runTests } from './helpers/run-tests.js';

test('unit:master-ux-harness-consolidated-pinned — the harness check builds its dashboard before fetching it, without a sibling test', async () => {
  // Inject the losing order through runTests' cwd seam: no sibling has published dist/index.html.
  // Supply only source inputs; the real check must build and serve the real dashboard itself.
  const cwd = await temporaryDirectory('harness-cold-dashboard');
  for (const name of ['tests', 'src', 'bin', 'docs', 'node_modules', 'vite.config.ts', 'package.json']) {
    await symlink(resolve(name), join(cwd, name));
  }
  // Vite resolves the HTML entry's real path relative to its root, so web must be a copy.
  await cp(resolve('web'), join(cwd, 'web'), { recursive: true });
  const index = join(cwd, 'dist/index.html');
  await assert.rejects(access(index), { code: 'ENOENT' });
  const run = () => runTests({
    cwd,
    args: ['tests/master-ux-harness-consolidated.test.ts'],
    environment: process.env,
    stdio: 'pipe',
  });
  const cold = await run();
  assert.equal(cold.code, 0, `cold harness check failed:\n${cold.stdout}\n${cold.stderr}`);
  const built = await stat(index);
  assert.ok(built.size > 0);
  const warm = await run();
  assert.equal(warm.code, 0, `warm harness check failed:\n${warm.stdout}\n${warm.stderr}`);
  assert.equal((await stat(index)).mtimeMs, built.mtimeMs, 'the warm path reuses the published dashboard');
});

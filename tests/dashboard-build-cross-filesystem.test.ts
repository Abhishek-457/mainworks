import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4727: on build machines `.mainworks/` (where the dashboard build used to be staged) and `dist/` sit on
// different filesystems, so renaming the staged index.html into dist/ failed EXDEV before any test file ran.
const fakeBuild = async (outDir: string) => {
  mkdirSync(join(outDir, 'assets'), { recursive: true });
  writeFileSync(join(outDir, 'assets', 'app.js'), 'app');
  writeFileSync(join(outDir, 'index.html'), '<html>dashboard</html>');
};

test('ensureDashboardBuilt writes dist/index.html when .mainworks and dist are on different filesystems', async () => {
  const disk = await temporaryDirectory('dashboard-cross-fs', process.cwd()); // the checkout's own disk
  const memory = await temporaryDirectory('dashboard-cross-fs', existsSync('/dev/shm') ? '/dev/shm' : tmpdir());
  symlinkSync(memory, join(disk, '.mainworks'));
  mkdirSync(join(disk, 'dist'));
  writeFileSync(join(disk, 'dist', 'cli.mjs'), 'cli');
  assert.notEqual(statSync(join(disk, '.mainworks')).dev, statSync(join(disk, 'dist')).dev, 'the fixture needs two filesystems');

  const built = await ensureDashboardBuilt(disk, fakeBuild);

  assert.equal(built, true);
  assert.equal(readFileSync(join(disk, 'dist', 'index.html'), 'utf8'), '<html>dashboard</html>');
  assert.equal(readFileSync(join(disk, 'dist', 'assets', 'app.js'), 'utf8'), 'app');
  assert.equal(readFileSync(join(disk, 'dist', 'cli.mjs'), 'utf8'), 'cli');
  assert.deepEqual(readdirSync(join(disk, 'dist')).sort(), ['assets', 'cli.mjs', 'index.html'], 'no staging directory is left in dist/');
  assert.equal(existsSync(join(disk, '.mainworks', 'dist-dashboard.lock')), false, 'the lock is released');
  assert.equal(await ensureDashboardBuilt(disk, async () => { throw new Error('rebuilt'); }), false);
});

test('ensureDashboardBuilt leaves dist/ as it was and releases its lock when the build fails', async () => {
  const checkout = await temporaryDirectory('dashboard-failed-build');
  mkdirSync(join(checkout, 'dist'));
  writeFileSync(join(checkout, 'dist', 'cli.mjs'), 'cli');

  await assert.rejects(ensureDashboardBuilt(checkout, async outDir => { mkdirSync(join(outDir, 'assets'), { recursive: true }); throw new Error('build failed'); }), /build failed/);

  assert.deepEqual(readdirSync(join(checkout, 'dist')), ['cli.mjs'], 'the failed build leaves no staging directory in dist/');
  assert.equal(existsSync(join(checkout, '.mainworks', 'dist-dashboard.lock')), false, 'the lock is released after a failure');
  assert.equal(await ensureDashboardBuilt(checkout, fakeBuild), true, 'the next build proceeds');
});

test('ensureDashboardBuilt stages under .mainworks/ and creates dist/ when dist/ does not exist yet', async () => {
  const checkout = await temporaryDirectory('dashboard-missing-dist');
  assert.equal(existsSync(join(checkout, 'dist')), false);

  let stagedDir = '';
  const built = await ensureDashboardBuilt(checkout, async outDir => {
    stagedDir = outDir;
    mkdirSync(outDir); // non-recursive: requires .mainworks/ to exist before build(staging) runs
    writeFileSync(join(outDir, 'index.html'), '<html>fresh</html>');
  });

  assert.equal(built, true);
  assert.ok(stagedDir.startsWith(join(checkout, '.mainworks', 'dist-dashboard-')), `staging stays under .mainworks/, got ${stagedDir}`);
  assert.equal(readFileSync(join(checkout, 'dist', 'index.html'), 'utf8'), '<html>fresh</html>');
  assert.deepEqual(readdirSync(join(checkout, 'dist')), ['index.html'], 'no temporary file is left in dist/');
});

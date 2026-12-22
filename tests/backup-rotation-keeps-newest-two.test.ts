import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type { ChildRun } from '../src/child-runner.js';
import { liveEffects, upgradePlan, watchPorts, type UpgradeInputs } from '../src/cli/upgrade.js';
import { verifyBackupFile } from '../src/backup.js';
import { cliReleasePath } from '../src/install/cli-release.js';
import { checkoutRelease, schemaVersion } from '../src/release.js';
import { localRecord } from './helpers/cli-checkout.js';
import { patchEnv, withEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { databaseUrl } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5161: the deploy watch's restart and `mainworks upgrade` each left a ~15 GB before-*.json in the
// install's backups directory and nothing removed one, until the host fell under its disk floor. A backup
// written in full now keeps the newest two before-*.json beside it, on either path.

const modules = resolve(createRequire(import.meta.url).resolve('tsx'), '../../..');
const deadDatabase = 'postgres://mainworks:testing-only@127.0.0.1:1/mainworks';

test('e2e:backup-rotation-keeps-newest-two — a deploy restart backup and then an upgrade backup each leave exactly the two newest before-*.json in the install\'s backups directory, the one just written among them; a backup that fails removes nothing; files not named before-*.json are untouched', { timeout: 180_000 }, async t => {
  const base = await temporaryDirectory('backup-rotation');
  const home = join(base, 'config'), install = join(home, 'owner-project'), backups = join(install, 'backups');
  await mkdir(backups, { recursive: true });
  await writeFile(join(install, 'install.json'), JSON.stringify({ version: 1, installId: 'owner-project', repository: 'owner/project', provider: 'compose', baseBranch: 'main', createdAt: 'now', updatedAt: 'now' }));
  const { root: cli, head: commit } = await gitRepo({ root: join(base, 'cli'), message: 'verified', files: { 'package.json': '{}' } });

  // Five older backups an hour apart, and three files a deploy must never touch.
  const older = [1, 2, 3, 4, 5].map(n => `before-00000000000${n}-1700000000000.json`);
  for (const [index, name] of older.entries()) {
    await writeFile(join(backups, name), 'older');
    const at = new Date(Date.now() - (5 - index) * 3_600_000);
    await utimes(join(backups, name), at, at);
  }
  const untouched = ['manual.json', 'before-notes.txt', 'README'];
  for (const name of untouched) await writeFile(join(backups, name), 'not a deploy backup');
  const listing = async () => (await readdir(backups)).sort();
  const deployBackups = async () => (await listing()).filter(name => name.startsWith('before-') && /\.json(\.gz)?$/.test(name));
  const seeded = [...older, ...untouched].sort();
  assert.deepEqual(await listing(), seeded);

  const database = await databaseUrl('backup-rotation', { migrated: true });
  patchEnv({ MAINWORKS_CONFIG_HOME: home, DATABASE_URL: database }, t);

  // The restart's redeploy loads the release's CLI through node_modules; the install itself is stood in for, as nothing here deploys.
  const build = cliReleasePath(install, commit);
  await mkdir(build, { recursive: true });
  await symlink(modules, join(build, 'node_modules'));
  const run: ChildRun = async (command, args) => {
    if (command === process.execPath && args.includes('install')) return '';
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const ports = await watchPorts({ cliRoot: cli, repoRoot: cli, repository: 'owner/project', url: 'http://127.0.0.1:1', run });
  if (typeof ports === 'string') throw new Error(ports);

  // `mainworks upgrade`'s backup step on the same install, its file named as the command names it.
  const inputs: UpgradeInputs = { cliRoot: cli, repoRoot: cli, current: checkoutRelease(cli), target: { version: `unreleased ${commit.slice(0, 12)}`, revision: commit, schema: null },
    databaseSchema: 0, install: localRecord, url: 'http://127.0.0.1:1', cliChanges: [], databaseUrl: database, backupFile: join(backups, `before-unreleased ${commit.slice(0, 12)}-${Date.now()}.json`) };
  const upgradeFile = inputs.backupFile.slice(backups.length + 1);
  const backup = upgradePlan(inputs).steps.find(step => step.id === 'backup')!;
  const upgrade = (databaseUrl: string) => liveEffects({ ...inputs, databaseUrl }, join(install, 'upgrade.json'), undefined, { statfs: async () => ({ bsize: 4096, blocks: 1e9, bavail: 9e8 }) }).run(backup);

  // A backup that fails writes nothing and removes nothing: a deploy restart, then an upgrade, against a database that is not there.
  await withEnv({ DATABASE_URL: deadDatabase }, () => assert.rejects(ports.restart(commit), /ECONNREFUSED/));
  await assert.rejects(upgrade(deadDatabase), /ECONNREFUSED/);
  assert.deepEqual(await listing(), seeded, 'the failed writes left every file in place and added none');

  // The deploy restart's backup.
  await ports.restart(commit);
  const afterRestart = await deployBackups();
  const restartFile = afterRestart.find(name => !older.includes(name))!;
  assert.deepEqual(afterRestart, [older[4], restartFile].sort(), 'the restart left the newest older backup and the one it just wrote');
  assert.match(restartFile, new RegExp(`^before-${commit.slice(0, 12)}-\\d+\\.json\\.gz$`));
  assert.equal((await verifyBackupFile(join(backups, restartFile))).schemaVersion, schemaVersion, 'the restart wrote a real backup');

  // Then `mainworks upgrade`'s backup.
  await upgrade(database);
  assert.deepEqual(await deployBackups(), [restartFile, upgradeFile].sort(), 'the upgrade left its own backup and the restart\'s');
  assert.equal((await verifyBackupFile(inputs.backupFile)).schemaVersion, schemaVersion, 'the upgrade wrote a real backup');
  assert.deepEqual(await listing(), [...untouched, restartFile, upgradeFile].sort(), 'files not named before-*.json are untouched');
  assert.deepEqual(await Promise.all(untouched.map(name => readFile(join(backups, name), 'utf8'))), untouched.map(() => 'not a deploy backup'), 'their content too');
});

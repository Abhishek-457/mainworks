import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { liveEffects, runUpgrade, upgradePlan, type UpgradeInputs } from '../src/cli/upgrade.js';
import { ledgerCounts, restoreBackupFile, verifyBackupFile, writeBackupFile } from '../src/backup.js';
import { startSeededPostgres } from '../src/e2e/realistic-seed.js';
import { checkoutRelease } from '../src/release.js';
import { Store } from '../src/store.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { databaseUrl } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5740: an upgrade's backup of a ~15 GB ledger was plain JSON and two of them could fill the disk the
// database lives on. The upgrade now writes before-*.json.gz, keeps the newest two before-* backups of
// either extension, and refuses a backup that would leave under 10% of the disk free before writing anything.

/** Every row line of a backup file: what the ledger holds, without the header's takenAt, the digest, or the schema history a restore leaves to its target. */
const rowLines = async (file: string) => {
  let history = false;
  return (await readFile(file, 'utf8')).split('\n').slice(1, -2).filter(line => {
    if (/^,?\{"name":"mainworks_schema"/.test(line)) history = true;
    else if (history && line === ']}') { history = false; return false; }
    return !history;
  });
};

test('e2e:backup-compressed-and-bounded — the upgrade writes a compressed before-*.json.gz that restores to the same ledger, keeps only the newest two before-* backups, and refuses a backup the disk cannot hold before changing anything', { timeout: 300_000 }, async t => {
  const postgres = await startSeededPostgres();
  t.after(() => postgres.stop());
  const source = await postgres.restore('backup_compressed_source');
  const empty = async (label: string) => { const url = await databaseUrl(label, { cluster: postgres.url('postgres') }); const store = new Store(url); await store.init(); await store.close(); return url; };

  const base = await temporaryDirectory('backup-compressed');
  const backups = join(base, 'install', 'backups');
  await mkdir(backups, { recursive: true });
  const { root: cli, head: commit } = await gitRepo({ root: join(base, 'cli'), files: { 'package.json': '{}' } });

  // A plain backup of the same ledger, as the release before this one wrote it, an hour old.
  const plain = join(backups, 'before-older-1700000000000.json');
  const sourceStore = new Store(source);
  await writeBackupFile(sourceStore.pool, plain);
  const hourAgo = new Date(Date.now() - 3_600_000);
  await utimes(plain, hourAgo, hourAgo);
  await writeFile(join(backups, 'manual.json'), 'not a deploy backup');

  const inputsFor = (name: string): UpgradeInputs => ({ cliRoot: cli, repoRoot: cli, current: checkoutRelease(cli), target: { version: `unreleased ${commit.slice(0, 12)}`, revision: commit, schema: null },
    databaseSchema: 0, install: null, url: 'http://127.0.0.1:1', cliChanges: [], databaseUrl: source, skipChecks: 'test', backupFile: join(backups, name) });
  // A disk with room to spare, whatever the host's own: the refusal below is the only case that depends on it.
  const roomy = async () => ({ bsize: 4096, blocks: 1e9, bavail: 9e8 });
  const backupStep = (inputs: UpgradeInputs, options: Parameters<typeof liveEffects>[3] = { statfs: roomy }) =>
    liveEffects(inputs, join(base, 'upgrade.json'), undefined, options).run(upgradePlan(inputs).steps.find(step => step.id === 'backup')!);

  // AC-1: the upgrade's backup step writes gzip, a quarter of the plain JSON or less, that verifies and restores to the same ledger.
  const first = inputsFor('before-first-1800000000000.json.gz');
  await backupStep(first);
  const bytes = await readFile(first.backupFile);
  assert.deepEqual([...bytes.subarray(0, 2)], [0x1f, 0x8b], 'the backup is gzip');
  const plainSize = (await stat(plain)).size;
  assert.ok(bytes.length * 4 <= plainSize, `the compressed backup (${bytes.length} bytes) is at most a quarter of the plain JSON (${plainSize} bytes)`);
  assert.ok((await verifyBackupFile(first.backupFile)).rows.events! > 0, 'the compressed backup verifies by digest and carries the seeded ledger');

  const fromCompressed = await empty('backup_from_gz'), fromPlain = await empty('backup_from_plain');
  for (const [url, file] of [[fromCompressed, first.backupFile], [fromPlain, plain]] as const) {
    const store = new Store(url);
    try { await restoreBackupFile(store.pool, file); } finally { await store.close(); }
  }
  const sourceCounts = await ledgerCounts(sourceStore.pool), sourceRows = await rowLines(plain);
  for (const [label, url] of [['compressed', fromCompressed], ['plain', fromPlain]] as const) {
    const store = new Store(url), again = join(base, `${label}-again.json`);
    try {
      assert.deepEqual(await ledgerCounts(store.pool), sourceCounts, `the ${label} backup restores every row`);
      await writeBackupFile(store.pool, again);
    } finally { await store.close(); }
    assert.deepEqual(await rowLines(again), sourceRows, `the ledger restored from the ${label} backup is identical to the seeded one`);
  }

  // AC-2: a second and third backup leave only the newest two before-* backups, of either extension; other files stay.
  const second = inputsFor('before-second-1800000000001.json.gz');
  await backupStep(second);
  assert.deepEqual((await readdir(backups)).sort(), ['before-first-1800000000000.json.gz', 'before-second-1800000000001.json.gz', 'manual.json'], 'the plain backup, the oldest, is gone');
  const third = inputsFor('before-third-1800000000002.json.gz');
  await backupStep(third);
  assert.deepEqual((await readdir(backups)).sort(), ['before-second-1800000000001.json.gz', 'before-third-1800000000002.json.gz', 'manual.json']);

  // AC-3: a disk whose free space after the estimated backup is under 10% stops the upgrade at the backup, before it writes anything.
  const before = (await readdir(backups)).sort(), head = git(cli, 'rev-parse', 'HEAD');
  const estimate = (await stat(third.backupFile)).size;
  const disk = async () => ({ bsize: 1, blocks: estimate * 20, bavail: estimate * 2.5 });
  const full = inputsFor('before-full-1800000000003.json.gz');
  const live = liveEffects(full, join(base, 'upgrade.json'), undefined, { statfs: disk });
  const ran: string[] = [];
  const result = await runUpgrade(upgradePlan(full), { record: live.record, run: step => { ran.push(step.id); return live.run(step); } });
  if (result.ok) throw new Error('the upgrade ran past a backup the disk cannot hold');
  assert.deepEqual(ran, ['checks', 'backup'], 'nothing runs after the refused backup');
  assert.equal(result.failed, 'backup');
  assert.match(result.error, /free/);
  assert.ok(result.error.includes(backups), `the message names the backups folder: ${result.error}`);
  const sizes = [...result.error.matchAll(/\d+(?:\.\d+)? (?:[KMG]B|bytes)/g)].map(match => match[0]);
  assert.equal(sizes.length >= 2, true, `the message names the free space and the estimate: ${result.error}`);
  assert.deepEqual((await readdir(backups)).sort(), before, 'nothing was written');
  assert.equal(git(cli, 'rev-parse', 'HEAD'), head, 'the running release is untouched');

  // The same disk with room for it backs up.
  await backupStep(full, { statfs: async () => ({ bsize: 1, blocks: estimate * 20, bavail: estimate * 4 }) });
  assert.ok((await stat(full.backupFile)).size > 0);
  await sourceStore.close();
});

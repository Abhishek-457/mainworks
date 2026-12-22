import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { databaseUrl } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('e2e:v3-empty-migration requires a verified adoption even with no work', async () => {
  const root = await temporaryDirectory('v3-empty');
  const cli = join(root, 'mw');
  const proxy = '/opt/mw-v3/modules/cache/download';
  const env = {
    ...process.env, GOTOOLCHAIN: 'go1.27.5', GOCACHE: join(root, 'build'),
    ...(existsSync(proxy) ? { GOFLAGS: '-modcacherw', GOPROXY: 'file://' + proxy, GOMODCACHE: join(root, 'modules') } : {}),
    MW_RESTORE_URL: await databaseUrl('v3_restore'), MW_DATABASE_URL: await databaseUrl('v3_archive'),
    MW_ARCHIVE_INVENTORY_SHA256: '',
  };
  execFileSync(existsSync(proxy) ? '/usr/local/go/bin/go' : 'go',
    ['build', '-mod=readonly', '-o', cli, './cmd/mw'], { cwd: 'v3', env });
  const run = (...args: string[]) => execFileSync(cli, args, { env, encoding: 'utf8', stdio: 'pipe' });
  const restore = new pg.Client({ connectionString: env.MW_RESTORE_URL });
  const archive = new pg.Client({ connectionString: env.MW_DATABASE_URL });
  await restore.connect();
  await archive.connect();
  try {
    await restore.query('CREATE TABLE work_items(document jsonb); CREATE TABLE scenarios(id text, revision int, document jsonb)');
    const snapshot = { format: 'graphyard-backup-v1', graphyardVersion: '0.1.0', schemaVersion: 1,
      sequences: [], tables: [{ name: 'work_items', rows: [] }], takenAt: '2026-12-13T20:00:00.000Z' };
    const digest = 'sha256:' + createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
    const backup = join(root, 'backup.json');
    await writeFile(backup, JSON.stringify({ ...snapshot, digest }));
    run('archive', 'import-new', backup);
    run('adopt', 'import', digest);
    assert.equal(JSON.parse(run('reconcile', digest)).matched_items, 0);
    assert.throws(() => run('reconcile'), /requires/);
    assert.throws(() => run('reconcile', 'sha256:' + '0'.repeat(64)), /cannot verify adopted inventory/);
    await restore.query("INSERT INTO work_items VALUES ('{}')");
    assert.throws(() => run('reconcile', digest), /work mismatch/);
    await restore.query('DELETE FROM work_items');
    await archive.query("UPDATE mw_archive.snapshots SET inventory = jsonb_set(inventory::jsonb, '{schema}', '2')");
    assert.throws(() => run('reconcile', digest), /cannot verify adopted inventory/);

    const fixture = 'v3/internal/migrate/testdata/schema1.json';
    const legacy = JSON.parse(await readFile(fixture, 'utf8'));
    run('archive', 'import', fixture);
    run('adopt', 'import', legacy.digest);
    for (const row of legacy.tables.find((t: { name: string }) => t.name === 'work_items').rows) {
      await restore.query('INSERT INTO work_items VALUES ($1)', [row.document]);
    }
    assert.equal(JSON.parse(run('reconcile', legacy.digest)).matched_items, 2);
    await restore.query("UPDATE work_items SET document = jsonb_set(document, '{title}', '\"changed\"')");
    assert.throws(() => run('reconcile', legacy.digest), /work mismatch/);
    await archive.query('DELETE FROM mw3_events; DELETE FROM mw3_work');
    await restore.query('DELETE FROM work_items');
    assert.throws(() => run('reconcile', legacy.digest), /work mismatch/);
  } finally {
    await restore.end();
    await archive.end();
  }
});

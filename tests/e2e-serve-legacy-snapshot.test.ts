import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { legacyDatabaseIdentity } from '../bin/legacy-names.mjs';
// @ts-expect-error the scripts are plain ESM without declarations
import { startE2eServe } from '../scripts/e2e-serve.mjs';
import { localPaths, postgresBinaries, startCluster } from '../src/install/local-runtime.js';
import { warmPassword } from '../src/e2e/warm-postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { freePort } from './helpers/http-server.js';

// GY-5025: a product review's snapshot (src/review-snapshot.ts) taken by a loop from before the rename,
// or a local cluster initialised under the old names, holds only the old role and database. The e2e
// serve opens it as it is: startLocalRuntime finds the cluster's own role and serves that database.

test('unit:e2e-serve-opens-legacy-snapshot — the e2e serve opens and migrates a snapshot cluster initialised under the old role', { timeout: 120_000 }, async () => {
  const snapshot = await temporaryDirectory('legacy-snapshot');
  const paths = localPaths(snapshot);
  await mkdir(paths.postgres, { recursive: true, mode: 0o700 });
  const passwordFile = join(snapshot, 'pw');
  await writeFile(passwordFile, `${warmPassword}\n`, { mode: 0o600 });
  const binaries = await postgresBinaries();
  const init = spawnSync(binaries.initdb, [`--pgdata=${paths.data}`, '--auth=password', `--username=${legacyDatabaseIdentity.user}`, `--pwfile=${passwordFile}`, '--lc-messages=C', '--no-sync'], { encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const port = await freePort();
  const cluster = await startCluster(paths, port, binaries);
  try {
    const admin = new pg.Client({ host: '127.0.0.1', port, user: legacyDatabaseIdentity.user, password: warmPassword, database: 'postgres' });
    await admin.connect();
    try { await admin.query(`CREATE DATABASE ${legacyDatabaseIdentity.database}`); } finally { await admin.end(); }
  } finally { await cluster.stop(); }

  const cwd = await temporaryDirectory('legacy-snapshot-cwd');
  let served: Record<string, string> | null = null;
  const started = await startE2eServe({
    port: await freePort(), cwd, snapshot, repositoryRoot: cwd,
    serve: async (environment: Record<string, string>) => { served = environment; return { close: async () => {} }; },
  });
  try {
    const url = new URL(started.runtime.databaseUrl);
    assert.equal(url.username, legacyDatabaseIdentity.user);
    assert.equal(url.pathname, `/${legacyDatabaseIdentity.database}`);
    assert.equal(served!.DATABASE_URL, started.runtime.databaseUrl);
    const pool = new pg.Pool({ connectionString: started.runtime.databaseUrl, max: 1 });
    try {
      const { rows } = await pool.query(`SELECT to_regclass('mainworks_schema') IS NOT NULL AS migrated, to_regclass('work_items') IS NOT NULL AS items`);
      assert.deepEqual(rows[0], { migrated: true, items: true }, 'the legacy database was migrated in place');
    } finally { await pool.end(); }
  } finally { await started.stop(); }
});

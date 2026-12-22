// GY-5103: a recent snapshot of the install's database, for the head a product review serves. A
// page that only looks right on an empty database or a small fixture passed eight reviews and was
// unreadable on the real repository, so the review's served head reads the install's own rows
// instead: every ledger table as the install holds it, except events older than eight days (the
// pages read at most the last seven, and the whole ledger is gigabytes of them). The snapshot is
// a stopped Postgres cluster a serve copies as it copies the warm template (scripts/e2e-serve.mjs,
// MAINWORKS_E2E_SNAPSHOT), kept under the install's state directory and taken again whenever it
// is older than a day. The review launcher (src/reviewer.ts) runs this as a tool, as it runs the
// page capture, so the launcher's own import graph never reaches the server's:
//
//   node --import tsx scripts/review-snapshot.mjs REPOSITORY_ROOT REPOSITORY
//
// REPOSITORY is the install's own (owner/name), whose recorded deploy settings name the database
// when DATABASE_URL is not set. Prints {"directory": "...", "takenAt": "..."}, or null when no
// database is named and no fresh snapshot is on disk.
import pg from 'pg';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ledgerOrder, ledgerSeeded, ledgerSequences, ledgerTables } from '../src/store.js';
import { copyTemplateCluster, templateDatabase, warmPassword } from '../src/e2e/warm-postgres.js';
import { ensureDatabase, localDatabaseUrl, localPaths, startCluster } from '../src/install/local-runtime.js';
import { stateDirectory } from '../src/install/layout.js';
import { installDatabaseUrl } from '../src/install/database-url.js';
import { installDirectory, readInstallRecord } from '../src/install/secrets.js';
import { installIdFor } from '../src/install/types.js';
import { freePort } from '../src/serve-app.js';

export const reviewSnapshotDirectory = root => join(stateDirectory(root), 'database-snapshot');
const freshForMs = 24 * 60 * 60_000;
/** Rows a page of the copy holds at most. */
const copyRows = 100;

/**
 * @typedef {{ directory: string, takenAt: string }} ReviewSnapshot
 */

/**
 * The snapshot under `root`, taken within the last day: the one on disk while it is that fresh,
 * else a new copy of the ledger at `databaseUrl`. Null when none is fresh and no database is
 * named; a copy that fails throws, and the serve that asked for it fails as any serve does.
 * @returns {Promise<ReviewSnapshot | null>}
 */
export async function recentReviewSnapshot(root, databaseUrl, now = () => new Date()) {
  const directory = reviewSnapshotDirectory(root);
  const kept = await readSnapshot(directory);
  if (kept && now().getTime() - Date.parse(kept.takenAt) < freshForMs) return kept;
  if (!databaseUrl) return null;
  const staging = `${directory}.${process.pid}.tmp`;
  await rm(staging, { recursive: true, force: true });
  try {
    // The snapshot holds the install's ledger, as private as the database: its directory 0700, like the cluster's.
    const paths = localPaths(staging), port = await freePort();
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await mkdir(paths.postgres, { recursive: true, mode: 0o700 });
    await copyTemplateCluster(paths.data, port);
    const cluster = await startCluster(paths, port);
    try {
      await ensureDatabase(warmPassword, port, templateDatabase);
      await copyLedger(databaseUrl, localDatabaseUrl(warmPassword, port));
    } finally { await cluster.stop(); }
    const takenAt = now().toISOString();
    await writeFile(join(staging, 'snapshot.json'), JSON.stringify({ takenAt }), { mode: 0o600 });
    await mkdir(dirname(directory), { recursive: true });
    await rm(directory, { recursive: true, force: true });
    await rename(staging, directory);
    return { directory, takenAt };
  } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
}

/** @returns {Promise<ReviewSnapshot | null>} */
async function readSnapshot(directory) {
  try {
    const { takenAt } = JSON.parse(await readFile(join(directory, 'snapshot.json'), 'utf8'));
    return Number.isFinite(Date.parse(takenAt)) ? { directory, takenAt } : null;
  } catch { return null; }
}

/** Every ledger table from the install's database into the snapshot's, in one consistent read; then the sequences, so new rows in a served copy never collide with the copied ones. */
async function copyLedger(fromUrl, toUrl) {
  // A connection the cluster ends while its pool is closing is no news (the warm template's pool listens the same way).
  const pool = connectionString => new pg.Pool({ connectionString, max: 1 }).on('error', () => {});
  const from = pool(fromUrl), to = pool(toUrl);
  // A checked-out client keeps its pool's end() waiting, so a failed copy gives both back before the pools close.
  let source, target;
  try {
    source = await from.connect(); target = await to.connect();
    await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const name of ledgerTables) {
      if (name === 'mainworks_schema') continue;
      if (ledgerSeeded.includes(name)) await target.query(`DELETE FROM ${name}`);
      const recent = name === 'events' ? " WHERE created_at > now() - interval '8 days'" : '';
      await source.query(`DECLARE snapshot_rows NO SCROLL CURSOR FOR SELECT row_to_json(t) AS row FROM ${name} t${recent} ORDER BY ${ledgerOrder[name]}`);
      for (;;) {
        const page = (await source.query(`FETCH ${copyRows} FROM snapshot_rows`)).rows;
        if (!page.length) break;
        await target.query(`INSERT INTO ${name} SELECT * FROM json_populate_recordset(NULL::${name}, $1::json)`, [JSON.stringify(page.map(({ row }) => row))]);
      }
      await source.query('CLOSE snapshot_rows');
    }
    await source.query('COMMIT');
    for (const { table, column } of ledgerSequences) {
      const sequence = (await source.query('SELECT pg_get_serial_sequence($1,$2) AS name', [table, column])).rows[0]?.name;
      if (!sequence) continue;
      const state = (await source.query(`SELECT last_value, is_called FROM ${sequence}`)).rows[0];
      await target.query('SELECT setval($1, $2, $3)', [sequence, Math.max(Number(state.last_value), 1), state.is_called]);
    }
  } finally {
    source?.release(); target?.release();
    await from.end().catch(() => {}); await to.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, repository] = process.argv.slice(2);
  if (!root || !repository) { console.error('usage: review-snapshot.mjs REPOSITORY_ROOT REPOSITORY'); process.exit(2); }
  const directory = installDirectory(installIdFor(repository));
  const snapshot = await recentReviewSnapshot(root, await installDatabaseUrl(directory, await readInstallRecord(directory)));
  console.log(JSON.stringify(snapshot));
}

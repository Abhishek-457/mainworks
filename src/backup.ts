import { backupFormat, backupVersionField, legacyName } from '../bin/legacy-names.mjs';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { open, readdir, readFile, rm, stat, statfs } from 'node:fs/promises';
import { once } from 'node:events';
import { pipeline, type Readable, type Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type pg from 'pg';
import { advisoryLocks, ledgerOrder, ledgerSeeded, ledgerSequences, ledgerTables } from './store.js';
import { releaseInfo, schemaVersion } from './release.js';
import { retiredTables } from './store/schema.js';
import { recordedMigration, retryDeadlocks } from './store/migration-locks.js';

/**
 * A logical, versioned backup of the whole coordination ledger, taken from one consistent
 * snapshot and verified by digest on restore.
 *
 * `pg_dump` remains the right tool for a physical copy of the database, but it needs a
 * client that matches the server major version and it says nothing about what Mainworks
 * expects to find inside. This format is what the documented upgrade, backup and restore
 * exercises are held to: every ledger table, the serial sequences that order work, events,
 * proof-grant history and observations, and the schema generation the rows were written
 * at, so a restore into a release that does not know the schema refuses instead of quietly
 * dropping columns. The table list, its export order and its sequences are derived from
 * the store's table registry, so a table a later feature defines is in the next backup
 * without anyone remembering to add it here.
 *
 * A backup is sensitive. It holds private validation artifacts, evidence and hashed
 * credentials; keep it where the database itself is allowed to be.
 */
// Older releases restore what this one writes (rollback), so the file keeps the format id and
// version field they read; inside, the version is mainworksVersion.
const toDisk = <T extends { mainworksVersion?: unknown }>({ mainworksVersion, ...rest }: T) => ({ ...rest, [backupVersionField]: mainworksVersion });
const fromDisk = (raw: any) => { if (!raw || typeof raw !== 'object' || !(backupVersionField in raw)) return raw; const { [backupVersionField]: mainworksVersion, ...rest } = raw; return { ...rest, mainworksVersion }; };
/** The schema history as a backup taken before the rename names it (GY-5025): read like mainworks_schema, and left to the target as that is, since a target keeps its own migrations. */
const previousSchemaTable = `${legacyName}_schema`;
const schemaHistory = ['mainworks_schema', previousSchemaTable];
const tableName = z.enum([...ledgerTables, ...retiredTables, previousSchemaTable]);
export const backupSchema = z.object({
  format: z.literal(backupFormat),
  takenAt: z.iso.datetime(),
  mainworksVersion: z.string().min(1).max(100),
  schemaVersion: z.number().int().min(1),
  tables: z.array(z.object({ name: tableName, rows: z.array(z.record(z.string(), z.unknown())) }).strict()),
  sequences: z.array(z.object({ name: z.string().min(1).max(200), value: z.number().int().min(0), called: z.boolean() }).strict()),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();
export type Backup = z.infer<typeof backupSchema>;

/** Stable bytes over everything but the digest itself, so a tampered or truncated file cannot restore. */
const canonical = (value: unknown): string =>
  Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value !== null && typeof value === 'object' ? `{${Object.keys(value as object).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  : JSON.stringify(value) ?? 'null';
export const backupDigest = (backup: Omit<Backup, 'digest'>) => {
  const { digest: _omitted, ...rest } = backup as Backup; void _omitted;
  return `sha256:${createHash('sha256').update(canonical(toDisk(rest))).digest('hex')}`;
};

/** Verify a backup document without touching any database. */
export function verifyBackup(input: unknown): Backup {
  const backup = backupSchema.parse(fromDisk(input));
  if (backupDigest(backup) !== backup.digest) throw new Error('Backup digest does not match its contents; the file is corrupt or was edited');
  if (backup.schemaVersion > schemaVersion) throw new Error(`Backup was taken at schema generation ${backup.schemaVersion}, newer than this release supports (${schemaVersion}); restore it with the release that took it`);
  const names = backup.tables.map(t => t.name);
  if (new Set(names).size !== names.length) throw new Error('Backup lists a table twice');
  return backup;
}

/*
 * GY-3538: the backup file, streamed. The backup document `verifyBackup` reads,
 * laid out one row per line, so neither the backup, its verification nor its restore
 * holds the ledger in memory, and a ledger of many gigabytes backs up and restores:
 *
 *   {"format":…,"takenAt":…,"<version field>":…,"schemaVersion":…,"sequences":[…],"tables":[
 *   {"name":"events","rows":[
 *   ROW
 *   ,ROW
 *   ]}
 *   ,{"name":"…","rows":[
 *   ]}
 *   ],"digest":"sha256:…"}
 *
 * The digest hashes the canonical form `backupDigest` hashes, row by row. A file older
 * releases wrote, one line, is read whole as before.
 */
const tablesOpen = '"tables":[';
type Header = Omit<Backup, 'tables' | 'digest'>;
const headerSchema = backupSchema.omit({ tables: true, digest: true });
/** The canonical bytes before the tables and after them, in the digest's sorted key order. */
const digestHead = (header: Header) => `{"format":${JSON.stringify(header.format)},"${backupVersionField}":${JSON.stringify(header.mainworksVersion)},"schemaVersion":${header.schemaVersion},"sequences":${canonical(header.sequences)},"tables":[`;
const digestTail = (header: Header) => `],"takenAt":${JSON.stringify(header.takenAt)}}`;
/** Rows a restore inserts per statement, and the bytes that close a chunk early. */
const restoreChunkRows = 500, restoreChunkBytes = 1_000_000;

/** Write a backup of the whole ledger to FILE (created, never overwritten) from one snapshot, a page of rows at a time; gzipped when FILE ends in .gz (GY-5740). */
export async function writeBackupFile(pool: pg.Pool, file: string) {
  const handle = await open(file, 'wx', 0o600);
  const db = await pool.connect().catch(async error => { await handle.close(); await rm(file, { force: true }); throw error; });
  const sink = handle.createWriteStream(), stream: Writable = file.endsWith('.gz') ? createGzip() : sink;
  if (stream !== sink) (stream as ReturnType<typeof createGzip>).pipe(sink);
  const out = {
    async write(text: string) { if (!stream.write(text)) await once(stream, 'drain'); },
    async close() { stream.end(); await finished(sink); },
  };
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await db.query('SET LOCAL statement_timeout = 0');
    await db.query('SELECT pg_advisory_xact_lock_shared($1)', [advisoryLocks.backup]);
    const current = (await recordedMigration(db))?.version ?? 0;
    if (current < 1) throw new Error('Database has no recorded schema generation; run the migration first, then back up');
    if (current > schemaVersion) throw new Error(`Database schema generation ${current} is newer than this release supports (${schemaVersion}); back it up with a release at generation ${current} or newer`);
    const takenAt = (await db.query('SELECT clock_timestamp() AS now')).rows[0].now.toISOString();
    const existing = new Set<string>(
      (await db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).rows.map(row => String(row.tablename)),
    );
    const presentTables = ledgerTables.filter(name => existing.has(name));
    const sequences: Backup['sequences'] = [];
    for (const { table, column } of ledgerSequences) {
      if (!existing.has(table)) continue;
      const sequence = (await db.query('SELECT pg_get_serial_sequence($1,$2) AS name', [table, column])).rows[0]?.name as string | null;
      if (!sequence) continue;
      const state = (await db.query(`SELECT last_value, is_called FROM ${sequence}`)).rows[0];
      sequences.push({ name: sequence, value: Number(state.last_value), called: state.is_called });
    }
    const header: Header = { format: backupFormat, takenAt, mainworksVersion: releaseInfo().version, schemaVersion: current, sequences };
    const hash = createHash('sha256').update(digestHead(header));
    await out.write(`${JSON.stringify(toDisk(header)).slice(0, -1)},${tablesOpen}\n`);
    const rows: Record<string, number> = {};
    for (const [index, name] of presentTables.entries()) {
      const start = `${index ? ',' : ''}{"name":${JSON.stringify(name)},"rows":[`;
      hash.update(start); await out.write(`${start}\n`);
      await db.query(`DECLARE backup_rows NO SCROLL CURSOR FOR SELECT row_to_json(t) AS row FROM ${name} t ORDER BY ${ledgerOrder[name]}`);
      let count = 0;
      for (;;) {
        const page = (await db.query('FETCH 20 FROM backup_rows')).rows;
        if (!page.length) break;
        let lines = '';
        for (const { row } of page) { const lead = count++ ? ',' : ''; hash.update(lead + canonical(row)); lines += `${lead}${JSON.stringify(row)}\n`; }
        await out.write(lines);
      }
      await db.query('CLOSE backup_rows');
      hash.update(']}'); await out.write(']}\n');
      rows[name] = count;
    }
    await db.query('COMMIT');
    const digest = `sha256:${hash.update(digestTail(header)).digest('hex')}`;
    await out.write(`],"digest":${JSON.stringify(digest)}}\n`);
    await out.close();
    return { takenAt, schema: current, digest, rows };
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    stream.destroy(); sink.destroy(); await rm(file, { force: true });
    throw error;
  } finally { db.release(); }
}

/**
 * GY-5161: keep the newest two `before-*.json` or `before-*.json.gz` backups beside FILE, the one just written among them,
 * and remove the rest. The deploy watch's restart and `mainworks upgrade` call it only once a backup is
 * written in full, so a failed write removes nothing; a ~15 GB dump per deploy otherwise stayed until the
 * host ran out of disk. Files of any other name stay. A removal that fails is reported and never fails
 * the deploy: the new backup is in place.
 */
export async function rotateBackups(file: string, log: (line: string) => void = line => console.error(line)) {
  const directory = dirname(file);
  await Promise.all((await upgradeBackups(directory)).slice(2).map(({ path }) =>
    rm(path, { force: true }).catch((error: unknown) => log(`could not remove the old backup ${path}: ${error instanceof Error ? error.message : String(error)}`))));
}

/** The `before-*` backups in DIRECTORY, plain or gzipped (GY-5740), newest first. */
async function upgradeBackups(directory: string) {
  const names = (await readdir(directory).catch(() => [] as string[])).filter(name => name.startsWith('before-') && /\.json(\.gz)?$/.test(name));
  const backups = await Promise.all(names.map(async name => ({ name, path: join(directory, name), ...await stat(join(directory, name)) })));
  return backups.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

const size = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} KB`;

/**
 * GY-5740: refuse a backup to FILE that would leave less than a tenth of its disk free, before anything is
 * written, so a backup never fills the disk the database lives on. The estimate is the newest gzipped
 * backup beside FILE, or the database's own size before there is one.
 */
export async function ensureBackupRoom(pool: pg.Pool, file: string, disk: (path: string) => Promise<{ bsize: number; blocks: number; bavail: number }> = statfs) {
  const directory = dirname(file);
  const estimate = (await upgradeBackups(directory)).find(backup => backup.name.endsWith('.gz'))?.size
    ?? Number((await pool.query('SELECT pg_database_size(current_database()) AS bytes')).rows[0].bytes);
  let existing = directory;
  while (!existsSync(existing)) existing = dirname(existing);
  const { bsize, blocks, bavail } = await disk(existing);
  const free = bavail * bsize, total = blocks * bsize;
  if (free - estimate < total / 10)
    throw new Error(`Not enough disk for the backup: ${size(free)} free, the backup needs about ${size(estimate)}, and ${size(total / 10)} must stay free. Free space or remove old backups in ${directory}, then rerun; nothing was changed`);
}

/** A file's lines, read as the consumer asks for them: a slow restore never buffers the file. A .gz file is gunzipped as it is read. */
async function* fileLines(file: string) {
  let rest = '';
  const input: Readable = file.endsWith('.gz')
    ? pipeline(createReadStream(file, { highWaterMark: 256 << 10 }), createGunzip(), () => {}).setEncoding('utf8')
    : createReadStream(file, { encoding: 'utf8', highWaterMark: 256 << 10 });
  for await (const chunk of input) {
    const lines = (rest + chunk).split('\n'); rest = lines.pop()!;
    yield* lines;
  }
  if (rest) yield rest;
}

type Chunk = { name: string; rows: unknown[] } | { name: string; count: number; json: string };

/** Pass 2 of a verified streamed backup: forward each chunk's already-validated JSON lines without re-parsing and re-stringifying. */
async function* streamedRawChunks(file: string): AsyncGenerator<{ name: string; count: number; json: string }> {
  let header = false, name: string | null = null, lines: string[] = [], bytes = 0;
  for await (const line of fileLines(file)) {
    if (!header) { header = true; continue; }
    if (line.startsWith('],"digest":')) return;
    if (line === ']}') { yield { name: name!, count: lines.length, json: `[${lines.join(',')}]` }; name = null; lines = []; bytes = 0; }
    else if (name === null) { name = JSON.parse(/^(,?)\{"name":("[a-z_]+"),"rows":\[$/.exec(line)![2]); }
    else {
      lines.push(line.startsWith(',') ? line.slice(1) : line); bytes += line.length;
      if (lines.length >= restoreChunkRows || bytes >= restoreChunkBytes) { yield { name, count: lines.length, json: `[${lines.join(',')}]` }; lines = []; bytes = 0; }
    }
  }
}

const streamed = async (file: string) => { for await (const line of fileLines(file)) return line.endsWith(tablesOpen); return false; };

/** Verify a backup file without touching any database or holding it in memory: its digest, generation and table list, and each table's row count. */
export async function verifyBackupFile(file: string) {
  if (!await streamed(file)) { const backup = verifyBackup(JSON.parse(await readFile(file, 'utf8'))); return { ...backup, rows: Object.fromEntries(backup.tables.map(t => [t.name, t.rows.length])) }; }
  const hash = createHash('sha256'), rows: Record<string, number> = {};
  let header: Header | null = null, name: string | null = null, count = 0;
  for await (const line of fileLines(file)) {
    if (!header) {
      const { tables: _tables, ...rest } = JSON.parse(`${line}]}`); void _tables;
      header = headerSchema.parse(fromDisk(rest));
      hash.update(digestHead(header));
    } else if (line.startsWith('],"digest":')) {
      const digest = String(JSON.parse(`{${line.slice(2)}`).digest);
      if (`sha256:${hash.update(digestTail(header)).digest('hex')}` !== digest) throw new Error('Backup digest does not match its contents; the file is corrupt or was edited');
      if (header.schemaVersion > schemaVersion) throw new Error(`Backup was taken at schema generation ${header.schemaVersion}, newer than this release supports (${schemaVersion}); restore it with the release that took it`);
      return { ...header, digest, rows };
    } else if (line === ']}') {
      hash.update(']}');
      name = null;
    } else if (name === null) {
      const start = /^(,?)\{"name":("[a-z_]+"),"rows":\[$/.exec(line);
      if (!start) throw new Error('Backup file is not a backup Mainworks wrote; the file is corrupt or truncated');
      hash.update(line);
      name = tableName.parse(JSON.parse(start[2]));
      if (name in rows) throw new Error('Backup lists a table twice');
      rows[name] = 0;
      count = 0;
    } else {
      const row = z.record(z.string(), z.unknown()).parse(JSON.parse(line.startsWith(',') ? line.slice(1) : line));
      hash.update(`${count++ ? ',' : ''}${canonical(row)}`);
      rows[name]++;
    }
  }
  throw new Error('Backup file ends before its digest; the file is truncated');
}

/** Restore a backup file into an empty, migrated database: verified first, then read again a chunk at a time. */
export async function restoreBackupFile(pool: pg.Pool, file: string) {
  if (!await streamed(file)) return restoreBackup(pool, JSON.parse(await readFile(file, 'utf8')));
  const verified = await verifyBackupFile(file);
  return restoreFrom(pool, { ...verified, tableNames: Object.keys(verified.rows), chunks: () => streamedRawChunks(file) });
}

/** How many times a restore runs when live traffic deadlocks it (40P01) before the deadlock is reported. */
const restoreDeadlockAttempts = 5;

/**
 * Restore a verified backup into an empty, migrated database, in one transaction.
 *
 * Empty is a requirement, not a default: restoring over a live ledger would resurrect
 * expired ownership beside current assignments and discard evidence submitted since the
 * backup, which is exactly the outcome the deployment guide warns against. Migrate the
 * target with `db migrate` instead. Retired tables are verified but skipped, as the
 * migration would drop them, and reported in tablesRetired. Tables the
 * backup does not carry — added by a later migration — stay empty and are reported, and
 * the migration that follows a restore fills in whatever the newer schema needs. A
 * checkpoint the migration itself seeds is not live state: the backup's checkpoint
 * replaces the seed, or the seed stays when the backup predates the table.
 */
export async function restoreBackup(pool: pg.Pool, input: unknown) {
  const backup = verifyBackup(input);
  return restoreFrom(pool, { ...backup, tableNames: backup.tables.map(table => table.name), async *chunks() {
    for (const table of backup.tables) for (let at = 0; at === 0 || at < table.rows.length; at += restoreChunkRows) yield { name: table.name, rows: table.rows.slice(at, at + restoreChunkRows) };
  } });
}

type RestoreSource = Header & { tableNames: string[]; chunks(): AsyncIterable<Chunk> };
async function restoreFrom(pool: pg.Pool, backup: RestoreSource) {
  const db = await pool.connect();
  const restored: Record<string, number> = {};
  const restore = async () => {
    await db.query('BEGIN');
    // The backup lock, exclusive: one restore at a time and no backup of a half-restored ledger. Never
    // the coordination lock (GY-203): the target must be empty, so a replica already running against
    // it holds that lock over nothing a restore needs. But an empty target does not keep a write from
    // landing between the emptiness check and the inserts, whichever lock that writer took, so every
    // ledger table is locked against writes (EXCLUSIVE still admits readers) before that check, once the
    // schema check has shown the tables exist: a write waits for the restore, then sees its ledger (GY-257).
    await db.query('SELECT pg_advisory_xact_lock($1)', [advisoryLocks.backup]);
    const current = Number((await db.query('SELECT COALESCE(MAX(version),0) AS version FROM mainworks_schema')).rows[0].version);
    if (current !== schemaVersion) throw new Error(`Restore requires a database migrated to schema generation ${schemaVersion} (found ${current}); migrate the target database with the release that took the backup or a newer one first`);
    // Postgres takes those locks one table at a time, so a writer holding a later table that then asks for
    // one already locked here deadlocks with the restore, and Postgres may abort the restore (GY-443). That
    // is transient, as it is for a migration: the restore rolls back and runs again, waits for the writer
    // this time, and then either restores or refuses the ledger that writer left non-empty.
    await db.query(`LOCK TABLE ${ledgerTables.join(', ')} IN EXCLUSIVE MODE`);
    for (const name of ledgerTables) {
      if (schemaHistory.includes(name) || ledgerSeeded.includes(name)) continue;
      const count = Number((await db.query(`SELECT count(*) AS n FROM ${name}`)).rows[0].n);
      if (count) throw new Error(`Restore requires an empty database: ${name} already holds ${count} row(s). Restoring over live state resurrects expired ownership and discards later evidence`);
    }
    for (const key of Object.keys(restored)) delete restored[key];
    // Chunked so a large ledger does not become one enormous parameter.
    for await (const chunk of backup.chunks()) {
      const { name } = chunk;
      if (schemaHistory.includes(name) || retiredTables.some(retired => retired === name)) continue;
      if (!(name in restored)) { restored[name] = 0; if (ledgerSeeded.includes(name)) await db.query(`DELETE FROM ${name}`); }
      const count = 'json' in chunk ? chunk.count : chunk.rows.length;
      if (count) await db.query(`INSERT INTO ${name} SELECT * FROM json_populate_recordset(NULL::${name}, $1::json)`, ['json' in chunk ? chunk.json : JSON.stringify(chunk.rows)]);
      restored[name] += count;
    }
    for (const sequence of backup.sequences) {
      if (!/^(?:public\.)?[a-z_]+_seq$/.test(sequence.name)) throw new Error(`Backup names an unexpected sequence ${sequence.name}`);
      await db.query(`SELECT setval($1, $2, $3)`, [sequence.name, Math.max(sequence.value, 1), sequence.called]);
    }
    await db.query('COMMIT');
  };
  try {
    // Count the runs, not the predicate's calls: retryDeadlocks asks it both before and after each
    // rollback, so counting calls would stop at the third run, not the fifth the guide promises (GY-794).
    let attempts = 0;
    await retryDeadlocks(() => { attempts++; return restore(); }, () => attempts < restoreDeadlockAttempts, () => db.query('ROLLBACK'));
    const missing = ledgerTables.filter(name => name !== 'mainworks_schema' && !backup.tableNames.includes(name));
    return { restored, takenAt: backup.takenAt, fromVersion: backup.mainworksVersion, fromSchema: backup.schemaVersion, toSchema: schemaVersion, tablesLeftEmpty: missing, tablesRetired: backup.tableNames.filter(table => retiredTables.some(name => name === table)) };
  } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
  finally { db.release(); }
}

/** Row counts per ledger table, for comparing a restored database with the backup it came from. */
export async function ledgerCounts(pool: pg.Pool) {
  const counts: Record<string, number> = {};
  for (const name of ledgerTables) counts[name] = Number((await pool.query(`SELECT count(*) AS n FROM ${name}`)).rows[0].n);
  return counts;
}

/**
 * Fence the database against every writer before a migration's backup (GY-717): new sessions
 * default to read-only, and every other open session is ended, so the old server, a webhook it is
 * handling and any agent session still calling it can no longer write — wherever they run — while
 * reads (and `db backup`, a read-only snapshot) keep working. A write the old server attempts
 * afterwards fails instead of landing in a ledger the new host never sees. `release` lifts it, for
 * a migration that is abandoned. Requires the database owner (the role Mainworks's server uses).
 */
export async function fenceDatabase(pool: pg.Pool, options: { release?: boolean } = {}) {
  const db = await pool.connect();
  try {
    // This session writes the setting, so it must not be read-only itself (a second fence runs in an
    // already fenced database).
    await db.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE');
    const database = String((await db.query('SELECT current_database() AS name')).rows[0].name);
    const identifier = `"${database.replaceAll('"', '""')}"`;
    await db.query(options.release ? `ALTER DATABASE ${identifier} RESET default_transaction_read_only` : `ALTER DATABASE ${identifier} SET default_transaction_read_only = on`);
    if (options.release) return { database, fenced: false, ended: 0 };
    const ended = (await db.query('SELECT count(*) FILTER (WHERE pg_terminate_backend(pid)) AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()')).rows[0].n;
    return { database, fenced: true, ended: Number(ended) };
  } finally { db.release(); }
}

/** Whether a new session on the database starts read-only: the fence holds. */
export async function databaseFenced(pool: pg.Pool) {
  const db = await pool.connect();
  try { return (await db.query('SHOW default_transaction_read_only')).rows[0].default_transaction_read_only === 'on'; }
  finally { db.release(); }
}

import { migrateSchemaNamesSql, readPreviousSchema } from '../../bin/legacy-names.mjs';
/**
 * Lock ordering and retry for the startup migration (2026-09-26). A table's DDL that builds an index (a share lock)
 * and then rebuilds a trigger (an exclusive lock) upgrades its lock mid-transaction; a live writer that had
 * read the table and queued behind the index build then deadlocks with it, and Postgres cancelled the
 * migration on every deploy under live traffic. The tables whose triggers a DDL rebuilds are locked
 * exclusively first, in one statement, so the migration never upgrades a lock it holds.
 *
 * GY-773 also keeps the migration's recorded state here: what the last migration wrote about
 * itself (a digest per table, beside the generation), and the metadata-only write that records
 * it for a release whose whole migration is already recorded — so an upgrade deploy asks no
 * work table for a lock at all.
 *
 * GY-1961: the generation follows the table definitions (`schemaGenerations` in schema-lineage.ts), so
 * a release whose definitions are older than the ones that migrated the database refuses before
 * any statement runs instead of re-applying its older DDL over the newer schema.
 */
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { advisoryLocks } from './locks.js';
import { migration, migrationDigestComment, recordedMigrationDigests, tables, type MigrationDigests } from './schema.js';
import { releaseInfo } from '../release.js';
import { schemaVersion } from './schema-lineage.js';
import { reserve } from './pools.js';

type Step = (waiting: string, sql: string, values?: unknown[]) => Promise<{ rows: any[] }>;

/** How long a migrating release may wait for locks in total: well inside Railway's 120-second health check. */
const migrationLockTimeoutMs = 30_000;
/**
 * How long one attempt of the migration may wait for its locks before it rolls back and retries
 * (GY-773). A migration queued for an exclusive lock queues every live writer of that table behind
 * it, so each attempt gives up its place after this long: a writer never waits behind the migration
 * for more than one attempt's budget, while the retries still share `migrationLockTimeoutMs`.
 */
const migrationAttemptLockTimeoutMs = 3_000;
/** The migration's statements ahead of the first table's DDL: the shared trigger function. */
const migrationPrelude = migration.slice(0, migration.indexOf(tables[0].ddl));

/** The schema a release's code carries: its generation, its release, and the DDL its migration runs. */
export interface SchemaCode { generation: number; release: string; prelude: string; tables: readonly { name: string; ddl: string }[] }
/** The schema this process's code carries. */
export const currentSchemaCode = (): SchemaCode => ({ generation: schemaVersion, get release() { return releaseInfo().version; }, prelude: migrationPrelude, tables });

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
/** The migration digests `code` records: the whole migration, its prelude, and each table's own DDL. */
const schemaCodeDigests = (code: SchemaCode): MigrationDigests => ({
  migration: `migration ${sha256(`${code.prelude}${code.tables.map(table => table.ddl).join('\n')}\n`)}`,
  prelude: sha256(code.prelude),
  tables: Object.fromEntries(code.tables.map(table => [table.name, sha256(table.ddl)])),
});
/** One digest over every table definition, in migration order: the entry `schemaGenerations` records for a generation. */
export const schemaGenerationDigest = (code: SchemaCode = currentSchemaCode()) => {
  const digests = schemaCodeDigests(code);
  return sha256(JSON.stringify([digests.prelude, ...code.tables.map(table => [table.name, digests.tables[table.name]])]));
};

/** The refusal of a release under a database a newer generation migrated: it names both generations and both releases. */
const newerSchema = (recorded: { version: number; release?: string | null }, code: SchemaCode = currentSchemaCode()) => new Error(
  `Database schema generation ${recorded.version} (migrated by Mainworks ${recorded.release ?? 'unknown'}) is newer than this release supports (generation ${code.generation}, Mainworks ${code.release}); `
  + `startup refuses instead of re-applying its older table definitions — upgrade to Mainworks ${recorded.release ?? 'the release that migrated it'} or newer, or restore a backup taken at generation ${code.generation} or earlier`);

/** What the recorded generation says about the migration that ran; `tables` null before per-table digests were recorded. */
export interface RecordedMigration { version: number; release?: string | null; migration: string | null; prelude: string | null; tables: Record<string, string> | null }

const recordedSql = "SELECT COALESCE((SELECT MAX(version) FROM mainworks_schema),0) AS version, (SELECT mainworks_version FROM mainworks_schema ORDER BY version DESC LIMIT 1) AS release, obj_description(to_regclass('mainworks_schema'),'pg_class') AS digest";
const recordedRow = (row: { version: unknown; release: string | null; digest: string | null }): RecordedMigration => ({ version: Number(row.version), release: row.release, ...recordedMigrationDigests(row.digest) });

/** The recorded generation and what it says about the migration that ran, read without any lock a replica holds; null before the first migration. */
export async function recordedMigration(pool: Pick<Pool, 'query'>): Promise<RecordedMigration | null> {
  const table = (await pool.query("SELECT to_regclass('mainworks_schema') AS oid")).rows[0].oid;
  if (!table) { const previous = await readPreviousSchema(pool); return previous ? recordedRow(previous) : null; }
  return recordedRow((await pool.query(recordedSql)).rows[0]);
}

/**
 * Record this release's per-table digests when the whole migration is already recorded at this
 * generation: that digest is written in the transaction which applied the DDL, so a matching
 * whole digest proves every table's DDL ran, and recording it per table touches mainworks_schema
 * alone (GY-773 — this release's own deploy asks no work table for a lock). Returns false when
 * another release recorded a different migration first, so the caller decides again from what is
 * now recorded.
 */
async function recordMigrationDigests(pool: Pool, digests: MigrationDigests, timeout: number, code: SchemaCode = currentSchemaCode()): Promise<boolean> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    try {
      await db.query(`SET LOCAL lock_timeout = ${timeout}`);
      await db.query('SELECT pg_advisory_xact_lock($1)', [advisoryLocks.migration]);
      const recorded = recordedRow((await db.query(recordedSql)).rows[0]);
      const version = recorded.version;
      if (version > code.generation) throw newerSchema(recorded, code);
      if (version !== code.generation || recorded.tables !== null || recorded.migration !== digests.migration) { await db.query('ROLLBACK'); return false; }
      await db.query(`COMMENT ON TABLE mainworks_schema IS ${migrationDigestComment(digests)}`);
      await db.query('COMMIT');
      return true;
    } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
  } catch (error) {
    const failure = (error as { code?: string }).code;
    if (failure === '55P03') throw new Error(`Recording schema generation ${code.generation}'s migration digests gave up after ${timeout} ms waiting for the migration advisory lock pg_advisory_xact_lock(${advisoryLocks.migration}), held by another session; startup fails instead of outlasting the health check — retry the deploy when it is released`, { cause: error });
    throw error;
  } finally { db.release(); }
}

/** The tables a DDL rebuilds a trigger on, in DDL order. */
const rebuiltTriggerTables = (ddl: string) => [...new Set([...ddl.matchAll(/^DROP TRIGGER IF EXISTS \w+ ON (\w+);/gm)].map(match => match[1]))];

/** Lock the existing tables whose triggers `ddl` rebuilds exclusively, before the DDL runs. */
async function lockRebuiltTriggerTables(step: Step, waiting: string, ddl: string) {
  const rebuilt = rebuiltTriggerTables(ddl);
  if (!rebuilt.length) return;
  const present: string[] = (await step(waiting, "SELECT COALESCE(array_agg(name ORDER BY ord), '{}') AS names FROM unnest($1::text[]) WITH ORDINALITY AS t(name, ord) WHERE to_regclass(name) IS NOT NULL", [rebuilt])).rows[0].names;
  if (present.length) await step(waiting, `LOCK TABLE ${present.map(name => `"${name}"`).join(', ')} IN ACCESS EXCLUSIVE MODE`);
}

/**
 * A failure live traffic causes mid-migration is transient: a deadlock (40P01), a lock wait that
 * outlived its budget (55P03), or the watchdog cancelling such a wait (57014). A retried migration
 * rolls back first — every lock of the failed attempt releases at once, so live requests queue
 * behind it no longer — and backs off before the next attempt (GY-773).
 */
const transientLockError = (error: unknown, cancelledLockWait = true) => {
  const code = (error as { code?: string }).code;
  return code === '40P01' || code === '55P03' || (code === '57014' && cancelledLockWait);
};

/** The backoff before a migration's retry: doubling from 100 ms, capped at 2 s so retries still fit the lock budget. */
export const migrationBackoffMs = (attempt: number) => Math.min(100 * 2 ** Math.max(0, attempt), 2_000);

/** Retry only deadlocks (40P01), at once, while `retryable` holds: what a restore needs, which has no lock budget to back off within. */
export async function retryDeadlocks(migrate: () => Promise<void>, retryable: () => boolean, rollback: () => Promise<unknown>) {
  return retryLockFailures(migrate, retryable, rollback, async () => {}, error => (error as { code?: string }).code === '40P01');
}

/**
 * Run the migration, retrying transient lock failures with backoff while `retryable` holds (the
 * migration's deadline): each attempt that fails rolls its locks back at once before waiting, so
 * no retry queues live traffic behind work that already lost.
 */
export async function retryLockFailures(
  migrate: () => Promise<void>,
  retryable: () => boolean,
  rollback: () => Promise<unknown>,
  backoff: (attempt: number) => Promise<unknown> = attempt => new Promise(resolve => setTimeout(resolve, migrationBackoffMs(attempt))),
  transient: (error: unknown) => boolean = error => transientLockError(error),
) {
  for (let attempt = 0; ; attempt++) {
    try { return await migrate(); } catch (error) {
      if (!transient(error) || !retryable()) throw error;
      await rollback();
      await backoff(attempt);
      if (!retryable()) throw error;
    }
  }
}

/**
 * The startup migration's engine, minus the recorded state it decides from: what `Store.init`
 * runs. A table whose recorded DDL digest matches this release's is left alone entirely (GY-773):
 * no statement of its DDL runs, so no lock — not even briefly — is asked for it.
 */
export async function runStartupMigration(pool: Pool, options: { lockTimeoutMs?: number; attemptLockTimeoutMs?: number; code?: SchemaCode } = {}) {
  const code = options.code ?? currentSchemaCode();
  const { generation, tables } = code;
  const digests = schemaCodeDigests(code);
  const timeout = Math.max(1, Math.floor(options.lockTimeoutMs ?? migrationLockTimeoutMs));
  const attemptTimeout = Math.max(1, Math.floor(options.attemptLockTimeoutMs ?? migrationAttemptLockTimeoutMs));
  const upToDate = (recorded: RecordedMigration | null) => {
    const perTable = recorded?.version === generation ? recorded.tables : null;
    return recorded?.version === generation && recorded.prelude === digests.prelude && perTable !== null
      && tables.every(table => perTable[table.name] === digests.tables[table.name]);
  };
  // Decide from what is recorded now, and decide again if another release records while we act.
  let recorded = await recordedMigration(pool);
  for (;;) {
    if (recorded && recorded.version > generation) throw newerSchema(recorded, code);
    if (upToDate(recorded)) return;
    if (recorded?.version === generation && recorded.tables === null && recorded.migration === digests.migration) {
      if (await recordMigrationDigests(pool, digests, timeout, code)) return;
      recorded = await recordedMigration(pool);
      continue;
    }
    break;
  }
  const deadline = Date.now() + timeout;
  // Each attempt's lock waits end at its own deadline, never past the migration's.
  let attemptDeadline = deadline;
  const db = await pool.connect();
  // The watchdog's connection is reserved before the migration begins: at the database's
  // connection limit, startup fails here, boundedly, rather than migrating without a deadline.
  let guard: PoolClient;
  try { guard = await reserve(pool); } catch (error) {
    db.release();
    throw new Error(`Schema migration to generation ${generation} could not reserve the connection its lock-wait watchdog needs (${(error as Error).message}); startup fails instead of migrating without a deadline — retry the deploy`, { cause: error });
  }
  let lost: Error | undefined;
  const lose = (error: Error) => { lost ??= error; };
  guard.on('error', lose);
  guard.on('end', () => lose(new Error('Connection terminated')));
  let waitingOn = `the migration advisory lock pg_advisory_xact_lock(${advisoryLocks.migration})`;
  // A watchdog that cannot run past the deadline aborts the migration: without it, lock waits
  // inside one step could restart lock_timeout without end.
  let abort!: (error: Error) => void, aborted: Error | undefined;
  const abandoned = new Promise<never>((_, reject) => { abort = error => { aborted ??= error; reject(error); }; });
  abandoned.catch(() => {});
  // Each step may wait for a lock only for what is left of the attempt's deadline.
  const step = async (waiting: string, sql: string, values?: unknown[]) => {
    waitingOn = waiting;
    await Promise.race([db.query(`SET LOCAL lock_timeout = ${Math.max(1, attemptDeadline - Date.now())}`), abandoned]);
    return Promise.race([db.query(sql, values), abandoned]);
  };
  // lock_timeout restarts for every lock one step's statements wait on; past the attempt's
  // deadline the watchdog cancels whichever lock wait is still running. Each attempt arms it
  // afresh (`armed` names the attempt), and a failed attempt disarms it before rolling back.
  let cancelledWaiting = false, watching = true, armed = 0, poll: NodeJS.Timeout | undefined, polling = Promise.resolve();
  const watch = async (pid: number, attempt: number) => {
    if (!watching || attempt !== armed) return;
    try {
      if (lost) throw lost;
      if (Date.now() < attemptDeadline) {
        // GY-824: the attempt's budget was refreshed after work that waited on no lock: keep
        // polling, cancelling nothing, until the refreshed deadline arrives.
        if (watching && attempt === armed) poll = setTimeout(() => { polling = watch(pid, attempt); }, 100);
        return;
      }
      cancelledWaiting = true; // Marked before the cancel goes out: its 57014 can reach the migration before this query returns.
      const { rows } = await guard.query("SELECT pg_cancel_backend(pid) AS cancelled FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [pid]);
      if (!rows[0]?.cancelled) { cancelledWaiting = false; if (watching && attempt === armed) poll = setTimeout(() => { polling = watch(pid, attempt); }, 100); }
    } catch (error) {
      if (watching) abort(new Error(`Schema migration to generation ${generation} lost the connection its lock-wait watchdog needs (${(error as Error).message}) past its ${timeout} ms deadline, while waiting for ${waitingOn}; startup fails instead of outlasting the health check — retry the deploy`, { cause: error }));
    }
  };
  try {
    await guard.query('SET application_name = \'mainworks migration watchdog\'');
    await guard.query('SET statement_timeout = 5000');
    const pid = Number((await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    const arm = () => {
      const attempt = ++armed;
      attemptDeadline = Math.min(deadline, Date.now() + attemptTimeout);
      cancelledWaiting = false;
      poll = setTimeout(() => { polling = watch(pid, attempt); }, Math.max(0, attemptDeadline - Date.now()));
    };
    const disarm = async () => { armed++; clearTimeout(poll); await polling.catch(() => {}); };
    // A failed attempt is judged once the watchdog's cancel, if one is in flight, has recorded what it did.
    const migrate = () => migrateOnce().catch(async error => { await polling.catch(() => {}); throw error; });
    const migrateOnce = async () => {
      arm();
      // The pool's statement timeout bounds coordination work, not the migration's: its lock waits share the deadline above.
      await db.query('BEGIN'); await db.query('SET LOCAL statement_timeout = 0');
      // The migration's own lock, never the coordination lock (GY-203): two migrations serialize beside live coordination.
      await step(waitingOn, 'SELECT pg_advisory_xact_lock($1)', [advisoryLocks.migration]);
      await step('migrate installed schema names', migrateSchemaNamesSql);
      const { rows: tableCheck } = await step('check if mainworks_schema exists', 'SELECT to_regclass(\'mainworks_schema\') AS oid');
      let recordedInTxn;
      if (tableCheck[0].oid === null) {
        recordedInTxn = { version: 0, migration: null, prelude: null, tables: null };
      } else {
        recordedInTxn = recordedRow((await step('a lock on table mainworks_schema', recordedSql)).rows[0]);
      }
      const unchangedPrelude = recordedInTxn?.prelude === digests.prelude;
      const unchangedTable = (name: string) => recordedInTxn?.tables?.[name] === digests.tables[name];
      if (recordedInTxn.version > generation) throw newerSchema(recordedInTxn, code);
      if (!unchangedPrelude) await step('a lock on the migration\'s shared function mainworks_immutable', code.prelude);
      for (const { name, ddl } of tables) {
        if (unchangedTable(name)) continue;
        const waiting = `a lock on table ${name} (or an object its migration touches)`;
        await lockRebuiltTriggerTables(step, waiting, ddl); await step(waiting, ddl);
      }
      // GY-824: the budget bounds lock waits, never this migration's own work: DDL that ran without
      // waiting may outlast one attempt's budget, so the steps that remain wait on a fresh one.
      attemptDeadline = Math.min(deadline, Date.now() + attemptTimeout);
      const current = recordedRow((await step('a lock on table mainworks_schema', recordedSql)).rows[0]);
      if (current.version > generation) throw newerSchema(current, code);
      if (current.version < generation) await step(waitingOn, 'INSERT INTO mainworks_schema(version, mainworks_version) VALUES($1,$2)', [generation, code.release]);
      await step(waitingOn, `COMMENT ON TABLE mainworks_schema IS ${migrationDigestComment(digests)}`);
      await Promise.race([db.query('COMMIT'), abandoned]);
    }; await retryLockFailures(migrate, () => !aborted && Date.now() < deadline, async () => { await disarm(); await db.query('ROLLBACK').catch(() => {}); }, undefined, error => transientLockError(error, cancelledWaiting));
  } catch (error) {
    // An abandoned migration's connection is still busy: it is destroyed below, which rolls it back.
    if (aborted) throw aborted;
    // The watchdog's cancel may still be in flight: let it record what it did before this error is judged by it.
    await polling.catch(() => {});
    await db.query('ROLLBACK').catch(() => {});
    // 55P03: a lock wait hit the time left; 57014 after the watchdog fired: it cancelled a lock wait past the deadline.
    const code = (error as { code?: string }).code;
    if (code === '55P03' || (code === '57014' && cancelledWaiting)) throw new Error(`Schema migration to generation ${generation} gave up after ${timeout} ms waiting for ${waitingOn}, held by another session; startup fails instead of outlasting the health check — retry the deploy when it is released`, { cause: error });
    throw error;
  } finally {
    // A cancel still in flight must not reach whatever this connection runs next.
    watching = false; clearTimeout(poll); await polling;
    db.release(aborted ? true : undefined);
    // The watchdog's session settings must not follow its connection back into the pool.
    guard.release(true);
  }
}

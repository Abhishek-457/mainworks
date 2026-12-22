import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDatabase } from './helpers/postgres.js';
import type { Store } from '../src/store.js';
import { schemaGenerations } from '../src/store/schema-lineage.js';
import { currentSchemaCode, runStartupMigration, type SchemaCode } from '../src/store/migration-locks.js';

// GY-5530: GY-5427 and GY-5504 each changed the work index's definition without recording a generation —
// the board form of a done item keeps when its why last changed (whyAt), and the coordination view carries
// each attempt's recorded ending (attemptCauses). The release that carried them claimed GY-5439's generation,
// which is why tests/schema-generation-guard.test.ts failed on main, and a database they migrated read as one
// that release could start over. Their definitions are the generation after GY-5439's.

/** GY-5439's definitions: the last generation recorded before them. */
const gy5439 = 'sha256:6100860edbfd92315be1359e31def070fdb06948a4a244ff216fce776f3a0ad1';
/** GY-5427's and GY-5504's: the work index with whyAt and attemptCauses. */
const gy5504 = 'sha256:6874dbc2094c0ad5c8f6bf23645acbfcd90233e94682f1cc8ab69ff43407dbfa';

type Snapshot = { tables: string[]; columns: string[]; functions: string[]; triggers: string[]; generations: string[]; digest: string };
/**
 * Every table and column by identity, every function and trigger by identity and by the transaction that last
 * wrote its catalog row (xmin), and the recorded generations and digest: a re-run DDL rewrites its functions'
 * rows and rebuilds its trigger with a new oid.
 */
const snapshot = async (store: Store): Promise<Snapshot> => (await store.pool.query(`SELECT json_build_object(
  'tables', (SELECT json_agg(c.oid::text || ':' || c.relname ORDER BY c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'),
  'columns', (SELECT json_agg(table_name || '.' || column_name || ':' || data_type ORDER BY table_name, column_name) FROM information_schema.columns WHERE table_schema='public'),
  'functions', (SELECT json_agg(p.oid::text || ':' || p.proname || ':' || p.xmin::text ORDER BY p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'),
  'triggers', (SELECT json_agg(t.oid::text || ':' || t.tgname || ':' || t.xmin::text ORDER BY t.tgname) FROM pg_trigger t WHERE NOT t.tgisinternal),
  'generations', (SELECT json_agg(version || ':' || mainworks_version ORDER BY version) FROM mainworks_schema),
  'digest', obj_description(to_regclass('mainworks_schema'),'pg_class')) AS state`)).rows[0].state;
const objects = ({ tables, columns, functions, triggers }: Snapshot) => ({ tables, columns, functions, triggers });

test('unit:schema-generation-guard-pinned — GY-5427\'s and GY-5504\'s work index definition is the generation after GY-5439\'s: a release starts over a database their definitions migrated under the older number without re-running any DDL, and that older release then refuses it', async () => {
  const previous = schemaGenerations.indexOf(gy5439);
  assert.ok(previous > 0, 'GY-5439\'s generation is recorded');
  assert.equal(schemaGenerations.indexOf(gy5504), previous + 1, 'GY-5427\'s and GY-5504\'s definitions are recorded as the generation after GY-5439\'s');

  const current = currentSchemaCode();
  // A release carrying this code's definitions under GY-5439's number, as the release before the fix did:
  // it left an install's database at generation 65 with GY-5427's and GY-5504's definitions recorded under it.
  const served: SchemaCode = { ...current, generation: previous, release: '9.9.9' };
  const store = await withDatabase('schema-generation-guard-pinned');
  try {
    await runStartupMigration(store.pool, { code: served });
    const before = await snapshot(store);
    assert.deepEqual(before.generations, [`${previous}:9.9.9`]);

    // The fixed release starts over that database, as the server does: it records its generation, and no table's DDL runs.
    await store.init();
    assert.equal(await store.schema(), current.generation);
    const after = await snapshot(store);
    assert.deepEqual(objects(after), objects(before), 'no table\'s DDL ran: every function and trigger is still the row the served release wrote');
    assert.deepEqual(after.generations, [`${previous}:9.9.9`, `${current.generation}:${current.release}`]);

    // Its next start changes nothing at all.
    await store.init();
    assert.deepEqual(await snapshot(store), after, 'the release that migrated it starts again without re-running its DDL');

    // The release it replaced refuses before any statement runs, naming both generations, both releases and the generation to restore to.
    await assert.rejects(runStartupMigration(store.pool, { code: served }), (error: Error) => {
      assert.match(error.message, new RegExp(`generation ${current.generation} \\(migrated by Mainworks ${current.release.replace(/\./g, '\\.')}\\) is newer than this release supports \\(generation ${previous}, Mainworks 9\\.9\\.9\\)`));
      assert.match(error.message, new RegExp(`startup refuses instead of re-applying its older table definitions — upgrade to Mainworks ${current.release.replace(/\./g, '\\.')} or newer, or restore a backup taken at generation ${previous} or earlier$`));
      return true;
    });
    assert.deepEqual(await snapshot(store), after, 'the refused release changed nothing');
  } finally { await store.close(); }
});

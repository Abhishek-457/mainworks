import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { databaseUrl as createDatabaseUrl } from './helpers/postgres.js';
import { main } from '../src/server/main.js';
import { Engine } from '../src/engine.js';
import { Store } from '../src/store.js';
import { workFixture } from './helpers/work-fixture.js';

/**
 * GY-5346: after a deploy, compactLedger (49.5 s) and vacuumEvents (11.9 s) ran as steps of the
 * reconciliation tick, so no tick finished for a minute and the dashboard showed 'Reconnecting...'.
 * Here the real server starts on an expired backlog whose deletes cost 3 ms a row, so its compaction
 * round takes many seconds; reconciliation must keep ticking while that round is still running.
 */
test('integration:compaction-off-reconciliation-tick — reconciliation keeps ticking while the server compacts a multi-second backlog', { timeout: 180_000 }, async t => {
  process.env.DATABASE_URL = await createDatabaseUrl('compaction-off-tick');
  process.env.MAINWORKS_PRINCIPALS = JSON.stringify([{ id: 'admin', role: 'admin', token: 'a'.repeat(32) }]);
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  process.env.GITHUB_CI_APP_IDS = '15368';

  const store = new Store(process.env.DATABASE_URL);
  t.after(() => store.close());
  await store.init();
  for (let i = 0; i < 25; i++) {
    const id = randomUUID();
    const doc = workFixture({ id, key: `GY-CT${i}` });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES($1,$2)', [id, JSON.stringify(doc)]);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at) VALUES($1,'fixture','create',$2, now() - interval '30 days')`, [id, JSON.stringify({ work: doc })]);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
      SELECT $1, 'fixture', 'github.observed', jsonb_build_object('work', jsonb_set($2::jsonb, '{revision}', to_jsonb(g + 1))), now() - interval '20 days' + g * interval '1 second'
      FROM generate_series(1, 100) g`, [id, JSON.stringify(doc)]);
    await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload) VALUES($1,'fixture','github.observed',$2)`, [id, JSON.stringify({ work: { ...doc, revision: 200 } })]);
  }
  // 2,500 expired rows at 3 ms each: the round runs for well over ten seconds.
  await store.pool.query(`CREATE FUNCTION slow_events_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.003); RETURN OLD; END $$;
    CREATE TRIGGER slow_events_delete BEFORE DELETE ON events FOR EACH ROW EXECUTE FUNCTION slow_events_delete();`);

  // Count the tick's reconcile passes; the real reconcile still runs.
  let reconciles = 0;
  const reconcile = Engine.prototype.reconcile;
  Engine.prototype.reconcile = function (this: Engine, ...args: Parameters<typeof reconcile>) { reconciles++; return reconcile.apply(this, args); };
  t.after(() => { Engine.prototype.reconcile = reconcile; });

  const instance = await main({ port: 0 });
  t.after(() => instance.close());

  // Wait until the round is deleting rows.
  const deleting = async () => Number((await store.pool.query(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query ILIKE '%DELETE FROM events%' AND pid <> pg_backend_pid()`)).rows[0].count) > 0;
  const started = Date.now();
  while (!(await deleting())) {
    assert.ok(Date.now() - started < 60_000, 'the server started a compaction round');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const atStart = reconciles;
  // Six seconds is three tick intervals; the round is still running when they have passed.
  await new Promise(resolve => setTimeout(resolve, 6_000));
  const during = reconciles - atStart;
  assert.ok(during >= 2, `reconciliation ran ${during} times while compaction ran; it must not wait for the round`);
  // The round is still deleting after those six seconds, so every tick counted ran during it.
  const after = Date.now();
  while (!(await deleting())) {
    assert.ok(Date.now() - after < 2_000, 'the compaction round was still running after the six seconds');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const remaining = Number((await store.pool.query(`SELECT count(*) FROM events WHERE kind = 'github.observed' AND created_at < now() - interval '7 days'`)).rows[0].count);
  assert.ok(remaining < 2_500, `the round removed expired rows (${remaining} of 2,500 remain)`);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { databaseUrl } from './helpers/postgres.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { emptyDispatchCursor, readDispatchCursor, writeDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { runCycle } from '../src/daemon/cycle.js';
import { dispatchEffectsFixture } from './helpers/dispatch-fixture.js';
import { listen } from './helpers/http-server.js';
import { api } from './helpers/api.js';
import { loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';

test('loop-state-dispatch-concurrent: two writers of the dispatch cursor get a conflict and a retry, never a 500 (GY-3366)', async t => {
  const dbUrl = await databaseUrl('loop_state_dispatch_race', { migrated: true });
  // A loaded host's wait outlives the server's own timeout (the pool's 60 s statement timeout in
  // production). The database's lock_timeout stands in for it so the race needs milliseconds, not a minute.
  const admin = new pg.Client({ connectionString: dbUrl }); await admin.connect();
  try { await admin.query(`ALTER DATABASE "${new URL(dbUrl).pathname.slice(1)}" SET lock_timeout = '50ms'`); } finally { await admin.end(); }
  const served = new Store(dbUrl); await served.init();
  const token = 'fixture-coordinator-token'.padEnd(40, 'x');
  const onConflict: (() => void)[] = [];
  const httpServer = server(new Engine(served, 120, 'owner/project'), [{ id: 'fixture-loop', role: 'coordinator', token }]);
  httpServer.on('request', (_req, res) => {
    res.on('finish', () => { if (res.statusCode === 409) onConflict.shift()?.(); });
  });
  const { url, close } = await listen(httpServer);
  t.after(async () => { await close(); await served.close(); });
  const { config } = await loopConfigWithToken('loop-state-race', { url, cliPath: '/bin/mainworks', githubAppId: 1, masterAgentName: 'gmp' }, token);
  const cursor = (ticks: number) => ({ ...emptyDispatchCursor(config), ticks });
  await writeDispatchCursor(config, cursor(1));
  const scope = (await served.pool.query(`SELECT scope FROM loop_state WHERE kind='dispatch'`)).rows[0].scope;

  /** The other writer — the old loop still running beside a restarted one — mid-way through persisting its cursor. */
  const otherWriter = async (ticks: number) => {
    const db = new pg.Client({ connectionString: dbUrl }); await db.connect();
    await db.query('BEGIN');
    await db.query(`UPDATE loop_state SET data=$2 WHERE scope=$1 AND kind='dispatch'`, [scope, JSON.stringify(cursor(ticks))]);
    let committed: Promise<void> | undefined;
    const commit = () => committed ??= db.query('COMMIT').then(() => undefined).finally(() => db.end());
    /** Release the row lock as soon as the server answers a 409 conflict so the client's retry lands cleanly. */
    const commitOnConflict = () => {
      let conflicted = false;
      let finish!: () => void;
      const waiter = () => { conflicted = true; finish(); };
      onConflict.push(waiter);
      const done = new Promise<void>(resolve => { finish = resolve; }).then(() => commit());
      const release = () => {
        const index = onConflict.indexOf(waiter);
        if (index >= 0) onConflict.splice(index, 1);
        finish();
        return done;
      };
      return { done, release, wasConflicted: () => conflicted };
    };
    return { commit, commitOnConflict };
  };
  const stored = async () => Number((await served.pool.query(`SELECT data->>'ticks' AS ticks FROM loop_state WHERE kind='dispatch'`)).rows[0].ticks);

  // The loser of the race is answered with a conflict, not a 500.
  const first = await otherWriter(5);
  const raw = await api(url, token, `loop-state/${scope}/dispatch`, { body: { records: [cursor(6)] } });
  assert.equal(raw.status, 409, `the losing writer is answered with a conflict: ${raw.status} ${JSON.stringify(raw.body)}`);
  await first.commit();

  // The loop's own client retries the conflict, so its later cursor lands after the other writer's.
  const second = await otherWriter(7);
  const secondCommit = second.commitOnConflict();
  try {
    await writeDispatchCursor(config, cursor(8));
  } finally {
    await secondCommit.release();
  }
  assert.equal(secondCommit.wasConflicted(), true, 'the client hit a 409 conflict before retrying');
  assert.equal(await stored(), 8, 'the stored cursor is the later write');

  // A loop cycle whose dispatch step persists while the other writer holds the cursor completes that step.
  const effects = dispatchEffectsFixture({
    credentials: async () => ({}),
    launchReview: async () => { throw new Error('nothing to review'); }, launchProducer: async () => { throw new Error('nothing to prove'); },
    persist: value => writeDispatchCursor(config, value),
  });
  const state = loopState(config);
  let thirdConflicted = false;
  const daemon = loopEffects({
    snapshot: effects.snapshot,
    dispatchTick: async () => {
      const read = await readDispatchCursor('/unused', config);
      const third = await otherWriter(read.ticks + 5);
      const thirdCommit = third.commitOnConflict();
      try {
        return await runDispatchTick(config, read, effects);
      } finally {
        await thirdCommit.release();
        thirdConflicted = thirdCommit.wasConflicted();
      }
    },
  });
  await runCycle(config, state, daemon, Date.now, undefined, () => {});
  assert.equal(thirdConflicted, true, 'the dispatch tick hit a 409 conflict before retrying');
  assert.equal(state.stepFailures.dispatch, undefined, `the dispatch step completed: ${JSON.stringify(state.stepFailures.dispatch)}`);
  assert.equal(await stored(), 9, 'the cycle\'s tick cursor, written after the other writer, is stored');
});

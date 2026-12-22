import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { server } from '../src/server/index.js';
import { queryCaller } from '../src/store/slow-queries.js';
import { listen } from './helpers/http-server.js';
import { api, apiOk } from './helpers/api.js';
import { pipelineWorld, coordinatorToken } from './helpers/pipeline-world.js';
import { explainAnalyzeBuffers } from './helpers/query-plan.js';
import { withDatabase } from './helpers/postgres.js';
import { bulkSeedWork } from './helpers/bulk-work.js';
import type { Work } from '../src/model.js';
import { Engine } from '../src/engine.js';
import { assembleServices, authenticate, humanSignIn, mintWorkerIdentity, mintReporterIdentity, mintCaretakerIdentity, signInSessionTtlMs } from '../src/server/auth.js';

const owner = { id: 'owner', role: 'admin', sessionKind: 'human' } as const;

test('integration:authenticate-one-query — issued, rotated, revoked and unknown bearers take at most one database query', async t => {
  const store = await withDatabase('authenticate-one-query', { migrated: true });
  try {
    await store.init();
    const engine = new Engine(store, 120, 'owner/project');
    const credentials = [{ ...owner, token: 'configured-owner' }];
    let now = Date.now();
    const options = { clock: () => now };
    const services = assembleServices(engine, credentials, options);
    const http = await listen(server(engine, credentials, options));
    t.after(() => http.close());
    const signIn = humanSignIn(services);
    const human = await signIn.redeem(signIn.issue(owner, true).code);
    const worker = await mintWorkerIdentity(services, owner, 'worker');
    const reporter = await mintReporterIdentity(services, owner, 'reporter');
    const caretaker = await mintCaretakerIdentity(services, owner);
    const operatorToken = 'operator-token-for-test-12345678901234567890';
    await services.operatorAgents.setup(owner, { id: 'operator', displayName: 'Operator', capabilities: [], scope: { repositories: ['owner/project'] }, token: operatorToken, reason: 'Test issuance' }, 'setup');
    let queries = 0;
    for (const pool of [store.pool, store.leasePool]) {
      const query = pool.query.bind(pool);
      pool.query = ((...args: any[]) => { if (!queryCaller.getStore()) queries++; return (query as any)(...args); }) as typeof pool.query;
    }
    async function check(token: string, id: string | null, lease = false) {
      queries = 0;
      if (id) assert.equal((await authenticate(services, `Bearer ${token}`, 'owner/project', lease ? 'POST' : 'GET', lease ? '/api/work/GY-1/heartbeat' : '/api/status')).id, id);
      else await assert.rejects(authenticate(services, `Bearer ${token}`, 'owner/project'), { status: 401 });
      assert.ok(queries <= 1, `${token.split('_')[0]} authentication used ${queries} queries`);
      queries = 0;
      const response = await api(http.url, token, 'status', { headers: { 'x-forwarded-for': '192.0.2.1' } });
      assert.equal(response.status, id ? 200 : 401);
      assert.ok(queries <= 1, `HTTP authentication used ${queries} queries`);
    }
    for (const [token, id] of [['configured-owner', 'owner'], [human.token, 'owner'], [worker.token, 'worker'], [reporter.token, 'reporter'], [caretaker.token, 'caretaker'], [operatorToken, 'operator']] as const) await check(token, id);
    await check(worker.token, 'worker', true);
    await check('unknown-token', null);
    await signIn.signOut(human.token); await check(human.token, null);
    const replacement = await mintWorkerIdentity(services, owner, 'worker');
    await check(worker.token, null); await check(replacement.token, 'worker');
    const rotated = 'rotated-operator-token-12345678901234567890';
    await services.operatorAgents.rotate(owner, 'operator', { token: rotated, transitionSeconds: 0, reason: 'Rotate' }, 'rotate');
    await check(operatorToken, null); await check(rotated, 'operator');
    await services.operatorAgents.revoke(owner, 'operator', { reason: 'Revoke' }, 'revoke');
    await check(rotated, null);
    const expiring = await signIn.redeem(signIn.issue(owner, true).code);
    now += signInSessionTtlMs; await check(expiring.token, null);
    const nextReporter = await mintReporterIdentity(services, owner, 'reporter');
    await check(reporter.token, null); await check(nextReporter.token, 'reporter');
    const nextCaretaker = await mintCaretakerIdentity(services, owner);
    await check(caretaker.token, null); await check(nextCaretaker.token, 'caretaker');
    await check('', null);
    for (const prefix of ['gyh_', 'gyw_', 'gyr_', 'gyk_']) await check(`${prefix}unknown`, null);
  } finally { await store.close(); }
});


test('integration:authenticate-one-query — review bearers use the indexed HTTP path and replacement and verdict revoke them immediately', async t => {
  const world = await pipelineWorld('authenticate-review');
  try {
    const item = await world.submit('Review authentication', { Dockerfile: 'FROM scratch\n' }, { unreviewed: true });
    const token = () => randomBytes(32).toString('hex');
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const launch = async (bearer: string, extra = {}) => apiOk(world.url, coordinatorToken, `work/${item.id}/review-launch`, { body: {
      reviewer: 'independent-reviewer', head: item.candidate!.sha, baseTip: item.candidate!.baseSha,
      tokenHash: hash(bearer), expiresAt: new Date(Date.now() + 60_000).toISOString(), ...extra,
    } });
    let queries = 0, launchSql = '';
    const query = world.store.pool.query.bind(world.store.pool);
    world.store.pool.query = ((...args: any[]) => {
      if (!queryCaller.getStore()) queries++;
      if (typeof args[0] === 'string') {
        const start = args[0].indexOf('SELECT launch FROM work_items');
        if (start >= 0) { const end = args[0].indexOf(') launches', start); launchSql = args[0].slice(start, end < 0 ? undefined : end); }
      }
      return (query as any)(...args);
    }) as typeof world.store.pool.query;
    const check = async (bearer: string, status: number) => {
      queries = 0;
      const response = await api(world.url, bearer, 'status');
      assert.equal(response.status, status, JSON.stringify(response.body));
      assert.equal(queries, 1, 'one authentication query at the real HTTP entrypoint');
    };
    const first = token(); await launch(first); await check(first, 200);
    const next = token(); await launch(next); await check(first, 401); await check(next, 200);
    const product = token(); await launch(product, { product: true }); await check(next, 200); await check(product, 200);
    const wrong = await api(world.url, next, `work/${item.id}/review-verdict`, { body: { token: next, sha: 'f'.repeat(40), event: 'APPROVE', body: 'Wrong head' } });
    assert.equal(wrong.status, 409); await check(next, 200);
    await apiOk(world.url, next, `work/${item.id}/review-verdict`, { body: { token: next, sha: item.candidate!.sha, event: 'APPROVE', body: 'AC-1 met. AC-2 met.' } });
    await check(next, 401); await check(product, 200);
    const expired = token(); await launch(expired, { expiresAt: new Date(Date.now() - 1000).toISOString() }); await check(expired, 401);
    // One real create supplies the document; a bulk write of the same rows seeds the fleet the fallback must not read to reject an unrelated token.
    const template = await world.engine.execute(owner, 'create', null, {
      type: 'chore', title: 'Authentication load template', description: 'Fixture work',
      criteria: [{ id: 'AC-1', text: 'Fixture work', proofs: ['unit:declared', 'e2e:fixture'] }],
    }, randomUUID()) as Work;
    assert.equal(await bulkSeedWork(world.store.pool, template, 1000, i => ({ title: `Authentication load ${i}`, description: randomBytes(4096).toString('hex') })), 1000);
    assert.equal(Number((await world.store.pool.query(`SELECT count(*) FROM work_index i JOIN events e ON e.work_id = i.id AND e.kind = 'create' WHERE i.key LIKE 'GY-%' AND i.stage = 'backlog'`)).rows[0].count), 1001);
    await world.store.pool.query('ANALYZE work_items');
    await check(token(), 401);
    assert.ok(launchSql);
    const plan = await explainAnalyzeBuffers(world.store.pool, launchSql, [hash('unknown')]);
    assert.ok(plan.indexes.includes('work_review_token_hashes'), plan.summary);
    assert.equal(plan.rowsScanned('work_items'), 0, plan.summary);
    await check(token(), 401);
    // Compare the former scan with the indexed query against the same real-write workload.
    const oldSql = launchSql.replace(/\(jsonb_path_query_array\(document, '\$\.reviewLaunches\.\*\.tokenHash'\) \|\| jsonb_path_query_array\(document, '\$\.reviewLaunch\.tokenHash'\)\) @> to_jsonb\(ARRAY\[\$1::text\]\)\s+AND /, '');
    assert.notEqual(oldSql, launchSql);
    const ms = async (sql: string) => { const start = performance.now(); await world.store.pool.query(sql, [hash('unknown')]); return performance.now() - start; };
    t.diagnostic(`1000 seeded items: old review-token scan ${(await ms(oldSql)).toFixed(2)} ms; indexed lookup ${(await ms(launchSql)).toFixed(2)} ms; ${plan.summary}`);
    for (let round = 0; round < 5; round++) {
      const responses = await Promise.all([
        world.engine.reconcileTick(),
        api(world.url, coordinatorToken, 'status'), api(world.url, coordinatorToken, 'board'),
        api(world.url, coordinatorToken, 'work-snapshot?since='), api(world.url, token(), 'status'),
      ]);
      for (const response of responses.slice(1, 4)) assert.equal((response as any).status, 200);
      assert.equal((responses[4] as any).status, 401);
    }
  } finally { await world.close(); }
});

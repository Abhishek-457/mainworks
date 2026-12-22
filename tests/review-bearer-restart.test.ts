import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { databaseUrl } from './helpers/postgres.js';
import { Store } from '../src/store.js';
import type { Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';
import { api } from './helpers/api.js';

const H = 'a'.repeat(40), B = 'b'.repeat(40), M = 'c'.repeat(40);
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const fresh = () => randomBytes(32).toString('hex');
const now = () => new Date().toISOString();
const expiresAt = () => new Date(Date.now() + 3_600_000).toISOString();
function item(key: string): Work {
  const candidate = { sha: H, baseSha: B, pr: 7, branch: 'mainworks/gy-7-1', author: 'implementer' };
  return workFixture({ id: randomUUID(), key, priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }],
    stage: 'review', revision: 3, createdAt: now(), updatedAt: now(), stageEnteredAt: now(), epoch: 1, candidate, submission: { epoch: 1, pr: 7 }, gates: [], implementers: ['implementer'],
    observation: { source: 'control-plane', at: now(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
      files: ['src/example.ts'], baseTip: B, baseTipContained: true } as never,
  });
}

test('integration:review-bearer-restart — original launch bearers survive a real server process restart and retain only their original authority', async () => {
  let store: Store | undefined, child: ChildProcess | undefined, url = '';
  const database = await databaseUrl('review-bearer-restart');
  async function start() {
    child = fork(new URL('./helpers/review-restart-server.ts', import.meta.url), [database], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const [ready] = await once(child, 'message'); url = ready.url; return ready.pid as number;
  }
  async function stop() { const exited = once(child!, 'exit'); child!.send('stop'); await exited; child = undefined; }
  const post = (token: string, path: string, body: unknown) => api(url, token, `work/${path}`, { body });
  const read = async (work: Work) => (await store!.pool.query('SELECT document FROM work_items WHERE id=$1', [work.id])).rows[0].document as Work;
  const put = async (work: Work) => store!.pool.query('INSERT INTO work_items(id,document) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET document=$2', [work.id, JSON.stringify(work)]);
  const launch = (token: string, extra = {}) => ({ reviewer: 'reviewer', head: H, baseTip: B, tokenHash: hash(token), expiresAt: expiresAt(), ...extra });
  const verdict = (token: string, sha = H) => ({ token, sha, event: 'APPROVE', body: 'AC-1 met.' });
  try {
    store = new Store(database); await store.init();
    const firstPid = await start();
    const ordinary = item('GY-1'), delivered = item('GY-2'), unclaimed = item('GY-3');
    const retiredToken = fresh();
    Object.assign(unclaimed, { specCheckLaunch: { id: 'retired-launch', reviewer: 'checker', tokenHash: hash(retiredToken), expiresAt: expiresAt(), policyRevision: 1 } });
    delivered.stage = 'done'; delivered.delivery = { mergeSha: M, mergedAt: now(), authorizationRevision: 1 }; delivered.postMergeReview = 'owed';
    for (const work of [ordinary, delivered, unclaimed]) await put(work);
    const ordinaryToken = fresh(), deliveredToken = fresh();
    assert.equal((await post('restart-test-master', `${ordinary.id}/review-launch`, launch(ordinaryToken))).status, 200);
    assert.equal((await post('restart-test-master', `${delivered.id}/review-launch`, launch(deliveredToken, { head: M, postMerge: true }))).status, 200);
    await stop(); assert.notEqual(await start(), firstPid, 'HTTP server is a new OS process using the same real Postgres');
    assert.equal((await post(retiredToken, `${ordinary.id}/review-verdict`, verdict(retiredToken))).status, 401, 'legacy checker bearers no longer authenticate');
    assert.equal((await post(ordinaryToken, `${ordinary.id}/review-verdict`, verdict(ordinaryToken, M))).status, 409, 'restart recovered authentication; the wrong head still fails');
    assert.equal((await post(ordinaryToken, `${ordinary.id}/review-verdict`, verdict(fresh()))).status, 403, 'body token must match');
    assert.equal((await post(ordinaryToken, `${delivered.id}/review-verdict`, verdict(ordinaryToken, M))).status, 403, 'a bearer cannot post to a different launch');
    assert.equal((await post('restart-test-worker', `${ordinary.id}/review-launch`, launch(fresh()))).status, 403, 'workers cannot issue trusted launch credentials');
    assert.equal((await post(ordinaryToken, `${unclaimed.id}/claim`, {})).status, 403, 'review token grants no worker authority');
    const approved = await post(ordinaryToken, `${ordinary.id}/review-verdict`, verdict(ordinaryToken));
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal((await post(deliveredToken, `${delivered.id}/review-verdict`, verdict(deliveredToken, M))).status, 200);
    assert.equal((await read(delivered)).postMergeReview, 'reviewed');
    assert.equal((await read(delivered)).stage, 'done', 'a delivered item is never reopened');
    assert.deepEqual((await read(ordinary)).observation!.reviews.map(r => [r.reviewer, r.sha, r.state]), [['reviewer', H, 'APPROVED']]);
    assert.equal((await store.pool.query("SELECT count(*) FROM events WHERE work_id=$1 AND kind='review.verdict'", [ordinary.id])).rows[0].count, '1');
    await stop(); await start();
    for (const [work, token] of [[ordinary, ordinaryToken], [delivered, deliveredToken]] as const)
      assert.equal((await post(token, `${work.id}/review-verdict`, verdict(token))).status, 401, 'spent tokens stay spent after another restart');

    // Expiry, replacement and revocation are authoritative launch facts, not a process cache.
    for (const kind of ['expired', 'replaced', 'revoked', 'implemented', 'requested'] as const) {
      const work = item(`GY-${kind}`); await put(work); const token = fresh();
      assert.equal((await post('restart-test-master', `${work.id}/review-launch`, launch(token, { ...(kind === 'expired' ? { expiresAt: new Date(Date.now() - 1000).toISOString() } : {}), ...(kind === 'implemented' ? { reviewer: 'implementer' } : {}), ...(kind === 'requested' ? { reviewer: 'master' } : {}) }))).status, 200);
      if (kind === 'replaced') assert.equal((await post('restart-test-master', `${work.id}/review-launch`, launch(fresh()))).status, 200);
      if (kind === 'revoked') { const revoked = await read(work); revoked.reviewLaunch = null; revoked.reviewLaunches = null; await put(revoked); }
      await stop(); await start();
      const response = await post(token, `${work.id}/review-verdict`, verdict(token));
      assert.equal(response.status, ['implemented', 'requested'].includes(kind) ? 403 : 401, `${kind}: ${JSON.stringify(response.body)}`);
      const stored = await read(work); assert.equal(stored.observation!.reviews.length, 0);
      if (kind === 'implemented' || kind === 'requested') {
        assert.ok(stored.reviewLaunch!.refused);
        assert.equal((await post(token, `${work.id}/review-verdict`, verdict(token))).status, 401, 'refusal revokes the bearer immediately');
      }
    }
    assert.equal((await post(fresh(), `${ordinary.id}/review-verdict`, verdict(fresh()))).status, 401);
  } finally { if (child) await stop(); if (store) await store.close();  }
});

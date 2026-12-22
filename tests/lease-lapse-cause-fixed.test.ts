import { listen } from './helpers/http-server.js';
import { api } from './helpers/api.js';
// GY-5083: the 8 lease-lapsed attempts in the 6 h before filing (GY-5065/2, GY-5069/1, GY-5071/1,
// GY-5072/2, GY-5074/1, GY-5078/1, GY-5080/1, GY-5081/1 on build-host) all lost renewals with
// 'fetch failed' / timeout / 5xx in one cluster around 13:29Z. The supervisor's 5-minute
// unreachable retry outlasted restoreDowntimeLease's 30 s post-stall expiry window, so the live
// Builder either let the lease expire unnamed or was refused after the lease lapsed. Fix: restore
// a lease that expired within the same 5-minute downtime window the supervisor retries, and when
// unreachable retries are exhausted end the attempt with that cause recorded (no strike).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { gitRepo } from './helpers/git-repo.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { renewalUnreachableRetryMs, supervise, unreachableRenewalFailure } from '../src/session-watch.js';
import { downtimeRenewalWindowMs } from '../src/engine/leases.js';
import type { Principal, Work } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

type Credential = Principal & { token: string };
const operator: Credential = { id: 'human-operator', role: 'admin', sessionKind: 'human', token: 'op-token-'.padEnd(40, 'x') };
const worker: Credential = { id: 'builder-a', role: 'worker', sessionKind: 'ai', token: 'wa-token-'.padEnd(40, 'x') };

test('unit:lease-lapse-cause-fixed — AbortSignal timeout and unanswered renewals count as unreachable', () => {
  assert.equal(unreachableRenewalFailure(new TypeError('fetch failed')), true);
  assert.equal(unreachableRenewalFailure(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), true);
  assert.equal(unreachableRenewalFailure(Object.assign(new Error('Lease renewal went unanswered past its attempt bound'), { name: 'TimeoutError', unanswered: true })), true);
  assert.equal(unreachableRenewalFailure(Object.assign(new Error('Service unavailable'), { status: 503 })), true);
  assert.equal(unreachableRenewalFailure(Object.assign(new Error('Lease missing'), { status: 409, confirmedRefusal: true })), false);
});

test('unit:lease-lapse-cause-fixed — control plane unreachable longer than the renewal retry window ends the attempt with that cause recorded and no strike', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('lease-lapse-unreachable-window');
  const marker = join(dir, 'alive');
  await writeFile(marker, 'running');
  const causes: string[] = [];
  let calls = 0;
  const renew = async () => {
    calls++;
    // One grant so the builder starts; then the plane stays down past the retry window.
    if (calls === 1) {
      return { updatedAt: new Date().toISOString(), lease: { epoch: 1, expiresAt: new Date(Date.now() + 2_000).toISOString() } };
    }
    throw new TypeError('fetch failed');
  };
  const code = await supervise(
    process.execPath,
    ['-e', `const fs=require('node:fs'); const m=${JSON.stringify(marker)}; setInterval(()=>{ if(!fs.existsSync(m)) process.exit(0); }, 20);`],
    1,
    renew,
    {
      intervalMs: 50,
      graceMs: 50,
      retryMs: 20,
      retryMaxMs: 40,
      safetyMarginMs: 100,
      unreachableRetryMs: 300,
      session: { surrender: async cause => { causes.push(cause); } },
    },
  );
  assert.equal(code, 1, 'the supervisor stops the live Builder once unreachable retries are exhausted');
  assert.ok(causes.some(cause => /control plane was unreachable|fetch failed/i.test(cause)), `attempt ends with the unreachable cause recorded, got ${JSON.stringify(causes)}`);
  assert.equal(causes.length, 1, 'one surrender: no strike/capacity exhaustion, just the recorded host fault');
});

test('unit:lease-lapse-cause-fixed — a lease that expires after a short restart is restored within the supervisor retry window (not only 30s)', { timeout: 60_000 }, async () => {
  assert.equal(downtimeRenewalWindowMs, renewalUnreachableRetryMs, 'server restore window matches the supervisor unreachable retry');
  const store = await withDatabase('lease-lapse-restore-window');
  await store.init();
  try {
    const engine = new Engine(store, 60, 'owner/project');
    engine.principals = [operator, worker];
    let work = await engine.execute(operator, 'create', null, {
      title: 'Restore after short restart', type: 'bug',
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:lease-lapse-cause-fixed', 'e2e:create-work-item'] }],
    }, randomUUID());
    work = await engine.execute(operator, 'ready', work.id, {}, randomUUID());
    work = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
    const epoch = work.epoch;
    // Plane down > planeStallMs so a plane.stall row is written. Lease expires 50s after the stall
    // ends — outside the old 30s post-stall window, inside the 5-minute supervisor retry window.
    const now = ((await store.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date).getTime();
    await engine.recordPlaneLiveness(new Date(now - 180_000));
    await engine.recordPlaneLiveness(new Date(now - 90_000));
    await store.pool.query(
      `UPDATE work_items SET document = jsonb_set(document, '{lease,expiresAt}', to_jsonb($1::text)) WHERE id=$2`,
      [new Date(now - 40_000).toISOString(), work.id],
    );
    const restored = await engine.execute(worker, 'heartbeat', work.id, { epoch }, randomUUID());
    assert.equal(restored.lease?.owner, worker.id, 'live Builder keeps its lease after a short restart');
    assert.equal(restored.lease?.epoch, epoch);
    assert.equal(restored.pipeline?.attempts.at(-1)?.end, null, 'no expired attempt / no strike');
  } finally {
    await store.close();
  }
});

test('unit:lease-lapse-cause-fixed — mid-session fetch failed through a restart longer than the lease keeps the same epoch (entrypoint)', { timeout: 90_000 }, async () => {
  const { root: dir, git } = await gitRepo({ label: 'lease-lapse-cause-entry', files: {} });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('commit', '--allow-empty', '--quiet', '-m', 'builder work');
  const head = git('rev-parse', 'HEAD');
  const submitMarker = join(dir, 'submit-now');
  const store = await withDatabase('lease-lapse-cause-entry');
  await store.init();

  let engine = new Engine(store, 2, 'owner/project');
  engine.principals = [operator, worker];
  engine.gitRunner = gitRunnerFor(dir);
  let stopBeat = await engine.startPlaneBeat(500);
  let http: Server | undefined = server(engine, [operator, worker]);
  let { port, close } = await listen(http);
  const base = `http://127.0.0.1:${port}`;

  async function postJson(path: string, body: unknown) {
    const { status, body: parsed } = await api(base, worker.token!, path, { method: 'POST', body, signal: AbortSignal.timeout(10_000) });
    if (status < 200 || status >= 300) {
      throw Object.assign(new Error(JSON.stringify(parsed)), {
        status,
        confirmedRefusal: status >= 400 && status < 500 && status !== 408 && status !== 429,
      });
    }
    return parsed;
  }

  try {
    let work = await engine.execute(operator, 'create', null, {
      title: 'Fetch failed through restart', type: 'bug',
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:lease-lapse-cause-fixed', 'e2e:create-work-item'] }],
    }, randomUUID());
    work = await engine.execute(operator, 'ready', work.id, {}, randomUUID());
    work = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
    const epoch = work.epoch;
    work = await engine.execute(worker, 'workspace', work.id, {
      epoch, host: 'test-host', path: dir, branch: `mainworks/${work.key.toLowerCase()}-${epoch}`,
    }, randomUUID());

    const builderScript = `
      const fs = require('node:fs');
      const { randomUUID } = require('node:crypto');
      const timer = setInterval(async () => {
        if (!fs.existsSync(${JSON.stringify(submitMarker)})) return;
        clearInterval(timer);
        const res = await fetch(${JSON.stringify(`${base}/api/work/${work.id}/submit`)}, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + ${JSON.stringify(worker.token)}, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
          body: JSON.stringify({ epoch: ${epoch}, head: ${JSON.stringify(head)} }),
        });
        if (!res.ok) { console.error(await res.text()); process.exit(2); }
        process.exit(0);
      }, 100);
    `;

    let settled = false;
    let renewals = 0;
    const supervising = supervise(
      process.execPath,
      ['-e', builderScript],
      epoch,
      async () => {
        const result = await postJson(`work/${work.id}/heartbeat`, { epoch });
        renewals++;
        return result;
      },
      { intervalMs: 400, retryMs: 100, retryMaxMs: 200, graceMs: 200, unreachableRetryMs: 15_000, session: {} },
    );
    void supervising.then(() => { settled = true; }, () => { settled = true; });

    await until(() => renewals >= 1 || settled, 'initial renewal lands', 10_000, 50);
    assert.equal(settled, false, 'builder is running before downtime');

    // Stop past lease expiry (2s lease × several), inside the 15s unreachable retry; restart after.
    stopBeat();
    await close();
    http = undefined;
    await delay(5_000);
    assert.equal(settled, false, 'builder kept working through fetch-failed downtime past lease expiry');

    engine = new Engine(store, 2, 'owner/project');
    engine.principals = [operator, worker];
    engine.gitRunner = gitRunnerFor(dir);
    stopBeat = await engine.startPlaneBeat(500);
    http = server(engine, [operator, worker]);
    ({ close } = await listen(http, port));

    const before = renewals;
    await until(() => renewals > before || settled, 'renewal recovers after restart', 20_000, 100);
    assert.equal(settled, false, 'builder still live after restore');

    await writeFile(submitMarker, 'go');
    assert.equal(await supervising, 0, 'supervised builder submitted on the same epoch');

    const finalWork: Work = (await store.list()).find(item => item.id === work.id)!;
    assert.equal(finalWork.submission?.epoch, epoch);
    assert.equal(finalWork.pipeline?.attempts.length, 1, 'no strike: same attempt, no replacement claim');
    assert.equal(finalWork.pipeline?.attempts[0]?.end, 'submitted');
  } finally {
    stopBeat();
    if (http) await close();
    await store.close();
  }
});

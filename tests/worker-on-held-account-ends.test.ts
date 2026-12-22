// GY-5494: a Builder session whose account the registry read exhausted, broken or signed out after the
// session started kept its lease and Builder slot until the 20-minute no-change bound (or longer, while
// its worktree reading moved), so new launches were refused for want of a slot. The loop now ends it at
// once, keeps its work for the successor and releases the lease; a session on a healthy account runs on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { apiOk } from './helpers/api.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import type { AgentRegistry } from '../src/model/registry.js';
import { accountSchema, modelSchema, roleSchema, runtimeSchema } from '../src/model-boundary/registry.js';
import type { Principal, Work } from '../src/model.js';
import { quotaEnded } from '../src/model/capacity.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const repository = 'owner/held-account-ends';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const workerA: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const workerB: Principal = { id: 'worker-b', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, coordinator, workerA, workerB].map(principal => ({ ...principal, token: `${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

let store: Store, url: string;
const ok = (principal: Principal, method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, token(principal), path, { method, body });
const reload = async (id: string) => (await store.list()).find(item => item.id === id)!;

useTestStore('worker-on-held-account-ends', { leaseSeconds: 40_000, repository, credentials }, ctx => { ({ store, url } = ctx); });

test('unit:sre-fault-pinned — a Builder session whose account turns exhausted is ended at once and its lease released, while one on a healthy account runs on', async () => {
  const minute = 60_000;
  const claim = async (worker: Principal, title: string, pane: string, run: string) => {
    const filed = await ok(operator, 'POST', 'work', { why: 'w', simplest: 's', title, type: 'chore', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:sre-fault-pinned', 'e2e:fixture'] }] }) as Work;
    await ok(operator, 'POST', `work/${filed.id}/ready`, {});
    const claimed = await ok(worker, 'POST', `work/${filed.id}/claim`, {}) as Work;
    await ok(worker, 'POST', `work/${filed.id}/workspace`, { epoch: claimed.epoch, host: 'loop-host', path: `/srv/worktrees/${filed.key.toLowerCase()}-1`, branch: `mainworks/${filed.key.toLowerCase()}-1` });
    await ok(worker, 'POST', `work/${filed.id}/session`, { id: `${worker.id}:1`, kind: 'implementation', principal: worker.id, epoch: claimed.epoch, runtime: 'opencode', host: 'loop-host', pane, subject: `${filed.key}: ${title}`, state: 'running', transcript: `run:${run}` });
    return reload(filed.id);
  };
  const spent = await claim(workerA, 'Runs on an account that ran out of quota', 'pane-spent', '00000000-0000-4000-8000-00000000000a');
  const healthy = await claim(workerB, 'Runs on a healthy account', 'pane-healthy', '00000000-0000-4000-8000-00000000000b');
  const startedAt = Date.parse(spent.sessions!.find(session => session.id === `${workerA.id}:1`)!.startedAt);
  const clockNow = startedAt + 3 * minute;

  const quota = (state: 'available' | 'exhausted', reason: string | null) => ({
    loggedIn: true, state, usage: [], resetsAt: null, reason, source: 'probe' as const,
    observedAt: new Date(startedAt + 2 * minute).toISOString(), since: new Date(startedAt + 2 * minute).toISOString(), observedBy: 'master-loop',
  });
  const registry: AgentRegistry = {
    version: 1, revision: 1, updatedAt: new Date(clockNow).toISOString(), refusals: [], lastMutation: null, sessions: [],
    runtimes: [runtimeSchema.parse({ name: 'opencode', launch: { kind: 'opencode' } })],
    models: [modelSchema.parse({ name: 'free', id: 'free' })],
    accounts: [
      { ...accountSchema.parse({ name: 'opencode-a', runtime: 'opencode', model: 'free', credential: { host: 'loop-host', home: '/tmp/a' }, enabled: true, maxSessions: 4 }), quota: quota('exhausted', 'Free usage limit reached') },
      { ...accountSchema.parse({ name: 'opencode-b', runtime: 'opencode', model: 'free', credential: { host: 'loop-host', home: '/tmp/b' }, enabled: true, maxSessions: 4 }), quota: quota('available', null) },
    ],
    roles: [roleSchema.parse({ name: 'worker', concurrency: 4, accounts: ['opencode-a', 'opencode-b'] })],
  };

  const config = loopConfig({ cliPath: '/bin/mainworks', repository, hostId: 'loop-host', masterAgentName: 'mainworks-master-held' });
  const herdr = [
    { name: 'worker-a', pane_id: 'pane-spent', agent_status: 'idle' },
    { name: 'worker-b', pane_id: 'pane-healthy', agent_status: 'working' },
  ];
  const closed: string[] = [], stops: { key: string; why: string }[] = [];
  const effects = loopEffects({
    snapshot: async () => {
      const snap = await apiOk(url, token(coordinator), 'work-snapshot', { headers: { 'X-Mainworks-View': 'coordination' } }) as { work: Work[] };
      return { work: snap.work, now: new Date(clockNow).toISOString() };
    },
    registry: async () => registry,
    agents: () => herdr as any, herdr: () => ({ agents: herdr as any[], available: true }),
    dispatch: async () => { throw new Error('the fixture launches nothing'); },
    closeSession: pane => { closed.push(pane); },
    recordSession: async (target, handle) => { await ok(coordinator, 'POST', `work/${target.id}/session`, handle); },
    worktreeState: () => ({ head: '0000000', dirty: null }),
    workerRunRecord: session => ({ account: session.transcript?.endsWith('a') ? 'opencode-a' : 'opencode-b', calledCli: true }),
    endAttemptBound: async (target, session, why, stoppedBy) => {
      stops.push({ key: target.key, why });
      await ok(coordinator, 'POST', `work/${target.id}/capacity`, {
        event: 'exhausted', role: 'worker', epoch: session.epoch, cause: 'interrupted',
        profile: session.principal, account: 'opencode-a', runtime: session.runtime,
        reason: `${stoppedBy ?? 'stopped by the attempt bound'}: ${why}`.slice(0, 500), ending: why.slice(0, 200), resetsAt: null,
        partialWork: { state: 'clean', detail: 'no uncommitted changes' },
      });
      return { state: 'clean', detail: 'no uncommitted changes' };
    },
  });

  // Three minutes in: well inside the 20-minute no-change bound, so only the account's state can end the session.
  await runCycle(config, emptyDaemonState(config), effects, () => clockNow, undefined, () => {});

  const spentAfter = await reload(spent.id);
  assert.deepEqual(stops.map(stop => stop.key), [spent.key], 'only the session on the exhausted account is ended');
  assert.match(stops[0]!.why, /opencode-a is exhausted/);
  assert.equal(spentAfter.lease, null, 'its lease is released');
  assert.equal(spentAfter.pipeline?.attempts?.[0]?.end, 'released');
  assert.ok(quotaEnded(spentAfter.pipeline?.attempts?.[0]?.cause), 'the attempt ends as the quota, so it counts toward no bound of the item (GY-5736)');
  assert.equal(spentAfter.sessions?.find(session => session.id === `${workerA.id}:1`)?.state, 'finished', 'its session is recorded finished');
  assert.ok(closed.includes('pane-spent'), 'its pane is closed');

  const healthyAfter = await reload(healthy.id);
  assert.ok(healthyAfter.lease, 'the session on the healthy account keeps its lease');
  assert.equal(healthyAfter.sessions?.find(session => session.id === `${workerB.id}:1`)?.state, 'running');
});

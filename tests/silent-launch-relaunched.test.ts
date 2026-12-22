// GY-4719: a launched Builder session that writes no run log line within 5 minutes of launch is
// ended as a failed launch naming the silence and the item is redispatched in the next cycle;
// a session that has logged anything is unaffected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { until } from './helpers/until.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { runCycle } from '../src/daemon/cycle.js';
import { daemonEffects } from '../src/daemon/effects-production.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { earlyExitKey } from '../src/daemon/worker-launch-health.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { clearRuns, liveRuns } from '../src/runner/registry.js';
import type { Principal, Work } from '../src/model.js';
import { Store } from '../src/store.js';
import { workFixture } from './helpers/work-fixture.js';
import { apiOk } from './helpers/api.js';

const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const token = (principal: Principal) => `${principal.id}-token-${'x'.repeat(32)}`;
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const minute = 60_000;

let store: Store, registry: AgentRegistry;
let root: string, scratch: string, checkouts: string, bin: string, url: string, hostId: string, baseSha: string;
const homes = new Map<string, string>();

useTestStore('silent-launch-relaunched', { leaseSeconds: 7200, credentials: [{ ...coordinator, token: token(coordinator) }] }, async ctx => {
  ({ store, url } = ctx);
  await mkdir(join(process.cwd(), '.mainworks'), { recursive: true });
  scratch = await temporaryDirectory('silent-launch', join(process.cwd(), '.mainworks'));
  root = await temporaryDirectory('coordinator', scratch);
  checkouts = await temporaryDirectory('checkouts', scratch);
  bin = await temporaryDirectory('bin', scratch);
  ctx.engine.gitRunner = gitRunnerFor(root);
  const { git } = await gitRepo({ root, files: { 'README.md': 'Fixture.\n' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  baseSha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', baseSha);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const credentials = await temporaryDirectory('credentials', scratch);
  await setupMaster(root, { url, token: token(coordinator), cliPath: launcher, credentialDirectory: credentials, run: { worktreeRoot: checkouts } });
  registry = new AgentRegistry(store);
  hostId = (await loadMasterConfig(root)).hostId;

  const silentHome = await temporaryDirectory('silent-rt', scratch); homes.set('silent-rt', silentHome);
  await writeFile(join(bin, 'silent-rt'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const loggedHome = await temporaryDirectory('logged-rt', scratch); homes.set('logged-rt', loggedHome);
  await writeFile(join(bin, 'logged-rt'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const runtimes = ['silent-rt', 'logged-rt'].map(name => ({
    name,
    launch: { kind: name, args: [], headlessArgs: ['one-task', '--prompt', '{request}'], environment: { PATH: `${bin}:/usr/bin:/bin`, HOME: homes.get(name)! }, homeVariable: 'RUNTIME_HOME', modelFlag: '--model' },
  }));
  const accounts = ['silent-rt', 'logged-rt'].map(name => ({
    enabled: true, maxSessions: null, name, runtime: name, model: 'fixture', credential: { host: hostId, home: homes.get(name)! },
  }));
  await registry.mutate(coordinator, 'apply', { runtimes, accounts, models: [{ name: 'fixture', id: 'fixture-model' }], roles: [{ name: 'worker', accounts: ['silent-rt', 'logged-rt'], concurrency: 1 }], reason: 'silent launch fixture' }, randomUUID());
  await registry.observe(coordinator, { host: hostId, observations: ['silent-rt', 'logged-rt'].map(account => ({ account, quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null } })) }, randomUUID());
});

const api = (method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, token(coordinator), path, { method, body });

test('integration:silent-launch-relaunched — a silent Builder session is ended as a failed launch after 5 minutes and redispatched, while a session that logged a line is unaffected', { timeout: 120_000 }, async t => {
  t.after(async () => { clearRuns(); await until(() => liveRuns().length === 0, 'runs cleared', 5_000, 25).catch(() => {}); });
  const work = workFixture({ id: randomUUID(), key: 'GY-9919', title: 'Silent launch item', description: 'Test silent launch.', type: 'bug', priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:silent-launch-relaunched'] }] });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);

  let now = Date.now();
  const sessionLogs = new Map<string, boolean>();
  const logReads: Array<{ transcript: string | null | undefined; hasLog: boolean | null }> = [];
  const cancelled: string[] = [];
  const headlessExec: HeadlessExec = (_command, _args, options) => new Promise<string>((_resolve, reject) => {
    const runtime = [...homes.entries()].find(([, home]) => home === options.env.RUNTIME_HOME)?.[0] ?? 'unknown';
    const abort = () => {
      cancelled.push(runtime);
      reject(new Error('cancelled'));
    };
    if (options.signal?.aborted) { abort(); return; }
    options.signal?.addEventListener('abort', abort, { once: true });
  });
  const prepareInProcess = async (target: Work, profile: { credentialFile?: string }) => {
    const workerToken = (await readFile(profile.credentialFile!, 'utf8')).trim();
    const claimed = await apiOk(url, workerToken, `work/${target.id}/claim`, { method: 'POST', body: {} }) as Work;
    const epoch = claimed.epoch;
    const branch = `mainworks/${target.key.toLowerCase()}-${epoch}`;
    const path = join(checkouts, `${target.key}-${epoch}`);
    await mkdir(path, { recursive: true });
    await apiOk(url, workerToken, `work/${target.id}/workspace`, { method: 'POST', body: { epoch, path, branch, host: hostId } });
    return { epoch, path, base: baseSha, branch, work: claimed };
  };
  const snapshot = async () => {
    const snap = await api('GET', 'work-snapshot') as { work: Work[]; now: string };
    return { work: snap.work, now: new Date(now).toISOString() };
  };
  const state = emptyDaemonState(await loadMasterConfig(root));
  const cycle = async () => {
    const config = await loadMasterConfig(root);
    const mutate = (path: string, data: unknown) => api('POST', path, data);
    const production = daemonEffects(root, () => config, { snapshot, mutate, headless: headlessExec });
    const effects = loopEffects({
      snapshot,
      herdr: async () => ({ agents: liveRuns().filter(entry => entry.role === 'worker').map(entry => ({ name: entry.name, agent: entry.agent, agent_status: 'working' as const })), available: true }),
      credentials: production.credentials,
      recordSession: production.recordSession,
      registry: production.registry,
      growWorkers: production.growWorkers,
      endSilentLaunch: production.endSilentLaunch,
      sessionHasLog: session => {
        const hasLog = session.transcript && sessionLogs.has(session.transcript) ? sessionLogs.get(session.transcript)! : null;
        logReads.push({ transcript: session.transcript, hasLog });
        return hasLog;
      },
      dispatch: (item, profile, _agents, read, launch) => dispatchWork(root, item, profile, {
        allWork: read.work, observedAt: read.now, headless: headlessExec, startupMs: 0, remoteHost: async () => null, verificationMaps: async () => [],
        prepare: () => prepareInProcess(item, profile),
        capacity: event => mutate(`work/${item.id}/capacity`, event), ...launch,
      }),
    });
    await runCycle(config, state, effects, () => now, undefined, () => {});
  };
  const item = async () => (await snapshot()).work.find(entry => entry.id === work.id)!;
  // The silence check counts from the loop's recorded dispatch start timestamp, so the virtual clock
  // aligns with that timestamp instead of racing real launch wall time.
  const dispatchStartedAt = (epoch: number) => {
    const dispatch = state.actions[`dispatch:${work.id}:${epoch - 1}`];
    assert.equal(dispatch?.state, 'done', `dispatch action for epoch ${epoch} is recorded done`);
    const started = Date.parse(dispatch.since ?? dispatch.at);
    assert.ok(Number.isFinite(started), `dispatch start timestamp for epoch ${epoch} is finite`);
    return started;
  };

  // Dispatch epoch 1 onto silent-rt and inject a silent run-log state through the sessionHasLog seam.
  for (let i = 0; i < 4 && !(await item()).lease; i++) await cycle();
  const epoch1 = await item();
  assert.equal(epoch1.epoch, 1, 'epoch 1 was claimed');
  assert.ok(epoch1.lease, 'epoch 1 holds the lease');
  const epoch1Session = epoch1.sessions?.find(entry => entry.kind === 'implementation' && entry.id.endsWith(':1'));
  assert.ok(epoch1Session?.transcript, 'epoch 1 session has a transcript');
  sessionLogs.set(epoch1Session.transcript, false);

  // At 4 minutes (inside the 5-minute bound), the session is still running.
  now = dispatchStartedAt(1) + 4 * minute;
  await cycle();
  const atFour = await item();
  assert.equal(atFour.epoch, 1);
  assert.ok(atFour.lease, 'lease stays live before the 5-minute bound');
  assert.equal(atFour.sessions?.find(entry => entry.kind === 'implementation')?.state, 'running');

  // Past 5 minutes with no run log line, the session is ended as a failed launch naming the silence.
  now = dispatchStartedAt(1) + 5 * minute + 5_000;
  await cycle();
  const afterBound = await item();
  assert.equal(afterBound.lease, null, 'the silent session lease is released after 5 minutes');
  const firstSession = afterBound.sessions?.find(entry => entry.kind === 'implementation');
  assert.equal(firstSession?.state, 'finished', 'the silent session handle is marked finished');
  assert.match(firstSession?.outcome ?? '', /no run log line|silent/i, 'the finished outcome names the silence');
  assert.equal(state.launchBackoff[`silent-rt:${work.id}`]?.failures, 1, 'the silent runtime backs off as a failed launch');
  assert.equal(state.actions[earlyExitKey(work)]?.state, 'failed', 'the launch failure incident is recorded');
  assert.ok(logReads.some(entry => entry.transcript === epoch1Session.transcript && entry.hasLog === false), 'the silence check read the silent log state for epoch 1');
  assert.deepEqual(cancelled, ['silent-rt'], 'the silent worker run was cancelled');
  await until(() => !liveRuns().some(entry => entry.role === 'worker'), 'silent worker run removed from liveRuns', 10_000, 25);

  // In the next cycle, the item is redispatched fresh onto logged-rt, with a logged run-log state injected.
  now += 1_000;
  await cycle();
  const epoch2 = await item();
  assert.equal(epoch2.epoch, 2, 'the item was redispatched in the next cycle');
  assert.ok(epoch2.lease, 'epoch 2 holds the lease');
  const epoch2Session = epoch2.sessions?.find(entry => entry.kind === 'implementation' && entry.id.endsWith(':2'));
  assert.ok(epoch2Session?.transcript, 'epoch 2 session has a transcript');
  sessionLogs.set(epoch2Session.transcript, true);

  // Past another 6 minutes, the session that logged a line is unaffected.
  now = dispatchStartedAt(2) + 6 * minute;
  await cycle();
  const stillRunning = await item();
  assert.equal(stillRunning.epoch, 2, 'logged session stays on epoch 2');
  assert.ok(stillRunning.lease, 'logged session keeps its lease past 5 minutes');
  const secondSession = stillRunning.sessions?.find(entry => entry.id.endsWith(':2'));
  assert.equal(secondSession?.state, 'running', 'logged session stays running');
  assert.ok(logReads.some(entry => entry.transcript === epoch2Session.transcript && entry.hasLog === true), 'the silence check read the logged state for epoch 2');
  assert.deepEqual(cancelled, ['silent-rt'], 'the logged worker run was not cancelled');
});

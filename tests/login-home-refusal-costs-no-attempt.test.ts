import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { dispatchWorkItem, dispatchWorkerProfile, setupDispatchMaster } from './helpers/dispatch-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { loadMasterConfig } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { readAccountStartFailures } from '../src/master/launch-faults.js';
import { runCycle } from '../src/daemon/cycle.js';
import { dispatchKey } from '../src/daemon/reconcile.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { earlyExitKey } from '../src/daemon/worker-launch-health.js';
import { ensureLoginHomeTokenFile } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { clearRuns } from '../src/runner/registry.js';
import type { HeadlessExec } from '../src/headless-session.js';

const proof = 'unit:login-home-refusal-costs-no-attempt';

test(`${proof} — a 403 refusal from login-home is recorded as a host fault naming the home, costs no attempt, does not mark the account failed, and retries next pass`, async t => {
  t.after(() => { clearRuns(); });
  const scratch = await temporaryDirectory('gy-5115-refusal');
  const root = await temporaryDirectory('repo', scratch);
  const credentials = await temporaryDirectory('credentials', scratch);
  const allowedRoot = join(scratch, 'allowed-only');
  const refusedHome = join(scratch, 'outside-agy-home');
  await mkdir(allowedRoot, { recursive: true, mode: 0o700 });
  await mkdir(refusedHome, { recursive: true, mode: 0o700 });
  await writeFile(join(refusedHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'codex-tok' } }), { mode: 0o600 });

  const { git } = await gitRepo({ root, files: { 'README.md': 'Fixture.\n' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const base = git('rev-parse', 'HEAD');
  const workerCredential = await setupDispatchMaster(root, credentials);
  const baseConfig = await loadMasterConfig(root);

  const tokenFile = join(scratch, 'login-home.token');
  const { token: lhToken } = ensureLoginHomeTokenFile(tokenFile);

  // Start a real login-home service that only allows allowedRoot, so refusedHome gets HTTP 403.
  const refusingSrv = await startLoginHomeServer({
    host: baseConfig.hostId!,
    token: lhToken,
    allowedHomes: [allowedRoot],
    configHome: join(scratch, 'empty-config'),
  });
  let activeUrl = refusingSrv.url;
  let allowingSrv: Awaited<ReturnType<typeof startLoginHomeServer>> | undefined;

  try {
    const profile = dispatchWorkerProfile('w1', {
      principal: 'worker-1',
      agentName: 'agent-gy-5115',
      kind: 'codex',
      credentialFile: workerCredential,
    });
    const configWithUrl = (url: string) => ({
      ...baseConfig,
      workers: [profile],
      loginHome: { url, tokenFile },
    });

    // Write master.json pointing at the refusing login-home server.
    const writeMaster = async (url: string) => {
      const cfg = configWithUrl(url);
      await writeFile(join(root, '.mainworks', 'master.json'), JSON.stringify(cfg), { mode: 0o600 });
      return cfg;
    };
    let master = await writeMaster(activeUrl);

    const mem = memoryRegistry();
    mem.mutate('apply', {
      runtimes: [{ name: 'codex', launch: { kind: 'codex', args: ['exec'], environment: {}, homeVariable: 'CODEX_HOME', modelFlag: '--model', login: null, loginFile: 'auth.json' } }],
      models: [{ name: 'gpt', id: null }],
      accounts: [{ name: 'codex-outside', runtime: 'codex', model: 'gpt', credential: { host: baseConfig.hostId!, home: refusedHome } }],
      roles: [{ name: 'worker', accounts: ['codex-outside'], concurrency: 1 }],
      reason: 'fixture account whose home is outside --home',
    });
    const probe = {
      registry: mem.client,
      quota: false as const,
      cacheMs: 0,
      smoke: async () => ({ ok: true, error: null }),
    };

    const work = dispatchWorkItem('GY-5075', {
      title: 'Refused login home must not cost an attempt',
      epoch: 4,
      pipeline: {
        attempts: [
          { epoch: 1, owner: 'worker-1', claimedAt: '2026-12-06T12:00:00Z', endedAt: '2026-12-06T12:10:00Z', end: 'released' },
          { epoch: 2, owner: 'worker-1', claimedAt: '2026-12-06T13:00:00Z', endedAt: '2026-12-06T13:10:00Z', end: 'released' },
          { epoch: 3, owner: 'worker-1', claimedAt: '2026-12-06T14:00:00Z', endedAt: '2026-12-06T14:10:00Z', end: 'released' },
          { epoch: 4, owner: 'worker-1', claimedAt: '2026-12-06T15:00:00Z', endedAt: '2026-12-06T15:10:00Z', end: 'released' },
        ],
        submittedAt: null,
        resubmittedAt: null,
        reworkRounds: 0,
        interventions: { blocked: 0, requirements: 0 },
      },
    });

    const state = emptyDaemonState(master);
    let claimCount = 0;
    let headlessStarts = 0;

    const headless: HeadlessExec = async (_command, _argv, options) => {
      headlessStarts++;
      return new Promise<string>(resolve => {
        options.signal?.addEventListener('abort', () => resolve(''), { once: true });
        options.detached?.addEventListener('abort', () => resolve(''), { once: true });
      });
    };

    const makeEffects = () => loopEffects({
      snapshot: async () => ({ work: [work], now: new Date().toISOString() }),
      agents: () => [],
      persist: async () => {},
      dispatch: (item, prof, _agents, read, launch) => dispatchWork(root, item, prof, {
        allWork: read.work,
        observedAt: read.now,
        prepare: async () => {
          claimCount++;
          work.epoch += 1;
          return { epoch: work.epoch, path: root, base };
        },
        release: async () => {},
        headless,
        startupMs: 30,
        verificationMaps: async () => [],
        probe,
        remoteHost: async () => null,
        ...launch,
      }),
    });

    const actionKey = dispatchKey(work);
    // Pass 1: login-home refuses refusedHome with 403.
    await runCycle(master, state, makeEffects(), () => Date.now(), undefined, () => {});

    // 1. Item's attempt count did NOT increase (claim was never burned).
    assert.equal(claimCount, 0, 'refused login-home must not claim a new attempt');
    assert.equal(work.epoch, 4, 'item epoch must stay unchanged at 4');
    assert.equal(work.pipeline?.attempts.length, 4, 'item attempt count must stay unchanged at 4');
    assert.equal(headlessStarts, 0, 'headless worker must not launch when login-home refuses the home');

    // 2. Recorded as a host fault naming the refused home.
    const action = state.actions[actionKey];
    assert.ok(action, 'dispatch action recorded');
    assert.equal(action.state, 'waiting', `item waits for retry on next pass (got ${action.state}: ${action.detail})`);
    assert.match(action.detail, /host fault/i, `dispatch action must record a host fault, got: ${action.detail}`);
    assert.ok(action.detail.includes(refusedHome), `host fault must name the refused home ${refusedHome}, got: ${action.detail}`);

    // 3. Account is NOT marked failed, and zero strikes recorded.
    assert.deepEqual(await readAccountStartFailures(master), {}, 'account must not be marked failed');
    assert.deepEqual(state.launchBackoff, {}, 'host fault must not add a launchBackoff strike');
    assert.deepEqual(state.failureRuns, {}, 'host fault must not add a failureRuns strike');
    assert.equal(state.actions[earlyExitKey(work)], undefined, 'host fault must not record an early-exit strike');
    const accountAfter = mem.current().accounts.find(a => a.name === 'codex-outside')!;
    assert.notEqual(accountAfter.quota.loggedIn, false, 'account must not be marked signed out');

    // Pass 2: once login-home allows refusedHome, the item IS retried on the next pass and succeeds.
    allowingSrv = await startLoginHomeServer({
      host: baseConfig.hostId!,
      token: lhToken,
      allowedHomes: [refusedHome],
      configHome: join(scratch, 'empty-config'),
    });
    activeUrl = allowingSrv.url;
    master = await writeMaster(activeUrl);

    await runCycle(master, state, makeEffects(), () => Date.now(), undefined, () => {});
    assert.equal(claimCount, 1, 'item is retried on the next pass once login-home allows the home');
    assert.equal(headlessStarts, 1, 'worker launches on the retry pass');
    assert.equal(state.actions[actionKey]?.state, 'done', 'retry dispatch succeeds');
  } finally {
    await refusingSrv.close();
    await allowingSrv?.close();
  }
});

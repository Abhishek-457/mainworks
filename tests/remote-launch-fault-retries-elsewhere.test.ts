// GY-5076: remote Builder launch failures in SSH, commit or image transfer, or container boot before
// the agent starts end the attempt without a strike, cool the failing host for 15 minutes, and
// relaunch on another eligible host or locally in the same loop pass; failures after the agent
// starts are handled as today.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { dispatchWorkItem, dispatchWorkerProfile, setupDispatchMaster } from './helpers/dispatch-fixture.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { loadMasterConfig } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { readAccountStartFailures } from '../src/master/launch-faults.js';
import { runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { earlyExitKey } from '../src/daemon/worker-launch-health.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { sessionCooldown } from '../src/hosts.js';
import { remoteSessionHost } from '../src/remote-session.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { clearRuns, liveRuns } from '../src/runner/registry.js';
import type { HeadlessExec } from '../src/headless-session.js';
import type { ChildRun } from '../src/child-runner.js';

const proof = 'unit:remote-launch-fault-retries-elsewhere';
const fifteenMinutesMs = 15 * 60_000;

const readyProbe: ChildRun = async () =>
  `shim ${hostShimDigest}\nuser 1001 gy-compute\ncores 8\nload 0\nverbs ${hostShimVerbs.join(' ')}\ncpu 100 0 100 800 0 0 0 0 0 0\nruns 0`;

function hostFromArgv(argv: readonly string[]): string | null {
  const index = argv.indexOf('session');
  return index >= 0 && argv[index - 1] === 'host' ? argv[index + 1] ?? null : null;
}

async function appendRunLog(options: { run?: string; env?: NodeJS.ProcessEnv }, text: string, stream: 'stdout' | 'stderr' = 'stderr') {
  const path = options.env?.MAINWORKS_RUN_LOG ?? (options.run ? join(options.run, 'log.jsonl') : null);
  if (!path) return;
  for (const line of text.split('\n')) {
    await appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), stream, text: line })}\n`);
  }
}

async function setupFixture(label: string, hosts: { target: string; sessions: number }[]) {
  const scratch = await temporaryDirectory(label);
  const root = await temporaryDirectory('repo', scratch);
  const credentials = await temporaryDirectory('credentials', scratch);
  const clusterHome = await temporaryDirectory('cluster', scratch);
  const { git } = await gitRepo({ root, files: { 'README.md': 'Fixture.\n' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const base = git('rev-parse', 'HEAD');
  const workerCredential = await setupDispatchMaster(root, credentials);
  const config = await loadMasterConfig(root);
  const profile = dispatchWorkerProfile('w1', {
    principal: 'worker-1',
    agentName: `agent-${label}`,
    kind: 'codex',
    credentialFile: workerCredential,
  });
  const master = { ...config, workers: [profile] };
  const hostsFile = join(clusterHome, 'hosts.json');
  await mkdir(clusterHome, { recursive: true });
  await writeFile(hostsFile, JSON.stringify(hosts.map(host => ({ ...host, addedAt: new Date().toISOString() })), null, 2));
  const { probe } = registryFixture(config.hostId!, ['codex']);
  return { scratch, root, clusterHome, hostsFile, base, master, profile, probe };
}

const faultCases = [
  {
    name: 'SSH',
    stepPattern: /ssh/i,
    output: 'Preparing gy-compute@host-a: sending this commit and any test image it lacks\nssh: connect to host host-a port 2222: Connection refused',
  },
  {
    name: 'commit or image transfer',
    stepPattern: /transfer/i,
    output: 'Preparing gy-compute@host-a: sending this commit and any test image it lacks\nwarm image preparation failed: docker load failed on gy-compute@host-a (receive-image exited 1)',
  },
  {
    name: 'container boot',
    stepPattern: /container boot/i,
    output: 'Preparing gy-compute@host-a: sending this commit and any test image it lacks\nhelper exited 125 before the agent started: docker: Error response from daemon: OCI runtime create failed',
  },
] as const;

for (const faultCase of faultCases) {
  test(`${proof} — ${faultCase.name} failure cools the host for 15 minutes, records no strike, relaunches on another eligible host in the same loop pass, and names host, step and cooldown end in lead status`, async t => {
    t.after(() => { clearRuns(); });
    const hostA = 'gy-compute@host-a';
    const hostB = 'gy-compute@host-b';
    const fx = await setupFixture(`fault-${faultCase.name.replace(/\s+/g, '-')}`, [
      { target: hostA, sessions: 2 },
      { target: hostB, sessions: 2 },
    ]);
    await withEnv({ MAINWORKS_CLUSTER_HOME: fx.clusterHome }, async () => {
      const work = dispatchWorkItem('GY-5076', { title: 'Remote launch fault retry' });
      const state = emptyDaemonState(fx.master);
      const launches: { epoch: number; host: string | null }[] = [];
      const released: { epoch: number; blocker?: string; cause?: string }[] = [];
      let nextEpoch = 0;

      const headless: HeadlessExec = async (_command, argv, options) => {
        const host = hostFromArgv(argv);
        launches.push({ epoch: nextEpoch, host });
        if (host === hostA) {
          await appendRunLog(options, faultCase.output, 'stderr');
          throw Object.assign(new Error(`${faultCase.name} failed`), { exitCode: 1 });
        }
        await appendRunLog(options, 'agent started on fallback host', 'stdout');
        return new Promise<string>(resolve => {
          options.signal?.addEventListener('abort', () => resolve(''), { once: true });
          options.detached?.addEventListener('abort', () => resolve(''), { once: true });
        });
      };

      const before = Date.now();
      const effects = loopEffects({
        snapshot: async () => ({ work: [work], now: new Date().toISOString() }),
        agents: () => [],
        persist: async () => {},
        dispatch: (item, profile, _agents, read, launch) => dispatchWork(fx.root, item, profile, {
          allWork: read.work,
          observedAt: read.now,
          prepare: async () => ({ epoch: ++nextEpoch, path: fx.root, base: fx.base }),
          release: async (_root, _key, epoch, _profileName, blocker, _run, cause) => {
            released.push({ epoch, blocker, cause });
          },
          headless,
          startupMs: 30,
          verificationMaps: async () => [],
          probe: fx.probe,
          remoteHost: kind => remoteSessionHost(kind, () => [], readyProbe, fx.hostsFile),
          ...launch,
        }),
      });

      await runCycle(fx.master, state, effects, () => Date.now(), undefined, () => {});
      const after = Date.now();

      // 1. Relaunched on another eligible host in the same loop pass.
      assert.deepEqual(launches, [
        { epoch: 1, host: hostA },
        { epoch: 2, host: hostB },
      ], 'should try host-a, then relaunch on host-b in the same loop pass');
      assert.equal(released.length, 1, 'failed remote attempt must be released');
      assert.equal(released[0]!.epoch, 1);
      assert.equal(released[0]!.blocker, undefined, 'host fault must not record a blocker');
      assert.equal(liveRuns().length, 1, 'fallback launch stays running');

      // 2. No strike on the item or account.
      assert.deepEqual(state.launchBackoff, {}, 'host fault must not add a launchBackoff strike');
      assert.deepEqual(state.failureRuns, {}, 'host fault must not add a failureRuns strike');
      assert.equal(state.actions[earlyExitKey(work)], undefined, 'host fault must not record an early-exit strike');
      assert.deepEqual(await readAccountStartFailures(fx.master), {}, 'host fault must not strike the account');

      // 3. Failing host is skipped for 15 minutes and eligible again after 15 minutes.
      const cooldown = await sessionCooldown(hostA, fx.hostsFile);
      assert.ok(cooldown, 'failing host must have an active sessionCooldown');
      assert.ok(Date.parse(cooldown.until) >= before + fifteenMinutesMs - 1000, `cooldown must be ~15 minutes, got ${cooldown.until}`);
      assert.ok(Date.parse(cooldown.until) <= after + fifteenMinutesMs + 1000, `cooldown must not exceed 15 minutes, got ${cooldown.until}`);
      assert.equal(await remoteSessionHost('codex', () => [], readyProbe, fx.hostsFile), hostB, 'new launches skip the cooled host');

      const realNow = Date.now;
      try {
        Date.now = () => Date.parse(cooldown.until) - 1;
        assert.equal(await remoteSessionHost('codex', () => [], readyProbe, fx.hostsFile), hostB);
        Date.now = () => Date.parse(cooldown.until);
        assert.equal(await remoteSessionHost('codex', () => [], readyProbe, fx.hostsFile), hostA, 'cooled host is eligible again at 15 minutes');
      } finally {
        Date.now = realNow;
      }

      // 4. lead status names the host, the failing step, and the end of its cooldown.
      const status = await masterStatusReport(fx.root, fx.master, async () => ({ work: [work], now: new Date().toISOString() }), readyProbe);
      const hostStatus = status.builderSessions.hosts.find(entry => entry.host === hostA);
      assert.ok(hostStatus?.sessionCooldown, 'lead status must include the host sessionCooldown');
      assert.equal(hostStatus.host, hostA);
      assert.equal(hostStatus.sessionCooldown.until, cooldown.until);
      assert.match(`${hostStatus.sessionCooldown.step ?? ''} ${hostStatus.sessionCooldown.reason}`, faultCase.stepPattern, 'lead status must name the failing step');
    });
  });
}

test(`${proof} — when every eligible remote host fails launch, the item relaunches locally in the same loop pass with no strike`, async t => {
  t.after(() => { clearRuns(); });
  const hostA = 'gy-compute@host-a';
  const fx = await setupFixture('fault-local-fallback', [{ target: hostA, sessions: 1 }]);
  await withEnv({ MAINWORKS_CLUSTER_HOME: fx.clusterHome }, async () => {
    const work = dispatchWorkItem('GY-5077', { title: 'Remote launch fault local fallback' });
    const state = emptyDaemonState(fx.master);
    const launches: { epoch: number; host: string | null }[] = [];
    let nextEpoch = 0;

    const headless: HeadlessExec = async (_command, argv, options) => {
      const host = hostFromArgv(argv);
      launches.push({ epoch: nextEpoch, host });
      if (host === hostA) {
        await appendRunLog(options, 'ssh: connect to host host-a port 2222: Connection timed out', 'stderr');
        throw Object.assign(new Error('ssh timed out'), { exitCode: 255 });
      }
      await appendRunLog(options, 'local agent started', 'stdout');
      return new Promise<string>(resolve => {
        options.signal?.addEventListener('abort', () => resolve(''), { once: true });
        options.detached?.addEventListener('abort', () => resolve(''), { once: true });
      });
    };

    const effects = loopEffects({
      snapshot: async () => ({ work: [work], now: new Date().toISOString() }),
      agents: () => [],
      persist: async () => {},
      dispatch: (item, profile, _agents, read, launch) => dispatchWork(fx.root, item, profile, {
        allWork: read.work,
        observedAt: read.now,
        prepare: async () => ({ epoch: ++nextEpoch, path: fx.root, base: fx.base }),
        release: async () => {},
        headless,
        startupMs: 30,
        verificationMaps: async () => [],
        probe: fx.probe,
        remoteHost: kind => remoteSessionHost(kind, () => [], readyProbe, fx.hostsFile),
        ...launch,
      }),
    });

    await runCycle(fx.master, state, effects, () => Date.now(), undefined, () => {});
    assert.deepEqual(launches, [
      { epoch: 1, host: hostA },
      { epoch: 2, host: null },
    ], 'should fall back locally in the same loop pass when no other remote host is eligible');
    assert.deepEqual(state.launchBackoff, {}, 'no launchBackoff strike on local fallback');
    assert.equal(state.actions[earlyExitKey(work)], undefined, 'no early-exit strike on local fallback');
    assert.ok(await sessionCooldown(hostA, fx.hostsFile), 'failing host is cooled down');
  });
});

test(`${proof} — AC-2: a failure after the agent has started is handled as today (strike recorded, no host cooldown, no same-pass relaunch)`, async t => {
  t.after(() => { clearRuns(); });
  const hostA = 'gy-compute@host-a';
  const hostB = 'gy-compute@host-b';
  const fx = await setupFixture('fault-after-start', [
    { target: hostA, sessions: 2 },
    { target: hostB, sessions: 2 },
  ]);
  await withEnv({ MAINWORKS_CLUSTER_HOME: fx.clusterHome }, async () => {
    const work = dispatchWorkItem('GY-5078', { title: 'Post-start agent crash' });
    const state = emptyDaemonState(fx.master);
    const launches: { epoch: number; host: string | null }[] = [];
    let nextEpoch = 0;

    const headless: HeadlessExec = async (_command, argv, options) => {
      const host = hostFromArgv(argv);
      launches.push({ epoch: nextEpoch, host });
      await appendRunLog(
        options,
        'Preparing gy-compute@host-a: sending this commit and any test image it lacks\n{"type":"thread.started","thread_id":"019c1234-5678-7abc-8def-0123456789ab"}\nError: worker crashed after starting (ssh: connect to host example.com: Connection refused)',
        'stderr',
      );
      throw Object.assign(new Error('agent crashed'), { exitCode: 1 });
    };

    const effects = loopEffects({
      snapshot: async () => ({ work: [work], now: new Date().toISOString() }),
      agents: () => [],
      persist: async () => {},
      dispatch: (item, profile, _agents, read, launch) => dispatchWork(fx.root, item, profile, {
        allWork: read.work,
        observedAt: read.now,
        prepare: async () => ({ epoch: ++nextEpoch, path: fx.root, base: fx.base }),
        release: async () => {},
        headless,
        startupMs: 30,
        verificationMaps: async () => [],
        probe: fx.probe,
        remoteHost: kind => remoteSessionHost(kind, () => [], readyProbe, fx.hostsFile),
        ...launch,
      }),
    });

    await runCycle(fx.master, state, effects, () => Date.now(), undefined, () => {});

    assert.deepEqual(launches, [{ epoch: 1, host: hostA }], 'post-start failure must not relaunch in the same loop pass');
    assert.equal(await sessionCooldown(hostA, fx.hostsFile), null, 'post-start agent failure must not cool the host');
    assert.ok(Object.keys(state.launchBackoff).length > 0, 'post-start failure must record a launchBackoff strike as today');
    assert.equal(state.actions[earlyExitKey(work)]?.state, 'failed', 'post-start failure must record an early-exit action as today');
  });
});

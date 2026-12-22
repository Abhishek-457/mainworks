// GY-5513: the commit bundle a Builder session is handed is made on the Lead. When that step times out because the Lead is
// busy, the launch fails for the item and the build machine it was headed for stays open for sessions; a failure in a
// step that runs on the build machine still pauses it as today.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChildProcessError, defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { remoteSessionHost, runRemoteSession } from '../src/remote-session.js';
import { sessionCooldown } from '../src/hosts.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { loadMasterConfig } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { earlyExitKey } from '../src/daemon/worker-launch-health.js';
import { clearRuns } from '../src/runner/registry.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { dispatchWorkItem, dispatchWorkerProfile, setupDispatchMaster } from './helpers/dispatch-fixture.js';
import { registryFixture } from './helpers/registry-fixture.js';

const proof = 'unit:lead-bundle-timeout-keeps-host-available';
const hostA = 'gy-compute@host-a', hostB = 'gy-compute@host-b';
const readyProbe: ChildRun = async () =>
  `shim ${hostShimDigest}\nuser 1001 gy-compute\ncores 8\nload 0\nverbs ${hostShimVerbs.join(' ')}\ncpu 100 0 100 800 0 0 0 0 0 0\nruns 0`;

/** A second attempt's worktree: the first attempt's branch holds a commit the session must be handed as a bundle made here. */
async function secondAttempt(directory: string) {
  const { root, git } = await gitRepo({ root: join(directory, 'repo'), files: { 'base.txt': 'base' } });
  git('checkout', '-q', '-b', 'mainworks/gy-1-1');
  await writeFile(join(root, 'earlier.txt'), 'earlier attempt');
  git('add', 'earlier.txt'); git('commit', '-q', '-m', 'earlier attempt');
  git('checkout', '-q', 'main'); git('checkout', '-q', '-b', 'mainworks/gy-1-2');
  return root;
}

/** Runs the real `runRemoteSession` against a build machine that is ready; `failOn` names the step that fails. */
async function session(failOn: 'lead-bundle' | 'host-session') {
  const directory = await temporaryDirectory(`lead-bundle-${failOn}`);
  const root = await secondAttempt(directory);
  const file = join(directory, 'hosts.json'), bin = join(directory, 'bin');
  await writeFile(file, JSON.stringify([{ target: hostA, sessions: 1, addedAt: new Date().toISOString() }]));
  await mkdir(bin);
  // The build machine's `run-session`: it reads the request and handover, then its container fails before the agent starts.
  await writeFile(join(bin, 'ssh'), `#!/bin/sh
for arg; do case "$arg" in -fNM|-O) exit 0;; esac; done
IFS= read -r request
IFS= read -r handover
echo 'helper Docker launch failed' >&2
exit 42
`);
  await chmod(join(bin, 'ssh'), 0o755);
  let bundled = 0;
  const run: ChildRun = async (command, args, options) => {
    if (command === 'docker') return args[0] === 'images' ? '' : `sha256:${'ab'.repeat(32)}`;
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run')) return 'run trial-lead-bundle';
    if (command === 'ssh') return '';
    if (command === 'git' && args.includes('bundle') && args.includes('create') && args[0] === '--git-dir') {
      bundled++;
      // What the child runner throws when the Lead's `git bundle create` outlasts its bound.
      if (failOn === 'lead-bundle') throw new ChildProcessError(command, args, { stdout: '', stderr: '', status: null, signal: 'SIGTERM', timedOut: true, timeoutMs: 90_000 });
    }
    return defaultChildRun(command, args, options);
  };
  let printed = '', local = false;
  const sink = { write(text: string) { printed += text; return true; } } as NodeJS.WritableStream;
  const code = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runRemoteSession({ target: hostA, worktree: root, homes: [], cli: join(directory, 'cli'),
    argv: [process.execPath, '-e', 'process.exit(0)'], localArgv: [process.execPath, '-e', 'process.exit(1)'],
    env: {}, run, hostsFile: file, onLocal: () => { local = true; }, output: sink, errors: sink }));
  assert.equal(bundled, 1, `the session's commits were bundled on the Lead: ${printed}`);
  return { code, printed, local, cooldown: await sessionCooldown(hostA, file) };
}

test(`${proof} — a commit bundle that times out on the Lead starts the attempt here and leaves the build machine open`, async () => {
  const { code, printed, local, cooldown } = await session('lead-bundle');
  assert.equal(local, true, printed);
  assert.equal(code, 1, 'the local command decides the exit');
  assert.match(printed, /could not bundle the commits of refs\/heads\/mainworks\/gy-1-1 for this session: .*did not finish within 90000ms/);
  assert.doesNotMatch(printed, /Sessions paused/, 'nothing says the build machine is paused');
  assert.equal(cooldown, null, 'a step on the Lead does not pause the build machine');
});

test(`${proof} — a launch failure in a step that runs on the build machine still pauses it`, async () => {
  const { printed, local, cooldown } = await session('host-session');
  assert.equal(local, true, printed);
  assert.match(printed, /Sessions paused on gy-compute@host-a: helper Docker launch failed/);
  assert.ok(cooldown, 'the build machine is paused');
  assert.match(cooldown.reason, /helper Docker launch failed/);
});

async function appendRunLog(options: { run?: string; env?: NodeJS.ProcessEnv }, text: string) {
  const path = options.env?.MAINWORKS_RUN_LOG ?? (options.run ? join(options.run, 'log.jsonl') : null);
  if (!path) return;
  for (const line of text.split('\n')) await appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), stream: 'stderr', text: line })}\n`);
}

test(`${proof} — the Lead loop records the launch failure for the item and leaves both build machines open`, async t => {
  t.after(() => { clearRuns(); });
  // What the session command printed when its Lead-side bundle timed out and its local start then failed.
  const { printed } = await session('lead-bundle');
  const scratch = await temporaryDirectory('lead-bundle-dispatch');
  const root = await temporaryDirectory('repo', scratch), credentials = await temporaryDirectory('credentials', scratch), clusterHome = await temporaryDirectory('cluster', scratch);
  const { git } = await gitRepo({ root, files: { 'README.md': 'Fixture.\n' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const base = git('rev-parse', 'HEAD');
  const workerCredential = await setupDispatchMaster(root, credentials);
  const config = await loadMasterConfig(root);
  const profile = dispatchWorkerProfile('w1', { principal: 'worker-1', agentName: 'agent-lead-bundle', kind: 'codex', credentialFile: workerCredential });
  const master = { ...config, workers: [profile] };
  const hostsFile = join(clusterHome, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([hostA, hostB].map(target => ({ target, sessions: 2, addedAt: new Date().toISOString() }))));
  const { probe } = registryFixture(config.hostId!, ['codex']);
  await withEnv({ MAINWORKS_CLUSTER_HOME: clusterHome }, async () => {
    const work = dispatchWorkItem('GY-5513', { title: 'Lead bundle timeout' });
    const state = emptyDaemonState(master);
    const launches: (string | null)[] = [];
    const released: { epoch: number; blocker?: string; cause?: string }[] = [];
    let nextEpoch = 0;
    const headless: HeadlessExec = async (_command, argv, options) => {
      const at = argv.indexOf('session'), host = at >= 0 && argv[at - 1] === 'host' ? argv[at + 1] ?? null : null;
      launches.push(host);
      await appendRunLog(options, printed.replace(/gy-compute@host-a/g, host ?? 'here').trim());
      throw Object.assign(new Error('the session command exited 1'), { exitCode: 1 });
    };
    const effects = loopEffects({
      snapshot: async () => ({ work: [work], now: new Date().toISOString() }),
      agents: () => [],
      persist: async () => {},
      dispatch: (item, worker, _agents, read, launch) => dispatchWork(root, item, worker, {
        allWork: read.work, observedAt: read.now,
        prepare: async () => ({ epoch: ++nextEpoch, path: root, base }),
        release: async (_root, _key, epoch, _profileName, blocker, _run, cause) => { released.push({ epoch, blocker, cause }); },
        headless, startupMs: 30, verificationMaps: async () => [], probe,
        remoteHost: kind => remoteSessionHost(kind, () => [], readyProbe, hostsFile),
        ...launch,
      }),
    });
    await runCycle(master, state, effects, () => Date.now(), undefined, () => {});
    assert.equal(launches.length, 1, `the launch is not retried on the other build machine as a host fault: ${JSON.stringify(launches)}`);
    assert.ok(launches[0] === hostA || launches[0] === hostB, 'the launch was headed for a build machine');
    assert.equal(await sessionCooldown(hostA, hostsFile), null, 'host-a stays open');
    assert.equal(await sessionCooldown(hostB, hostsFile), null, 'host-b stays open');
    assert.equal(state.actions[earlyExitKey(work)]?.state, 'failed', 'the launch failure is recorded for the item');
    assert.ok(released.length >= 1, 'the failed attempt is released');
  });
});

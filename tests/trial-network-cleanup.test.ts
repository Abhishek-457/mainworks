import { describe,test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { promisify } from 'node:util';
import { defaultChildRun,type ChildRun } from '../src/child-runner.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { TrialCancelledError } from '../src/merge-writer/trial-log.js';
import { reclaimJobLeftovers } from '../src/daemon/disk-headroom.js';
import { startCheckServices,type Docker } from '../src/compose-preview.js';
import { runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { cycleConfig } from './helpers/merge-writer-cycle.js';

// GY-3316: trials leaked their preview Docker networks until Docker refused new ones ("all predefined
// address pools have been fully subnetted") and every later trial failed — returned for rework
// through no fault of its head. Docker is an in-process stub keeping its networks in memory.

interface StubNetwork { project: string | null; containers: number }
interface StubState { networks: Record<string, StubNetwork>; poolsSpent: boolean }

function stubDocker() {
  let state: StubState = { networks: {}, poolsSpent: false };
  const docker: Docker = async (args) => {
    const filters = args.flatMap((arg, i) => arg === '--filter' ? [args[i + 1] ?? ''] : []);
    const project = args.includes('-p') ? (args[args.indexOf('-p') + 1] ?? null) : null;
    if (args[0] === 'compose') {
      if (args.includes('config')) return `${JSON.stringify({ name: project, services: { db: { image: 'postgres:17' } } })}\n`;
      if (args.includes('create')) {
        if (state.poolsSpent) throw new Error(`docker ${args.slice(0, 2).join(' ')} failed: failed to create network ${project}_default: Error response from daemon: all predefined address pools have been fully subnetted`);
        state.networks[`${project}_default`] = { project, containers: 1 };
        return '';
      }
      if (args.includes('down')) {
        for (const [name, n] of Object.entries(state.networks)) if (n.project === project) delete state.networks[name];
      }
      return '';
    }
    if (args[0] === 'ps') {
      const service = filters.find(f => f.startsWith('label=com.docker.compose.service='));
      const owner = filters.find(f => f.startsWith('label=com.docker.compose.project='))?.split('=').pop();
      return service && Object.values(state.networks).some(n => n.project === owner) ? 'abcdef1234567890\n' : '';
    }
    if (args[0] === 'network' && args[1] === 'ls') {
      let names = Object.keys(state.networks);
      for (const f of filters) {
        if (f.startsWith('name=')) names = names.filter(name => name.includes(f.slice(5)));
        else if (f.startsWith('label=com.docker.compose.project=')) names = names.filter(name => state.networks[name]?.project === f.split('=').pop());
        else names = [];
      }
      return names.length ? `${names.join('\n')}\n` : '';
    }
    if (args[0] === 'network' && args[1] === 'inspect') {
      return `${args.slice(4).map(name => `${name}\t${state.networks[name]!.containers}`).join('\n')}\n`;
    }
    if (args[0] === 'network' && args[1] === 'rm') {
      for (const name of args.slice(2)) {
        if (state.networks[name]?.containers) throw new Error(`docker ${args.slice(0, 2).join(' ')} failed: network ${name} has active endpoints`);
        delete state.networks[name];
      }
      return '';
    }
    return '';
  };
  const run: ChildRun = (command, args, options = {}) => command === 'docker'
    ? docker(args, { env: {}, cwd: options.cwd, timeoutMs: options.timeoutMs ?? 60_000 })
    : defaultChildRun(command, args, options);
  return { docker, run, read: (): StubState => state, write: (next: StubState) => { state = next; } };
}

const files = {
  'mainworks.json': JSON.stringify({ delivery: { mergeGate: { perCandidate: [], preMerge: [{ check: 'db', command: 'node query.mjs', source: 'script', reason: 'fixture', services: [{ file: 'compose.yml', service: 'db', port: 5432 }] }] } } }),
  'compose.yml': 'services:\n  db:\n    image: postgres:17\n',
  'e2e/cases/fixture.json': JSON.stringify({ id: 'fixture', title: 'Fixture', target: 'any', required: false, steps: [{ kind: 'command', name: 'runs', run: 'node --eval 0' }] }),
};
const execFileAsync = promisify(execFile);
const gitIdentity = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const gitAsync = async (cwd: string, ...args: string[]) => (await execFileAsync('git', ['-C', cwd, ...args], { env: gitIdentity })).stdout.trim();
const writeFiles = (root: string, entries: Record<string, string>) => Promise.all(Object.entries(entries).map(async ([name, text]) => {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}));
async function fixtureRepository(headFiles?: Record<string, string>) {
  const root = await temporaryDirectory('trial-network-repo');
  await gitAsync(root, 'init', '-q', '-b', 'main');
  await writeFiles(root, files);
  await gitAsync(root, 'add', '-A');
  await gitAsync(root, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base');
  const base = await gitAsync(root, 'rev-parse', 'HEAD');
  if (!headFiles) return { root, base, head: base };
  await gitAsync(root, 'checkout', '-q', '-b', 'mainworks/gy-1-1');
  await writeFiles(root, headFiles);
  await gitAsync(root, 'add', '-A');
  await gitAsync(root, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'query');
  const head = await gitAsync(root, 'rev-parse', 'HEAD');
  await gitAsync(root, 'checkout', '-q', '--detach', base);
  return { root, base, head };
}

/** The check's children are faked (git runs for real); the services' Compose stack runs against the stubbed Docker CLI. */
const checkRun = (outcome: 'pass' | 'fail' | 'cancel', controller?: AbortController): ChildRun => async (command, args, options = {}) => {
  if (command === 'git') return defaultChildRun(command, args, options);
  if (args[0] === '-e') return 'accepts TCP connections';
  if (outcome === 'fail') throw Object.assign(new Error('check failed'), { status: 1, stdout: 'relation does not exist', stderr: '' });
  if (outcome === 'cancel') { controller!.abort(new TrialCancelledError('the head was replaced')); throw controller!.signal.reason; }
  return 'ok';
};
const stubbed = (docker: ReturnType<typeof stubDocker>): typeof startCheckServices => request => startCheckServices({ ...request, docker: docker.docker });
const trial = async (root: string, mergeSha: string, docker: ReturnType<typeof stubDocker>, run: ChildRun, signal?: AbortSignal) => runTrial({
  root, base: await temporaryDirectory('trial-network-base', tmpdir()), mergeSha, changedFiles: ['tests/a.test.ts'], timeoutMs: 60_000, key: 'GY-19',
  cores: 2, groupSize: 1, retries: 0, memory: async () => ({ totalBytes: 64 * 2 ** 30, availableBytes: 32 * 2 ** 30 }), run, services: stubbed(docker), ...(signal ? { signal } : {}) });
const trialNetworks = (state: StubState) => Object.keys(state.networks).filter(name => name.startsWith('mainworks-preview-trial-'));


describe('trial-network-cleanup', { concurrency: true }, () => {
test('e2e:trial-network-cleanup — a trial removes the network its services created when it passes, when it fails and when it is cancelled', { timeout: 120_000 }, async () => {
  const docker = stubDocker(), { root, base: mergeSha } = await fixtureRepository();
  const created: string[] = [];
  const watch = (run: ChildRun): ChildRun => async (command, args, options) => {
    if (args[0] === '-e') created.push(...trialNetworks(docker.read()));
    return run(command, args, options);
  };
  const passed = await trial(root, mergeSha, docker, watch(checkRun('pass')));
  assert.deepEqual(passed.tests.failed, [], passed.logTail);
  const failed = await trial(root, mergeSha, docker, watch(checkRun('fail')));
  assert.deepEqual(failed.tests.failed, ['db']);
  const controller = new AbortController();
  // The loop drops a cancelled trial's answer at once (cycle-merge-writer `cancellableTrials`); what matters is what it leaves.
  await trial(root, mergeSha, docker, watch(checkRun('cancel', controller)), controller.signal).catch(() => null);
  assert.ok(controller.signal.aborted, 'the third trial was cancelled mid-check');
  assert.equal(created.length, 3, `each trial created its services' network: ${created.join(', ')}`);
  assert.ok(created.every(name => /^mainworks-preview-trial-services-gy-19-[0-9a-f]{8}_default$/.test(name)), created.join(', '));
  assert.deepEqual(trialNetworks(docker.read()), [], 'no trial network outlives its trial');
});

test('e2e:trial-network-cleanup — the leftovers sweep removes a preview-trial network no container uses, keeps one a running container uses, and the leftovers report counts the removed', { timeout: 60_000 }, async () => {
  const docker = stubDocker();
  docker.write({ poolsSpent: false, networks: {
    'mainworks-preview-trial-services-gy-19-45301c6f_default': { project: 'mainworks-preview-trial-services-gy-19-45301c6f', containers: 0 },
    'mainworks-preview-trial-e2e-web-0a1b2c3d_default': { project: 'mainworks-preview-trial-e2e-web-0a1b2c3d', containers: 1 },
    'hello-huck_default': { project: 'hello-huck', containers: 0 },
  } });
  const removed = await reclaimJobLeftovers(docker.run, { temporary: [], checkouts: [], verification: [] });
  assert.deepEqual([...removed], ['network mainworks-preview-trial-services-gy-19-45301c6f_default']);
  assert.deepEqual(Object.keys(docker.read().networks).sort(), ['hello-huck_default', 'mainworks-preview-trial-e2e-web-0a1b2c3d_default'], 'a network in use and one not Mainworks\'s stay');

  const config = cycleConfig();
  let clock = Date.parse('2030-04-01T23:55:00Z'), swept = false;
  const effects = loopEffects({
    snapshot: async () => ({ work: [], now: new Date(clock).toISOString() }),
    dispatchTick: async () => {}, recordSession: async () => {},
    // One sweep removes them; the next finds nothing left.
    reclaimJobLeftovers: async () => swept ? [] : (swept = true, [...removed, 'container mainworks-trial-a']),
    leftoverDisk: async () => ({ trialRuns: null, worktrees: null, trialCheckouts: null, trialImages: null, buildCache: null }),
  });
  const state = emptyDaemonState(config);
  await runCycle(config, state, effects, Date.now, undefined, () => {});
  clock += 10 * 60_000;
  await runCycle(config, state, effects, Date.now, undefined, () => {});
  assert.equal(state.leftovers.report?.day, '2030-04-01');
  assert.equal(state.leftovers.report?.counts.networks, 1, 'the report counts the removed network');
  assert.equal(state.leftovers.report?.counts.reclaimed, 1, 'the container is counted as before');
});
});

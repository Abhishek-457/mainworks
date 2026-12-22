import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { workerCommand } from '../src/master/dispatch.js';
import type { WorkerProfile } from '../src/master/profiles.js';
import type { AgentRegistry, FleetRuntime } from '../src/model/registry.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { loopConfig, loopConfigWithToken, loopEffects } from './helpers/loop-fixture.js';
import { workFixture } from './helpers/work-fixture.js';

/**
 * GY-5105: dispatches in one loop pass fetch origin/main in the one shared checkout. Parallel
 * fetches raced on the ref lock ("cannot lock ref"), failed their dispatch and backed off the
 * chosen runtime for the item, so slots sat idle. Every fetch now gets a current origin/main, and a
 * fetch that still fails is a host step failure that leaves every account eligible.
 */
// Imported at run time, so the same file run against the base fails case by case rather than at load.
const { cycleBaseTip } = await import('../src/master/worktrees.js');

test('unit:dispatch-fetch-never-races — concurrent dispatch fetches of a moving origin/main all get a current tip', async () => {
  const coordinator = await gitRepo({ label: 'fetch-race', files: { 'README.md': 'base\n' }, origin: true });
  const pusher = await gitRepo({ label: 'fetch-race-pusher' });
  git(pusher.root, 'remote', 'add', 'origin', coordinator.origin);
  git(pusher.root, 'fetch', '-q', 'origin', 'main');
  git(pusher.root, 'checkout', '-q', '-B', 'main', 'origin/main');
  const tips: string[] = [coordinator.head];
  const move = () => { git(pusher.root, 'commit', '-q', '--allow-empty', '-m', `move ${tips.length}`); git(pusher.root, 'push', '-q', 'origin', 'main'); tips.push(git(pusher.root, 'rev-parse', 'HEAD')); };
  // Another process in the same checkout (a worker's sync, the merge writer) fetches the same ref throughout.
  let stop = false;
  const other = (async () => { while (!stop) await new Promise<void>(resolve => spawn('git', ['-C', coordinator.root, 'fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main'], { stdio: 'ignore' }).on('close', () => resolve())); })();
  try {
    for (let round = 0; round < 4; round += 1) {
      // Each dispatch of the pass fetches for itself (a queued launch, a hand dispatch); main moves between them.
      const fetches = Array.from({ length: 8 }, (_, index) => {
        const current = tips.length - 1;
        const fetched = cycleBaseTip(coordinator.root, 'main', index % 2 ? undefined : `2030-01-01T00:00:0${round}.00${index}Z`, workerCommand).then(tip => ({ tip, current }));
        if (index % 3 === 2) move();
        return fetched;
      });
      const settled = await Promise.allSettled(fetches);
      const failed = settled.flatMap(result => result.status === 'rejected' ? [String(result.reason?.stderr || result.reason?.message || result.reason)] : []);
      assert.deepEqual(failed, [], 'no dispatch fetch failed');
      for (const result of settled) {
        const { tip, current } = (result as PromiseFulfilledResult<{ tip: string; current: number }>).value;
        assert.ok(tips.indexOf(tip) >= current, `each dispatch launched on origin/main as current as when it fetched (${tip.slice(0, 12)} is not older than ${tips[current]!.slice(0, 12)})`);
      }
    }
  } finally { stop = true; await other; }
});

test('unit:dispatch-fetch-never-races — a dispatch whose fetch fails backs off no account, and the item launches next pass on any eligible account', async () => {
  const { credentialFile: token } = await loopConfigWithToken('dispatch-fetch-fails');
  const profile = { name: 'worker-0', principal: 'worker-0', agentName: 'agent-0', mode: 'launch', kind: 'claude', credentialFile: token, agentArgs: [], environment: {} } as unknown as WorkerProfile;
  const config = loopConfig({ credentialFile: token, workers: [profile], githubAppId: undefined });
  const registry: Pick<AgentRegistry, 'runtimes' | 'accounts' | 'roles'> = {
    runtimes: [{ name: 'agy', launch: { kind: 'agy', environment: {} } }, { name: 'claude', launch: { kind: 'claude', environment: {} } }] as unknown as FleetRuntime[],
    accounts: [{ name: 'agy-a', runtime: 'agy' }, { name: 'cl-a', runtime: 'claude' }] as AgentRegistry['accounts'],
    roles: [{ name: 'worker', accounts: ['agy-a', 'cl-a'], concurrency: 2 }] as AgentRegistry['roles'] };
  // The real checkout's origin is unreachable for the first pass: its fetch fails for real.
  const coordinator = await gitRepo({ label: 'fetch-fails', files: { 'README.md': 'base\n' }, origin: true });
  const reachable = coordinator.origin;
  coordinator.git('remote', 'set-url', 'origin', `${reachable}-missing`);
  const t0 = Date.parse('2030-01-01T00:00:00Z');
  let now = t0;
  const item = workFixture({ id: 'one', key: 'GY-1', priority: 1, createdAt: new Date(t0 - 3_600_000).toISOString(), updatedAt: new Date(t0).toISOString(), stageEnteredAt: new Date(t0).toISOString() });
  const launches: { exclude: string[]; base: string | null; error: string | null }[] = [];
  const state = emptyDaemonState(config);
  const effects = loopEffects({
    credentials: async list => Object.fromEntries(list.map(entry => [entry.name, { available: true, reason: null }])),
    snapshot: async () => ({ work: launches.some(launch => launch.base) ? [] : [item], now: new Date(now).toISOString() }),
    registry: async () => registry,
    // The account is chosen and its runtime named before the launcher prepares the worktree, as dispatchWork does.
    dispatch: async (_work, _profile, _agents, snapshot, launch) => {
      launch?.onRuntime?.('agy');
      const entry = { exclude: launch?.exclude ?? [], base: null as string | null, error: null as string | null };
      launches.push(entry);
      try { entry.base = await cycleBaseTip(coordinator.root, 'main', snapshot.now, workerCommand); }
      catch (error) { entry.error = String((error as Error).message); throw error; }
      return { epoch: 1, run: 'run-1', runtime: 'agy', runtimeStartedAt: snapshot.now };
    },
  });
  const pass = async (at: number) => { now = at; await runCycle(config, state, effects, () => now, undefined, () => {}); for (let wait = 0; wait < 200 && !Object.values(state.actions).some(action => action.kind === 'dispatch' && action.state !== 'started'); wait += 1) await new Promise(resolve => setTimeout(resolve, 10)); };
  await pass(t0);
  assert.equal(launches.length, 1, 'the first pass dispatched the item');
  assert.match(launches[0]!.error ?? '', /origin\/main|fetch/i, 'its fetch of origin/main failed for real');
  const dispatch = Object.values(state.actions).find(action => action.kind === 'dispatch')!;
  assert.equal(dispatch.state, 'failed');
  assert.match(dispatch.detail, /retried next cycle/);
  assert.deepEqual(state.launchBackoff, {}, 'a failed fetch is a host step failure: no runtime or account is backed off for the item');
  coordinator.git('remote', 'set-url', 'origin', reachable);
  await pass(t0 + 30_000);
  assert.equal(launches.length, 2, 'the item is dispatched again on the very next pass, inside any back-off window');
  assert.deepEqual(launches[1]!.exclude, [], 'the chosen account stays eligible');
  assert.equal(launches[1]!.base, coordinator.head, 'the retry launched on the current origin/main');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { loadMasterConfig } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { Launcher, runCycle } from '../src/daemon/cycle.js';
import { dispatchKey } from '../src/daemon/reconcile.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { isSlotWait } from '../src/daemon/master-stalled-delivery.js';
import { LoginHomeRefusedError } from '../src/login-home.js';
import { clearRuns } from '../src/runner/registry.js';
import { runLogLines, watchAssignment } from '../src/session-watch.js';
import type { HeadlessExec } from '../src/headless-session.js';
import type { WorkerProfile } from '../src/master/profiles.js';
import { dispatchWorkerProfile, dispatchWorkItem, setupDispatchMaster } from './helpers/dispatch-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { loopConfig, loopConfigWithToken, loopEffects } from './helpers/loop-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5495: the loop retried one item on every cycle and launched none of the items behind it, for as
// long as that item's launch kept ending on a refusal the loop waits on. GY-3149 gives a freed worker
// slot to the highest-priority waiting item, and read every 'waiting' dispatch as a wait for a slot. A
// wait for a usable login is recorded 'waiting' too (GY-5056), as are a refused login home (GY-5115)
// and a load wait (GY-5074), so the top item's own wait held every lower-priority item out of a slot.

const proof = 'unit:sre-fault-pinned';
const clock = Date.parse('2030-01-01T12:00:00Z');
const available = async <T extends { name: string }>(list: T[]) => Object.fromEntries(list.map(entry => [entry.name, { available: true, reason: null }]));

test(`${proof} — a priority-0 item whose every account has no usable login waits and is retried each cycle, while the priority-1 item launches in the same cycle`, async t => {
  t.after(() => { clearRuns(); });
  const scratch = await temporaryDirectory('gy-5495-login-wait');
  const root = await temporaryDirectory('repo', scratch);
  const credentials = await temporaryDirectory('credentials', scratch);
  const { git } = await gitRepo({ root, files: { 'README.md': 'Fixture.\n' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const base = git('rev-parse', 'HEAD');
  const workerCredential = await setupDispatchMaster(root, credentials);
  const host = (await loadMasterConfig(root)).hostId!;
  // Two Claude accounts of the worker role, each logged in.
  const names = ['claude-a', 'claude-b'];
  const homes = Object.fromEntries(await Promise.all(names.map(async name => {
    const home = join(scratch, 'logins', name);
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `${name}-access` } }), { mode: 0o600 });
    return [name, home] as const;
  })));
  const registry = memoryRegistry();
  registry.mutate('apply', {
    runtimes: [{ name: 'claude', launch: { kind: 'claude', args: [], environment: {}, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: null, loginFile: '.credentials.json' } }],
    models: [{ name: 'opus', id: 'claude-opus-4-6' }],
    accounts: names.map(name => ({ name, runtime: 'claude', model: 'opus', credential: { host, home: homes[name] } })),
    roles: [{ name: 'worker', accounts: names, concurrency: 2 }],
    reason: 'two Claude accounts of the worker role',
  });
  const workers = ['w1', 'w2'].map(name => dispatchWorkerProfile(name, { kind: 'claude', credentialFile: workerCredential }));
  await writeFile(join(root, '.mainworks', 'master.json'), JSON.stringify({ ...await loadMasterConfig(root), workers }), { mode: 0o600 });
  const master = await loadMasterConfig(root);
  const items = [dispatchWorkItem('GY-1', { title: 'Ordinary item', priority: 1 }), dispatchWorkItem('GY-0', { title: 'Hotfix', priority: 0 })];
  const [ordinaryItem, hotfix] = items as [typeof items[0], typeof items[0]];

  // The supervisor's stand-in. GY-0's Builder is placed on a build machine where both accounts are
  // shared with the owner's sign-in, so each of its sessions ends at once on the login home's refusal,
  // logged as the supervisor logs a run. Any other Builder runs.
  const starts: string[] = [];
  let shared = true;
  const headless: HeadlessExec = async (_command, args, options) => {
    const key = watchAssignment(args)!.key, account = basename(options.env.CLAUDE_CONFIG_DIR!);
    starts.push(`${key} on ${account}`);
    if (key === hotfix.key && shared) {
      const line = `mainworks: ${account} is shared with the owner's sign-in: Builders for it run only on ${host} while ${account} has a live session outside the lease on ${host}`;
      const stderr = Readable.from([`${line}\n`]);
      runLogLines(stderr, 'stderr', options.env.MAINWORKS_RUN_LOG!);
      await once(stderr, 'end');
      throw Object.assign(new Error(`node exited with code 1: ${line}`), { output: line });
    }
    return new Promise<string>(() => {});
  };
  // What each launch claimed and gave back: a claim is kept only by a session that runs.
  const claimed: Record<string, number> = {}, released: Record<string, number> = {};
  const count = (tally: Record<string, number>, key: string) => { tally[key] = (tally[key] ?? 0) + 1; };
  const probe = { registry: registry.client, quota: false as const, cacheMs: 0, smoke: async () => ({ ok: true, error: null }) };
  // The loop's dispatch step with the real dispatchWork, as the production loop plugs it in.
  const effects = loopEffects({
    credentials: available,
    snapshot: async () => ({ work: items, now: new Date(clock).toISOString() }),
    dispatch: (item, profile, _agents, read, launch) => dispatchWork(root, item, profile, {
      allWork: read.work, observedAt: read.now, probe, remoteHost: async () => null, verificationMaps: async () => [], startupMs: 30, headless,
      prepare: async () => { count(claimed, item.key); return { epoch: item.epoch + 1, path: root, base }; },
      release: async (_root, key) => { count(released, key); },
      ...launch,
    }),
  });
  const state = emptyDaemonState(master), launcher = new Launcher();
  const cycle = async () => { await runCycle(master, state, effects, () => clock, launcher, () => {}); await launcher.idle(); };
  const action = (item: typeof items[0]) => state.actions[dispatchKey(item)];
  /** The Builders the registry holds live, oldest first. */
  const builders = () => registry.current().sessions.filter(session => session.role === 'worker' && !session.endedAt).map(session => `${session.work} on ${session.account}`);

  // The first cycle: the hotfix passes over both accounts and waits for a usable login; the ordinary item launches beside it.
  await cycle();
  assert.equal(action(hotfix)?.state, 'waiting', action(hotfix)?.detail);
  assert.match(action(hotfix)!.detail, /^Dispatch of GY-0 waits for a usable login, retried next cycle: .*claude-b is shared with the owner's sign-in: Builders for it run only on /);
  assert.equal(isSlotWait(action(hotfix)!.detail), false, 'a wait for a usable login is no worker slot wait');
  assert.deepEqual(starts.slice(0, 2), ['GY-0 on claude-a', 'GY-0 on claude-b'], 'both accounts are tried for the hotfix and each of its sessions ends on the refusal');
  assert.deepEqual(registry.current().sessions.filter(session => session.work === 'GY-0').map(session => session.endReason),
    ['claude-a', 'claude-b'].map(account => `worker launch for GY-0 failed: mainworks: ${account} is shared with the owner's sign-in: Builders for it run only on ${host} while ${account} has a live session outside the lease on ${host}`),
  'each registry session is given back with the refusal, as the incident logged it');
  assert.equal(action(ordinaryItem)?.state, 'done', action(ordinaryItem)?.detail);
  assert.match(action(ordinaryItem)?.detail ?? '', /^Dispatched GY-1 to claude-[ab] \(claude\); the worker launcher claimed under w2-principal$/, 'the priority-1 item takes a slot in the cycle the hotfix waits');
  assert.equal(starts.length, 3, `one session starts for the ordinary item: ${starts.join(' | ')}`);
  assert.deepEqual(builders(), [starts[2]], 'the ordinary item\'s Builder holds the registry\'s one live worker session');
  assert.deepEqual([claimed, released], [{ 'GY-0': 2, 'GY-1': 1 }, { 'GY-0': 2 }], 'only the running Builder keeps its claim');
  assert.deepEqual(state.launchBackoff, {}, 'the wait places no launch back-off');
  assert.deepEqual(state.failureRuns, {}, 'the wait places no strike');

  // The next cycle retries the hotfix alone; the running item is not dispatched again.
  await cycle();
  assert.equal(action(hotfix)?.state, 'waiting', action(hotfix)?.detail);
  assert.equal(action(hotfix)?.attempts, 2, 'the hotfix is retried each cycle until a login is usable');
  assert.deepEqual(starts.slice(3).sort(), ['GY-0 on claude-a', 'GY-0 on claude-b'], `only the hotfix's two sessions were tried again: ${starts.join(' | ')}`);
  assert.deepEqual(builders(), [starts[2]], 'the ordinary item\'s Builder keeps running');
  assert.deepEqual([claimed, released], [{ 'GY-0': 4, 'GY-1': 1 }, { 'GY-0': 4 }], 'a running item is not dispatched twice');

  // Inverse: the owner's session on the shared sign-in ends, and the hotfix launches on the next cycle's retry.
  shared = false;
  await cycle();
  assert.equal(action(hotfix)?.state, 'done', action(hotfix)?.detail);
  assert.match(action(hotfix)?.detail ?? '', /^Dispatched GY-0 to claude-[ab] \(claude\); the worker launcher claimed under w1-principal$/);
  assert.equal(starts.length, 6, `the hotfix's session now runs: ${starts.join(' | ')}`);
  assert.match(starts[5]!, /^GY-0 on claude-[ab]$/);
  assert.deepEqual(builders(), [starts[2], starts[5]], 'both Builders hold a live registry session');
  assert.deepEqual([claimed, released], [{ 'GY-0': 5, 'GY-1': 1 }, { 'GY-0': 4 }], 'the hotfix keeps the claim its running session took');
});

// The other waits the dispatch step records, each with the refusal its own step records. Only a wait for a
// worker slot holds the items behind it (GY-3149, which freed-slot-priority.test.ts pins as well).
for (const [wait, refusal, holds] of [
  ['a refused login home', () => new LoginHomeRefusedError('/outside/refused-home', 'login home lead-a answered 403: home /outside/refused-home is outside allowed login homes'), false],
  ['machine load headroom', () => Object.assign(new Error(`no machine has load headroom for a new Builder: lead-host load 9 on 8 cores`), { loadWait: 'lead-host load 9 on 8 cores' }), false],
  ['a worker slot', () => Object.assign(new Error('role worker is at its concurrency limit (5 of 5 live)'), { roleAtCapacity: 'role worker is at its concurrency limit (5 of 5 live)' }), true],
] as const) {
  test(`${proof} — a priority-0 item waiting for ${wait} ${holds ? 'holds' : 'does not hold'} the priority-1 item back`, async () => {
    const { credentialFile } = await loopConfigWithToken('gy-5495-waits');
    const profile = (name: string): WorkerProfile => ({ name, principal: `${name}-principal`, agentName: `agent-${name}`, mode: 'launch', kind: 'codex', credentialFile, agentArgs: [], approvals: 'auto', environment: {} });
    const master = loopConfig({ credentialFile, workers: [profile('w1'), profile('w2')] });
    const items = [workFixture({ key: 'GY-1', priority: 1 }), workFixture({ key: 'GY-0', priority: 0 })];
    const launched: string[] = [];
    let tries = 0;
    const effects = loopEffects({
      credentials: available,
      snapshot: async () => ({ work: items, now: new Date(clock).toISOString() }),
      dispatch: async item => { if (item.key === 'GY-0') { tries++; throw refusal(); } launched.push(item.key); },
    });
    const state = emptyDaemonState(master), launcher = new Launcher();
    for (let cycle = 0; cycle < 2; cycle++) { await runCycle(master, state, effects, () => clock, launcher, () => {}); await launcher.idle(); }
    const waiting = state.actions[dispatchKey(items[1]!)]!;
    assert.equal(waiting.state, 'waiting', waiting.detail);
    assert.equal(tries, 2, 'the item is retried each cycle');
    assert.equal(isSlotWait(waiting.detail), holds, waiting.detail);
    assert.deepEqual(launched, holds ? [] : ['GY-1']);
  });
}

import { legacyName } from '../bin/legacy-names.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loopEffects, loopState } from './helpers/loop-fixture.js';
import { launchCooldownAttention } from '../src/cli/master-status.js';
import { checkAccountLive } from '../src/fleet.js';
import { daemonEffects } from '../src/daemon/effects-production.js';
import { cliCallMark, workerRunsDirectory } from '../src/headless-session.js';
import { readOnlyMountWrapper } from '../src/master/confinement.js';
import { loadMasterConfig } from '../src/master/config.js';
import { workerRunHandle } from '../src/master/dispatch.js';
import { workerLaunchHealth } from '../src/daemon/worker-launch-health.js';
import { earlyExitKey, itemFailures } from '../src/daemon/repeated-failure.js';
import { dispatchKey } from '../src/daemon/reconcile.js';
import { masterCauses } from '../src/daemon/master-stalled-delivery.js';
import { liveRun } from '../src/runner/registry.js';
import { coordinationSnapshot, type CoordinationRounds } from '../src/server/work-view.js';
import { runCycle, type Cycle } from '../src/daemon/cycle.js';
import type { DaemonState } from '../src/daemon/state.js';
import type { MasterConfig } from '../src/master/profiles.js';
import type { Work } from '../src/model.js';

// GY-5069: in 6 h, 112 attempts ended with the agent exiting code 0 or 1 while its lease was live, on four
// items, and each was charged to the item. A session that ends within two minutes of launch with no commit
// and no Mainworks call is a launch failure of its account on its host instead — inside dispatch's startup
// observation as much as after it.
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const admin = { id: 'fixture-admin', role: 'admin' as const }, coordinator = { id: 'mainworks-master', role: 'coordinator' as const };
type Account = { name: string; kind: string; afterWait?: string; wait?: boolean };

async function createItem(workers: HeadlessWorkers, title: string) {
  const created = await workers.api(admin, 'POST', 'work', {
    title, why: 'Launch faults must not count against work.', simplest: 'Cool the account.', type: 'chore', priority: 1,
    criteria: [{ id: 'AC-1', text: 'The worker submits its change.', proofs: ['e2e:create-work-item'] }], policy: { checks: ['test'], review: false },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const ready = await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'Exercise quick exits' });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  return workers.stored(created.body.id);
}

/** The loop's stored item once nothing of its attempt is live. */
async function settled(workers: HeadlessWorkers, id: string) {
  let item = await workers.stored(id);
  for (let n = 0; n < 2000 && (item.lease || liveRun(workers.agentName)); n++) { await new Promise(resolve => setTimeout(resolve, 15)); item = await workers.stored(id); }
  assert.equal(item.lease, null, 'the attempt ended');
  return coordinationSnapshot({ work: [item] }).work[0]!;
}

/** One attempt on `account` through the real dispatch and `watch` supervisor, outside the loop's steps: its runtime starts, then ends as its stub says once released. */
async function attempt(workers: HeadlessWorkers, work: Work, account: string) {
  const launched = await workers.dispatch(work, startupOn(name => name === account ? join(workers.homes.get(account)!, 'started.json') : null), { accounts: [account] });
  // The loop records the launch's initial head and runtime start on the session, as daemon/cycle.ts does.
  const profile = (await loadMasterConfig(workers.root)).workers[0]!;
  const handle = (outcome: string | null) => ({ ...workerRunHandle(work, profile, workers.hostId, { epoch: launched.epoch, run: launched.run!, runtime: launched.runtime!, account, outcome }),
    initialHead: launched.initialHead, runtimeStartedAt: launched.runtimeStartedAt });
  const recorded = await workers.api(coordinator, 'POST', `work/${work.id}/session`, handle(null));
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  await writeFile(join(workers.homes.get(account)!, 'release'), '');
  const item = await settled(workers, work.id);
  const finished = await workers.api(coordinator, 'POST', `work/${work.id}/session`, handle('the agent process exited'));
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  return { item, session: item.sessions!.find(session => session.id === `${profile.principal}:${launched.epoch}`)!, epoch: launched.epoch };
}

/** One loop cycle over the item with the production close and dispatch effects: the dispatch effect is the fixture's real dispatch under the cycle's own `exclude`. */
async function cycle(workers: HeadlessWorkers, config: MasterConfig, state: DaemonState, id: string, options: { startup: NonNullable<Parameters<HeadlessWorkers['dispatch']>[1]>; accounts?: string[]; refuseBrokenMark?: boolean }) {
  let excluded: string[] = [], account: string | null = null;
  const snapshot = async () => ({ work: [await workers.stored(id)], now: new Date().toISOString() });
  const production = daemonEffects(workers.root, config, { snapshot, mutate: async () => { throw new Error('unexpected mutation'); } });
  await runCycle(config, state, loopEffects({
    snapshot, registry: production.registry, sessionScreen: production.sessionScreen, workerRunRecord: production.workerRunRecord, worktreeState: production.worktreeState, markAccountBroken: options.refuseBrokenMark ? async () => { throw new Error('registry refused the observation'); } : production.markAccountBroken,
    recordSession: async (work, handle) => { const result = await workers.api(coordinator, 'POST', `work/${work.id}/session`, handle); assert.equal(result.status, 200, JSON.stringify(result.body)); },
    dispatch: async (_work, _profile, _agents, _snapshot, launch) => {
      excluded = [...launch?.exclude ?? []];
      const launched = await workers.dispatch(await workers.stored(id), options.startup, { onRuntime: launch?.onRuntime, ...(options.accounts ? { accounts: options.accounts } : { exclude: excluded }) });
      account = launched.account?.environment ?? null;
      return launched;
    },
  }));
  return { excluded, account };
}

async function fixture(label: string, accounts: Account[]) {
  const workers = await headlessWorkers(label, 120, `quick-${label}`, false);
  await workers.configure(accounts);
  const config = await loadMasterConfig(workers.root), state = loopState(config);
  const health = async (item: Work, session: NonNullable<Work['sessions']>[number], clock = Date.now()) => {
    const effects = daemonEffects(workers.root, config, { snapshot: async () => ({ work: [item], now: new Date().toISOString() }), mutate: async () => { throw new Error('unexpected mutation'); } });
    return workerLaunchHealth({ config, state, effects, clock } as Cycle, item, session);
  };
  return { workers, config, state, health };
}

test('unit:quick-exit-cools-account — a quick exit 0 and a quick exit 1 with no commit and no CLI call cool the account on its host, charge no strike and relaunch elsewhere, inside dispatch\'s startup observation as after it; lead status names each', { timeout: 300_000 }, async () => {
  // The registry takes the first account of the role the loop did not exclude. `next` sits behind the account used first
  // and ahead of the rest, so a relaunch reaches `next` only while every cooldown so far is passed to the registry.
  const { workers, config, state, health } = await fixture('cools', [
    { name: 'at-once-one', kind: 'codex', afterWait: `console.error('panic: runtime failed to start its model client'); process.exit(1);` },
    { name: 'next', kind: 'cursor' },
    { name: 'at-once-zero', kind: 'claude', afterWait: `console.log('Nothing to do here.'); process.exit(0);` },
    { name: 'quick-zero', kind: 'claude', wait: true, afterWait: `console.log('Nothing to do here.'); process.exit(0);` },
    { name: 'quick-one', kind: 'codex', wait: true, afterWait: `console.error('TypeError: cannot read properties of undefined'); process.exit(1);` },
  ]);
  try {
    const cooledAccounts: string[] = [];
    for (const [account, code, said] of [
      ['at-once-one', 'the codex worker exited at once', 'panic: runtime failed to start its model client'],
      ['at-once-zero', 'code 0', 'Nothing to do here.'],
      ['quick-zero', 'code 0', 'Nothing to do here.'],
      ['quick-one', 'code 1', 'TypeError: cannot read properties of undefined'],
    ] as const) {
      const work = await createItem(workers, `Quick ${account}`);
      const startup = account.startsWith('quick') ? startupOn(name => name === account ? join(workers.homes.get(account)!, 'started.json') : null) : startupOn();
      // The loop's own dispatch step launches the account; one that exits inside the startup observation fails that dispatch.
      await cycle(workers, config, state, work.id, { startup, accounts: [account] });
      if (account.startsWith('quick')) { await writeFile(join(workers.homes.get(account)!, 'release'), ''); await settled(workers, work.id); }
      if (account === 'at-once-one') {
        assert.ok(state.launchCooldowns[`${account}@${workers.hostId}`], `the dispatch step itself cools ${account}: ${JSON.stringify(state.launchCooldowns)}`);
        const dispatch = Object.entries(state.actions).find(([key]) => key.startsWith(`dispatch:${work.id}:`))![1];
        assert.equal(dispatch.state, 'done', 'a cooled account is not a failed dispatch: the Lead is not woken for it');
        assert.match(dispatch.detail, /ended at once: .*with no commit and no Mainworks call.*; the account is cooled down on this host and the item is relaunched off it$/);
      }
      // The next cycle judges the ending at session end and relaunches.
      const { excluded, account: ran } = await cycle(workers, config, state, work.id, { startup });
      const cooled = state.launchCooldowns[`${account}@${workers.hostId}`];
      assert.ok(cooled, JSON.stringify(state.launchCooldowns));
      const left = Date.parse(cooled.until) - Date.now();
      assert.ok(left > 13 * 60_000 && left <= 15 * 60_000, `the account is cooled down on the host for 15 minutes (${Math.round(left / 60_000)} left)`);
      assert.equal(cooled.failures.length, 1, 'the ending counts once');
      assert.match(cooled.reason, new RegExp(`the \\w+ session on ${account} ended \\d+s after launch \\(${code}\\) with no commit and no Mainworks call; it last said: .*${said}`));
      const item = await workers.stored(work.id);
      assert.deepEqual(itemFailures(item, state.actions), [], 'the attempt ends without a strike');
      assert.deepEqual(state.launchBackoff, {}, 'the item is not backed off');
      assert.deepEqual(masterCauses([item], state.actions, state.failureRuns, Date.now()).filter(cause => /ended \d+s after launch/.test(cause.detail)), [], 'nothing of it wakes the Lead');
      // AC-3: lead status names the cooled account and host, with its reason and end time.
      const line = launchCooldownAttention(state, Date.now()).find(entry => entry.subject === `account ${account} on ${workers.hostId}`);
      assert.ok(line, JSON.stringify(launchCooldownAttention(state, Date.now())));
      assert.ok(line.text.includes(cooled.until) && line.text.includes(said), line.text);
      // The loop keeps every cooled account off this host, and the registry takes the first account it did not exclude.
      cooledAccounts.push(account);
      for (const cooledAccount of cooledAccounts) assert.ok(excluded.includes(cooledAccount), `the loop keeps ${cooledAccount} off this host: ${JSON.stringify(excluded)}`);
      assert.equal(ran, 'next', `the item is relaunched on the first account the loop did not exclude, not on ${account}`);
      assert.equal(item.submission?.epoch, 2, 'the relaunched attempt ran to its submission');
      // The loop closed the session on that failure; judged again (once its close action is pruned) it counts nothing more and charges nothing.
      const closed = coordinationSnapshot({ work: [item] }).work[0]!.sessions!.find(session => session.id === `worker-a:1`)!;
      assert.match(closed.outcome ?? '', /with no commit and no Mainworks call/);
      assert.equal(await health(item, closed), null);
      assert.equal(state.launchCooldowns[`${account}@${workers.hostId}`]!.failures.length, 1, 'the ending counts once');
      assert.deepEqual(itemFailures(item, state.actions), [], 'still no strike');
    }
    assert.deepEqual(launchCooldownAttention(state, Date.now() + 16 * 60_000), [], 'the cooldown ends after 15 minutes');
  } finally { await workers.stop(); }
});

test('unit:quick-exit-cools-account — a session that calls the CLI, commits or runs past two minutes is unaffected; three launch failures in an hour mark the account broken until its live check passes', { timeout: 300_000 }, async () => {
  const callsCli = `try { execFileSync(process.execPath, [${JSON.stringify(launcher)}, 'status', process.argv.join(' ').match(/GY-\\d+/)[0]], { stdio: 'ignore' }); } catch {}`;
  const commits = `fs.writeFileSync('early.txt', 'x'); execFileSync('git', ['add', '-A']); execFileSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@example.invalid', 'commit', '-qm', 'early']);`;
  const { workers, config, state, health } = await fixture('broken', [
    { name: 'calls-cli', kind: 'claude', wait: true, afterWait: `${callsCli} process.exit(1);` },
    { name: 'commits', kind: 'claude', wait: true, afterWait: `${commits} process.exit(1);` },
    { name: 'long', kind: 'codex', wait: true, afterWait: `console.error('panic: runtime failed to start its model client'); process.exit(1);` },
    { name: 'calls-cli-at-once', kind: 'claude', afterWait: `${callsCli} process.exit(1);` },
    { name: 'commits-at-once', kind: 'claude', afterWait: `${commits} process.exit(1);` },
    { name: 'flaky', kind: 'codex', afterWait: `console.error('panic: runtime failed to start its model client'); process.exit(1);` },
  ]);
  try {
    for (const account of ['calls-cli', 'commits']) {
      const ended = await attempt(workers, await createItem(workers, `Unaffected ${account}`), account);
      const reason = await health(ended.item, ended.session);
      assert.doesNotMatch(reason ?? '', /no Mainworks call/, `${account}: ${reason}`);
      assert.deepEqual(state.launchCooldowns, {}, `${account} is not cooled`);
    }
    // The call's mark sits in the session's own worktree, under the directory its install's layout ignores (Git never
    // shows, commits or cleans it). It is the one place a confined session can write: its confinement binds the
    // worktree writable and keeps the run record's directory, under the read-only checkout, unwritable.
    await rm(join(workers.homes.get('calls-cli')!, 'release'));
    const call = await attempt(workers, await createItem(workers, 'Where the mark sits'), 'calls-cli');
    const space = call.item.workspaces!.find(space => space.epoch === call.epoch)!, mark = cliCallMark(space.path, workers.root, call.epoch);
    assert.equal(mark, join(space.path, '.mainworks', `cli-called-${call.epoch}`));
    assert.ok(existsSync(mark), `the CLI call left its mark: ${mark}`);
    git(space.path, 'check-ignore', '-q', mark);
    assert.ok(!git(space.path, 'status', '--porcelain').includes('cli-called'), 'Git does not show the mark');
    const wrapper = readOnlyMountWrapper({ coordinatorRoot: workers.root, sessionDirectory: space.path }), bound = (word: string) => wrapper.flatMap((entry, at) => entry === word ? [wrapper[at + 1]!] : []);
    assert.ok(bound('--bind').includes(realpathSync(space.path)), `the session's confinement binds its worktree writable: ${bound('--bind').join(' ')}`);
    const runs = realpathSync(workerRunsDirectory(workers.root));
    assert.ok(!bound('--bind').some(path => path === runs || path.startsWith(`${runs}/`)), 'and no run record directory writable');
    // A session that ran past two minutes before the same ending is unaffected too.
    const long = await attempt(workers, await createItem(workers, 'Unaffected long run'), 'long');
    const started = new Date(Date.parse((long.item as Work & CoordinationRounds).attemptEnd!.endedAt!) - 3 * 60_000).toISOString();
    await health(long.item, { ...long.session, startedAt: started, runtimeStartedAt: started });
    assert.deepEqual(state.launchCooldowns, {}, 'a session past two minutes is not cooled');
    // With no effect that reads a run record or marks an account (a session this installation holds no durable record of),
    // the same quick exit keeps its failed launch on the item, as before this rule.
    const bare = loopState(config);
    const bareReason = await workerLaunchHealth({ config, state: bare, effects: loopEffects({ sessionScreen: async () => '' }), clock: Date.now() } as Cycle, long.item, long.session);
    assert.match(bareReason ?? '', /worker exited unsuccessfully \(code 1\)/);
    assert.equal(bare.actions[earlyExitKey(long.item)]?.state, 'failed', 'charged to the item');
    assert.deepEqual(bare.launchCooldowns, {}, 'no account is cooled');
    // Inside the startup observation too: a session that called the CLI or committed keeps its failed launch on the item.
    for (const [account, kind] of [['calls-cli-at-once', 'claude'], ['commits-at-once', 'claude']] as const) {
      const work = await createItem(workers, `Charged ${account}`);
      await cycle(workers, config, state, work.id, { startup: startupOn(), accounts: [account] });
      assert.deepEqual(state.launchCooldowns, {}, `${account} is not cooled`);
      assert.equal(state.launchBackoff[`${kind}:${work.id}`]?.failures, 1, `${account} keeps its failed launch on the item`);
      assert.equal(state.actions[earlyExitKey(work)]?.state, 'failed', `${account} is charged to the item`);
    }
    // The registry refuses the third failure's broken mark: the cooldown and the no-strike ending hold all the same, and the next failure marks the account.
    for (let n = 1; n <= 4; n++) {
      const work = await createItem(workers, `Flaky ${n}`);
      await cycle(workers, config, state, work.id, { startup: startupOn(), accounts: ['flaky'], ...(n === 3 ? { refuseBrokenMark: true } : {}) });
      assert.equal(state.launchCooldowns[`flaky@${workers.hostId}`]!.failures.length, n);
      assert.deepEqual(itemFailures(await workers.stored(work.id), state.actions), [], `launch failure ${n} charges no strike`);
      const account = (await workers.registry.snapshot(workers.hostId)).accounts.find(entry => entry.name === 'flaky')!;
      assert.equal(account.quota === 'broken', n === 4, `after ${n} launch failures: ${account.quota}`);
      if (n === 4) assert.match(account.reason ?? '', /panic: runtime failed to start its model client/, 'the last output is the reason');
    }
    const doc = await workers.registry.document(coordinator);
    const flaky = doc.accounts.find(entry => entry.name === 'flaky')!;
    const quota = await checkAccountLive(flaky, doc.runtimes.find(runtime => runtime.name === flaky.runtime)!);
    assert.equal(quota.state, 'available', 'its live check passes');
    await workers.registry.observe(coordinator, { host: workers.hostId, observations: [{ account: flaky.name, quota }] }, crypto.randomUUID());
    assert.equal((await workers.registry.snapshot(workers.hostId)).accounts.find(entry => entry.name === 'flaky')!.quota, 'available', 'a passing live check clears broken');
  } finally { await workers.stop(); }
});

test('unit:quick-exit-cools-account — the CLI-call mark is where Git ignores state on the legacy and the fresh layout, so a worker never commits it, its worktree is still removed and a mirror never cleans it', async () => {
  for (const [name, other] of [[`.${legacyName}`, '.mainworks'], ['.mainworks', `.${legacyName}`]] as const) {
    // An install's layout names its state directory once: the checkout's `.gitignore` ignores that name alone.
    const root = join(await temporaryDirectory(`quick-mark-${name.slice(1)}`), 'checkout');
    await gitRepo({ root, files: { 'README.md': 'Fixture.\n', '.gitignore': `${name}/\n` } });
    mkdirSync(join(root, name), { recursive: true });
    const worktree = join(root, name, 'worktrees', 'GY-1-1');
    git(root, 'worktree', 'add', '-q', '--detach', worktree, 'main');
    const mark = cliCallMark(worktree, root, 1);
    assert.equal(mark, join(worktree, name, 'cli-called-1'), `${name}: the mark sits under the layout's own directory`);
    // Written as the CLI's request helper writes it (src/cli/context.ts).
    mkdirSync(dirname(mark), { recursive: true, mode: 0o700 });
    await writeFile(mark, '');
    git(worktree, 'check-ignore', '-q', mark);
    assert.equal(git(worktree, 'status', '--porcelain'), '', `${name}: Git does not show it`);
    git(worktree, 'add', '-A');
    assert.equal(git(worktree, 'diff', '--cached', '--name-only'), '', `${name}: a worker's git add -A does not stage it`);
    git(worktree, 'clean', '-fdq', '-e', 'node_modules');
    assert.ok(existsSync(mark), `${name}: a build machine's mirror clean keeps it`);
    git(root, 'worktree', 'remove', worktree);
    // The other name is not ignored there: the mark must follow the layout, not one hard-coded name.
    const second = join(root, name, 'worktrees', 'GY-1-2');
    git(root, 'worktree', 'add', '-q', '--detach', second, 'main');
    mkdirSync(join(second, other), { recursive: true });
    await writeFile(join(second, other, 'cli-called-2'), '');
    assert.equal(git(second, 'status', '--porcelain'), `?? ${other}/`, `${name}: a mark under ${other} would be untracked`);
  }
});

test('unit:quick-exit-cools-account — when a cooled account is excluded and every other worker account is only waiting for capacity, dispatch waits for a slot with no back-off or wake; a logged-out account still fails', { timeout: 300_000 }, async () => {
  const { workers, config, state } = await fixture('capacity-wait', [
    { name: 'cooled', kind: 'codex', afterWait: `console.error('panic: runtime failed to start its model client'); process.exit(1);` },
    { name: 'busy', kind: 'cursor' },
  ]);
  try {
    // Cap `busy` at 1 live session and occupy it so the only non-cooled account is at its session limit.
    const doc = await workers.registry.document(coordinator);
    await workers.registry.mutate(coordinator, 'apply', {
      runtimes: doc.runtimes, models: doc.models, roles: doc.roles, reason: 'cap busy at 1 session',
      accounts: doc.accounts.map(({ quota: _q, smoke: _s, ...account }) => account.name === 'busy' ? { ...account, maxSessions: 1 } : account),
    }, crypto.randomUUID());
    const held = await workers.registry.select(coordinator, { role: 'worker', host: workers.hostId, work: 'GY-9999', group: null, principal: 'worker-a', exclude: ['cooled'], observations: [] }, crypto.randomUUID());
    assert.equal(held.selected, true, JSON.stringify(held));
    assert.equal(held.session?.account, 'busy');

    const work = await createItem(workers, 'Wait while other account is busy');
    // First cycle launches on `cooled`, which exits at once and cools down on this host.
    await cycle(workers, config, state, work.id, { startup: startupOn(), accounts: ['cooled'] });
    assert.ok(state.launchCooldowns[`cooled@${workers.hostId}`], 'cooled account is in launchCooldowns');

    // Next cycle excludes `cooled`; `busy` is at its session limit -> must wait for a worker slot, not fail or back off.
    await cycle(workers, config, state, work.id, { startup: startupOn() });
    const latest = await workers.stored(work.id);
    const dispatch = state.actions[dispatchKey(latest)]!;
    assert.equal(dispatch.state, 'waiting', `expected slot wait, got ${dispatch.state}: ${dispatch.detail}`);
    assert.match(dispatch.detail, /^Dispatch of \S+ waits for a worker slot \(free when a live session ends\)/);
    assert.deepEqual(state.launchBackoff, {}, 'waiting on a cooled + busy pool must not back off the item');
    assert.deepEqual(masterCauses([latest], state.actions, state.failureRuns, Date.now()), [], 'nothing wakes the Lead');

    // GY-5497: when the non-cooled account is logged out, the refusal is still 'no eligible account for worker': it waits and wakes nobody.
    await workers.registry.endSession(coordinator, held.session!.id, { reason: 'fixture done' }, crypto.randomUUID());
    const busyBin = doc.runtimes.find(runtime => runtime.name === 'busy')!.launch.environment!.PATH!.split(':')[0]!;
    await writeFile(join(busyBin, 'cursor-agent'), '#!/bin/sh\necho "Not logged in" >&2\nexit 1\n', { mode: 0o755 });
    await workers.registry.observe(coordinator, { host: workers.hostId, observations: [{ account: 'busy', quota: { loggedIn: false, state: 'unknown', usage: [], resetsAt: null, reason: 'Not logged in' } }] }, crypto.randomUUID());
    await cycle(workers, config, state, work.id, { startup: startupOn() });
    assert.equal(state.actions[dispatchKey(latest)]?.state, 'waiting', `logged-out sibling waits: ${state.actions[dispatchKey(latest)]?.detail}`);
    assert.match(state.actions[dispatchKey(latest)]?.detail ?? '', /no eligible account for worker: .*busy is not logged in/);
    assert.deepEqual(masterCauses([latest], state.actions, state.failureRuns, Date.now()), [], 'nothing wakes the Lead');
  } finally { await workers.stop(); }
});

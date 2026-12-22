import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import { emptyDaemonState, type DaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { apiOk } from './helpers/api.js';
import { until } from './helpers/until.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { chooseSession, type AgentRegistry } from '../src/model/registry.js';
import { accountSchema, modelSchema, roleSchema, runtimeSchema } from '../src/model-boundary/registry.js';
import type { Principal, Work } from '../src/model.js';

const execFileAsync = promisify(execFile);
const run = async (command: string, args: string[]) => (await execFileAsync(command, args)).stdout;

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const repository = 'owner/attempt-idle-stop';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const workerA: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const workerB: Principal = { id: 'worker-b', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, coordinator, workerA, workerB].map(principal => ({ ...principal, token: `${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

let store: Store, url: string;
const ok = (principal: Principal, method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, token(principal), path, { method, body });
const reload = async (id: string) => (await store.list()).find(item => item.id === id)!;

async function initRepo(label: string) {
  const dir = await temporaryDirectory(label);
  await run('git', ['-C', dir, 'init', '-b', 'main']);
  await run('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  await run('git', ['-C', dir, 'config', 'user.name', 'Test']);
  await writeFile(join(dir, 'app.ts'), 'export const v = 0;\n');
  await run('git', ['-C', dir, 'add', '.']);
  await run('git', ['-C', dir, 'commit', '-m', 'init']);
  const head = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim();
  return { dir, head };
}

useTestStore('attempt-stops-after-20-idle-minutes', { leaseSeconds: 40_000, repository, credentials }, ctx => { ({ store, url } = ctx); });

test('e2e:attempt-stops-after-20-idle-minutes — stops an active attempt with no file change for 20 minutes, records the ending, hands off to another account without holding the first, while a file-changing attempt runs on, and an attempt running a test file runs on until 20 minutes after the run ends', async t => {
  await store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');
  const now = Date.now(), minute = 60_000;
  const idleRepo = await initRepo('idle-worktree');
  const activeRepo = await initRepo('active-worktree');
  const testingRepo = await initRepo('testing-worktree');

  const createClaimed = async (title: string, dir: string, head: string, pane: string) => {
    const filed = await ok(operator, 'POST', 'work', {
      why: 'w', simplest: 's', title, type: 'bug',
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:attempt-stops-after-20-idle-minutes'] }],
    }) as Work;
    await ok(operator, 'POST', `work/${filed.id}/ready`, {});
    const claimed = await ok(workerA, 'POST', `work/${filed.id}/claim`, {}) as Work;
    await ok(workerA, 'POST', `work/${filed.id}/workspace`, { epoch: claimed.epoch, host: 'loop-host', path: dir, branch: `mainworks/${filed.key.toLowerCase()}-1` });
    await ok(workerA, 'POST', `work/${filed.id}/session`, {
      id: `${workerA.id}:1`, kind: 'implementation', principal: workerA.id, epoch: claimed.epoch,
      runtime: 'claude', host: 'loop-host', pane, subject: `${filed.key}: ${title}`, state: 'running',
      initialHead: head,
    });
    return claimed;
  };

  const idleItem = await createClaimed('Prints and uses CPU without editing files', idleRepo.dir, idleRepo.head, 'pane-idle');
  const activeItem = await createClaimed('Edits a file every 10 minutes', activeRepo.dir, activeRepo.head, 'pane-active');
  const testingItem = await createClaimed('Runs a slow test file and edits nothing', testingRepo.dir, testingRepo.head, 'pane-testing');
  const claimedNow = Math.max(...[idleItem, activeItem, testingItem].map(item => Date.parse(item.lastAssignment!.claimedAt!)));
  // A second ready item to prove account-a is NOT held and remains eligible for other work.
  const otherItem = await ok(operator, 'POST', 'work', {
    why: 'w', simplest: 's', title: 'Other ready item', type: 'bug',
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:attempt-stops-after-20-idle-minutes'] }],
  }) as Work;

  // Real agent registry with two healthy accounts on the worker role.
  const registry: AgentRegistry = {
    version: 1,
    revision: 1,
    updatedAt: new Date(now).toISOString(),
    refusals: [],
    lastMutation: null,
    runtimes: [runtimeSchema.parse({ name: 'claude', launch: { kind: 'claude' } })],
    models: [modelSchema.parse({ name: 'sonnet', id: 'claude-sonnet' })],
    accounts: [
      { ...accountSchema.parse({ name: 'account-a', runtime: 'claude', model: 'sonnet', credential: { host: 'loop-host', home: '/tmp/a' }, enabled: true, maxSessions: 4 }), quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null, observedAt: new Date(now).toISOString(), observedBy: 'master-loop', source: 'probe' } },
      { ...accountSchema.parse({ name: 'account-b', runtime: 'claude', model: 'sonnet', credential: { host: 'loop-host', home: '/tmp/b' }, enabled: true, maxSessions: 4 }), quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null, observedAt: new Date(now).toISOString(), observedBy: 'master-loop', source: 'probe' } },
    ],
    roles: [roleSchema.parse({ name: 'worker', concurrency: 4, accounts: ['account-a', 'account-b'] })],
    sessions: [],
  };

  const config = loopConfig({
    cliPath: '/bin/mainworks', repository, hostId: 'loop-host', masterAgentName: 'mainworks-master-idle',
    workers: [
      { name: 'worker-a', mode: 'launch', principal: workerA.id, agentName: 'agent-worker-a', kind: 'claude', credentialFile: '/tmp/cred-a' },
      { name: 'worker-b', mode: 'launch', principal: workerB.id, agentName: 'agent-worker-b', kind: 'claude', credentialFile: '/tmp/cred-b' },
    ],
  });

  // Both sessions are actively printing and burning CPU (reported working in Herdr).
  const herdr: { name: string; pane_id: string; agent_status: string }[] = [
    { name: 'agent-worker-a', pane_id: 'pane-idle', agent_status: 'working' },
    { name: 'agent-worker-a-active', pane_id: 'pane-active', agent_status: 'working' },
    { name: 'agent-worker-a-testing', pane_id: 'pane-testing', agent_status: 'working' },
  ];

  // GY-5573: the third Builder runs one node:test file straight through node, as Builders run their affected tests; it changes no file until it ends.
  const scratch = await temporaryDirectory('testing-go'), go = join(scratch, 'go');
  await writeFile(join(testingRepo.dir, 'slow.test.mjs'), [
    "import { test } from 'node:test';",
    "import { existsSync, writeFileSync } from 'node:fs';",
    "test('slow browser spec', async () => {",
    "  writeFileSync(`${process.env.GO}.started`, '');",
    '  for (const deadline = Date.now() + 120_000; !existsSync(process.env.GO) && Date.now() < deadline;) await new Promise(done => setTimeout(done, 20));',
    '});',
    '',
  ].join('\n'));
  await run('git', ['-C', testingRepo.dir, 'add', '.']);
  await run('git', ['-C', testingRepo.dir, 'commit', '-m', 'slow test']);
  const testingHead = (await run('git', ['-C', testingRepo.dir, 'rev-parse', 'HEAD'])).trim();
  const testRun = spawn(process.execPath, ['slow.test.mjs'], { cwd: testingRepo.dir, stdio: 'ignore', env: { ...process.env, GO: go } });
  const testRunClosed = once(testRun, 'close');
  t.after(() => testRun.kill('SIGKILL'));
  await until(() => existsSync(`${go}.started`), 'the test file started');

  // Dynamically import readWorktreeState from effects-session-endings if exported, else use git status/rev-parse.
  const prod = await import('../src/daemon/effects-session-endings.js') as { readWorktreeState?: (path: string, runner: (cmd: string, args: string[], opts?: { timeoutMs?: number }) => Promise<string>) => Promise<{ head: string | null; dirty: string | null } | null> };
  const worktreeState = async (space: { path: string }) => {
    if (prod.readWorktreeState) return prod.readWorktreeState(space.path, run);
    const head = (await run('git', ['-C', space.path, 'rev-parse', 'HEAD'])).trim() || null;
    const out = (await run('git', ['-C', space.path, 'status', '--porcelain'])).trim();
    return { head, dirty: out || null };
  };

  const state: DaemonState = emptyDaemonState(config);
  let clockNow = claimedNow;
  const closed: string[] = [];
  const dispatched: { key: string; profile: string; account: string }[] = [];

  const effects = loopEffects({
    snapshot: async () => {
      const snap = await apiOk(url, token(coordinator), 'work-snapshot', { headers: { 'X-Mainworks-View': 'coordination' } }) as { work: Work[] };
      return { work: snap.work, now: new Date(clockNow).toISOString() };
    },
    registry: async () => registry,
    agents: () => herdr as any,
    herdr: () => ({ agents: herdr as any[], available: true }),
    closeSession: pane => {
      closed.push(pane);
      const idx = herdr.findIndex(entry => entry.pane_id === pane);
      if (idx >= 0) herdr.splice(idx, 1);
    },
    recordSession: async (target, handle) => { await ok(coordinator, 'POST', `work/${target.id}/session`, handle); },
    worktreeState,
    endAttemptBound: async (target, session, why) => {
      await ok(coordinator, 'POST', `work/${target.id}/capacity`, {
        event: 'exhausted', role: 'worker', epoch: session.epoch, cause: 'interrupted',
        profile: session.principal, account: 'account-a', runtime: session.runtime,
        reason: `stopped by the attempt bound: ${why}`.slice(0, 500),
        ending: why.slice(0, 200),
        resetsAt: null,
        partialWork: { state: 'clean', detail: 'no uncommitted changes' },
      });
      return { state: 'clean', detail: 'no uncommitted changes' };
    },
    dispatch: async (target, profile, _agents, _snap, options) => {
      const choice = chooseSession(registry, {
        role: 'worker', host: 'loop-host', work: target.key,
        exclude: options?.exclude ?? [],
      }, clockNow);
      assert.ok(choice.account, `expected an eligible account for ${target.key}: ${choice.reason}`);
      const principal = profile.principal === workerB.id ? workerB : workerA;
      const claimed = await ok(principal, 'POST', `work/${target.id}/claim`, {}) as Work;
      dispatched.push({ key: target.key, profile: profile.principal, account: choice.account.name });
      return { epoch: claimed.epoch, runtime: 'claude', account: { environment: choice.account.name } };
    },
  });

  // 10 minutes: activeItem edits a tracked file; idleItem prints & uses CPU (no file change).
  let spin = 0;
  for (let i = 0; i < 10_000; i++) spin += i;
  assert.ok(spin > 0);
  await writeFile(join(activeRepo.dir, 'app.ts'), 'export const v = 1;\n');
  clockNow = claimedNow + 10 * minute;
  await runCycle(config, state, effects, () => clockNow, undefined, () => {});

  // At 10 minutes, neither attempt is stopped.
  assert.ok((await reload(idleItem.id)).lease, 'idle attempt is still running at 10 minutes');
  assert.ok((await reload(activeItem.id)).lease, 'active attempt is still running at 10 minutes');

  // 20 minutes: activeItem edits the SAME tracked file again (uncommitted); idleItem still changes no file.
  await writeFile(join(activeRepo.dir, 'app.ts'), 'export const v = 2;\n');
  clockNow = claimedNow + 20 * minute;
  await runCycle(config, state, effects, () => clockNow, undefined, () => {});

  const idleAt20 = await reload(idleItem.id);
  assert.equal(idleAt20.lease, null, 'idle attempt is stopped at 20 minutes with lease released');
  assert.equal(idleAt20.pipeline?.attempts?.[0]?.end, 'released', 'idle attempt is recorded released');
  assert.equal(idleAt20.pipeline?.attempts?.[0]?.cause, 'no file change for 20 minutes', 'ending reads "no file change for 20 minutes"');
  assert.equal(idleAt20.sessions?.find(s => s.id === `${workerA.id}:1`)?.state, 'finished', 'stopped session is finished');
  assert.ok(closed.includes('pane-idle'), 'idle session pane was closed');

  // Account-a is NOT held: registry quota is still available, no launch cooldown or backoff.
  assert.equal(registry.accounts.find(a => a.name === 'account-a')?.quota.state, 'available', 'account-a is not held in registry');
  assert.equal(Object.keys(state.launchCooldowns).length, 0, 'no launch cooldown placed on account-a');
  assert.equal(Object.keys(state.launchBackoff).length, 0, 'no launch backoff placed on account-a');
  const otherChoice = chooseSession(registry, { role: 'worker', host: 'loop-host', work: otherItem.key }, clockNow);
  assert.equal(otherChoice.account?.name, 'account-a', 'account-a remains immediately eligible for other work');

  // Next cycle (21 minutes): another account claims idleItem; activeItem keeps running.
  clockNow = claimedNow + 21 * minute;
  await runCycle(config, state, effects, () => clockNow, undefined, () => {});

  const idleRedispatch = dispatched.find(d => d.key === idleItem.key);
  assert.ok(idleRedispatch, 'idle item was dispatched in the next cycle');
  assert.equal(idleRedispatch.account, 'account-b', 'another account (account-b) claimed the item');
  assert.equal(idleRedispatch.profile, workerB.id, 'another worker profile claimed the item');
  const idleAfterRedispatch = await reload(idleItem.id);
  assert.equal(idleAfterRedispatch.epoch, 2, 'idle item advanced to epoch 2');
  assert.equal(idleAfterRedispatch.lease?.owner, workerB.id, 'epoch 2 lease is owned by the next worker');

  // 30 minutes: activeItem creates an untracked file; still runs on!
  await writeFile(join(activeRepo.dir, 'notes.tmp'), 'step 3\n');
  clockNow = claimedNow + 30 * minute;
  await runCycle(config, state, effects, () => clockNow, undefined, () => {});
  assert.ok((await reload(activeItem.id)).lease, 'active attempt changing a file every 10 minutes runs on at 30 minutes');

  // 40 minutes: activeItem edits the same untracked file; still runs on!
  await writeFile(join(activeRepo.dir, 'notes.tmp'), 'step 4\n');
  clockNow = claimedNow + 40 * minute;
  await runCycle(config, state, effects, () => clockNow, undefined, () => {});
  assert.ok((await reload(activeItem.id)).lease, 'active attempt changing an untracked file every 10 minutes runs on at 40 minutes');

  // The attempt running its test file ran on through every cycle so far; its run ends after the 40-minute cycle.
  assert.equal((await reload(testingItem.id)).lease?.epoch, testingItem.epoch, 'an attempt whose test file runs is not stopped while the run lasts');
  assert.ok(!closed.includes('pane-testing'), 'the testing session pane stayed open');
  await writeFile(go, '');
  await testRunClosed;
  assert.equal((await run('git', ['-C', testingRepo.dir, 'rev-parse', 'HEAD'])).trim(), testingHead, 'the run committed nothing');

  // 50 minutes: its run was last seen at 40, so it runs on; 60 minutes: 20 minutes with no run and no file change, so it is stopped as before.
  await writeFile(join(activeRepo.dir, 'notes.tmp'), 'step 5\n');
  clockNow = claimedNow + 50 * minute;
  await runCycle(config, state, effects, () => clockNow, undefined, () => {});
  assert.equal((await reload(testingItem.id)).lease?.epoch, testingItem.epoch, 'the attempt runs on inside 20 minutes of its run ending');
  await writeFile(join(activeRepo.dir, 'notes.tmp'), 'step 6\n');
  clockNow = claimedNow + 60 * minute;
  await runCycle(config, state, effects, () => clockNow, undefined, () => {});
  const testingAt60 = await reload(testingItem.id);
  assert.equal(testingAt60.lease, null, 'the attempt is stopped 20 minutes after its test run ended with no file change');
  assert.equal(testingAt60.pipeline?.attempts?.[0]?.cause, 'no file change for 20 minutes', 'its ending reads "no file change for 20 minutes"');
  assert.ok(closed.includes('pane-testing'), 'its session pane was closed');
  assert.ok((await reload(activeItem.id)).lease, 'the file-changing attempt still runs on at 60 minutes');
});

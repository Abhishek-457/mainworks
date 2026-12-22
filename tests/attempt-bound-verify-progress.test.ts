import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { readWorktreeState } from '../src/daemon/effects-session-endings.js';
import type { Principal, Work } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-5259: a Builder running its own verification or test script changes no file, so the attempt
// bound stopped attempts at their last step, 20 minutes after their last edit. The close step now
// counts a run of the attempt — its verification still pending on the control plane, or a test
// script live in its worktree — as progress, like a file change. Once the run ends and 20 more
// minutes pass with no file change, the attempt is stopped as before, and the ceiling still ends it.
//
// The runs here are real: `npm run test:affected` started in the checkout, a verification requested by
// the lease holder and returned by the coordinator, and the loop's own worktree reading (readWorktreeState).

const repository = 'owner/attempt-bound-progress';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
const ok = (principal: Principal, method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, token(principal), path, { method, body });
const reload = async (id: string) => (await store.list()).find(item => item.id === id)!;
useTestStore('attempt-bound-verify-progress', { leaseSeconds: 40_000, repository, credentials }, ctx => { ({ store, url } = ctx); });

const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8' });
/** The loop's own reading of the checkout at `root`: its head, its uncommitted changes, and whether a test run is live in it. */
const reading = (root: string) => readWorktreeState(root, run);

/**
 * A checkout as the loop assigns one, whose `npm run test:affected` and `npm run build` wait until
 * the file `GO` names exists and then exit `JOB_EXIT`: a test ends a run by writing that file.
 */
async function checkout(label: string) {
  const { root, head } = await gitRepo({ label, files: {
    '.gitignore': '.mainworks/\n',
    'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { 'test:affected': 'node wait.mjs', build: 'node wait.mjs' } }, null, 2),
    'wait.mjs': [
      "import { existsSync, writeFileSync } from 'node:fs';",
      "writeFileSync(`${process.env.GO}.started`, '');",
      'const wait = () => new Promise(done => setTimeout(done, 20));',
      'for (const deadline = Date.now() + 180_000; !existsSync(process.env.GO) && Date.now() < deadline;) await wait();',
      'process.exit(Number(process.env.JOB_EXIT ?? 0));',
      '',
    ].join('\n'),
  } });
  return { root, head };
}

/** `go(name)` is the file that ends a run waiting on it. */
async function sessionHarness() {
  const scratch = await temporaryDirectory('bound-harness');
  return { go: (name: string) => join(scratch, `${name}.go`), env: (extra: Record<string, string>) => ({ ...process.env, ...extra }) as Record<string, string> };
}

/** A session's command, typed as it types it, in a process group of its own as a harness starts one; `closed` is its exit code. */
function session(t: TestContext, cwd: string, args: string[], env: Record<string, string>) {
  const child = spawn('npm', args, { cwd, detached: true, stdio: ['ignore', 'ignore', 'pipe'], env });
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } } });
  return { child, stderr: () => stderr, closed: once(child, 'close').then(([code]) => code as number | null) };
}

test('integration:tests/attempt-bound-verify-progress.test.ts — an attempt past 20 minutes with no file change runs on while its own verification is pending or its test script runs, and is stopped 20 minutes after either ends; another epoch\'s verification keeps nothing, and the ceiling still ends a running attempt', async t => {
  await store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');
  const minute = 60_000;
  const names = ['idle', 'verifying', 'testing', 'ceiling'] as const;
  const trees = Object.fromEntries(await Promise.all(names.map(async name => [name, await checkout(`bound-${name}`)]))) as Record<typeof names[number], { root: string; head: string }>;
  const attempt = async (key: string, name: typeof names[number]) => {
    const filed = await ok(operator, 'POST', 'work', { why: 'w', simplest: 's', title: key, type: 'chore', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] }) as Work;
    await ok(operator, 'POST', `work/${filed.id}/ready`, {});
    const claimed = await ok(worker, 'POST', `work/${filed.id}/claim`, {}) as Work;
    await ok(worker, 'POST', `work/${filed.id}/workspace`, { epoch: claimed.epoch, host: 'loop-host', path: trees[name].root, branch: `mainworks/${key.toLowerCase()}-1` });
    await ok(worker, 'POST', `work/${filed.id}/session`, { id: `${worker.id}:${claimed.epoch}`, kind: 'implementation', principal: worker.id, epoch: claimed.epoch, runtime: 'claude', host: 'loop-host', pane: `pane-${name}`, subject: key, state: 'running', initialHead: trees[name].head });
    return claimed;
  };
  const idle = await attempt('GY-81', 'idle'), verifying = await attempt('GY-82', 'verifying'), testing = await attempt('GY-83', 'testing'), ceiling = await attempt('GY-84', 'ceiling');
  const now = Date.now(); // after the claims, so minute 20 is 20 minutes past each claim
  const harness = await sessionHarness();

  // What each Builder runs at its last step: GY-82 waits on the verification it requested (the
  // request stands until the coordinator returns it), GY-83 and GY-84 on their test script.
  const abort = new AbortController();
  t.after(() => abort.abort());
  const verification = apiOk(url, token(worker), `work/${verifying.id}/worker-verification`, { method: 'POST', body: { mode: 'verify', head: trees.verifying.head, epoch: verifying.epoch, preserves: [] }, signal: abort.signal })
    .then(value => ({ value, error: null as unknown }), error => ({ value: null, error }));
  const testingRun = session(t, trees.testing.root, ['run', 'test:affected'], harness.env({ GO: harness.go('later') }));
  const ceilingRun = session(t, trees.ceiling.root, ['run', 'test:affected'], harness.env({ GO: harness.go('never') }));
  // GY-81's checkout runs a build and a session whose request names the test script: neither is a test run.
  const built = session(t, trees.idle.root, ['run', 'build'], harness.env({ GO: harness.go('build') }));
  const request = `Implement GY-81. Before complete run the build and npm run test:affected -- tests/x.test.ts. ${'Stay inside why and simplest. '.repeat(10)}`;
  const agent = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600_000)', request], { cwd: trees.idle.root, stdio: 'ignore' });
  t.after(() => agent.kill('SIGKILL'));
  await until(() => existsSync(`${harness.go('build')}.started`), 'the build script started');
  assert.equal((await reading(trees.idle.root))?.testing, undefined, 'a build script and a session\'s request are no test run');
  await until(async () => (await reading(trees.testing.root))?.testing === true && (await reading(trees.ceiling.root))?.testing === true, 'both test scripts mark their checkouts');

  const config = loopConfig({ cliPath: '/bin/mainworks', repository, hostId: 'loop-host', masterAgentName: 'mainworks-master-verify-progress', run: { attemptCeilingMinutes: 65 } });
  const herdr = names.map(name => ({ name: 'worker-a', pane_id: `pane-${name}`, agent_status: 'working' }));
  const stops: { key: string; at: number; why: string }[] = [];
  const seen: { key: string; epoch?: number; state: string }[][] = [];
  let clockNow = now;
  const effects = loopEffects({
    snapshot: async () => {
      const snap = await apiOk(url, token(coordinator), 'work-snapshot', { headers: { 'X-Mainworks-View': 'coordination' } }) as { work: Work[]; workerVerifications?: { key: string; epoch?: number; host: string; state: string }[] };
      // GY-81's next epoch has a verification standing the whole time: an attempt this one never started keeps nothing.
      const workerVerifications = [...snap.workerVerifications ?? [], { key: idle.key, epoch: idle.epoch! + 1, host: 'loop-host', state: 'running' }];
      seen.push(workerVerifications.map(({ key, epoch, state }) => ({ key, epoch, state })));
      return { work: snap.work, now: new Date(clockNow).toISOString(), workerVerifications };
    },
    agents: () => herdr as any, herdr: () => ({ agents: herdr as any[], available: true }),
    dispatch: async () => { throw new Error('the fixture launches nothing'); },
    closeSession: () => {},
    recordSession: async (target, handle) => { await ok(coordinator, 'POST', `work/${target.id}/session`, handle); },
    worktreeState: space => readWorktreeState(space.path, run),
    endAttemptBound: async (target, session, why) => {
      stops.push({ key: target.key, at: Math.round((clockNow - now) / minute), why });
      await ok(coordinator, 'POST', `work/${target.id}/capacity`, {
        event: 'exhausted', role: 'worker', epoch: session.epoch, cause: 'interrupted', profile: session.principal, account: null, runtime: session.runtime,
        reason: `stopped by the attempt bound: ${why}`, ending: why, resetsAt: null, partialWork: { state: 'clean', detail: 'no uncommitted changes' },
      });
      return { state: 'clean', detail: 'no uncommitted changes' };
    },
  });
  const state = emptyDaemonState(config);
  const cycle = async (at: number) => { clockNow = now + at * minute; await runCycle(config, state, effects, () => clockNow, undefined, () => {}); };
  const pending = (at: number) => seen[at]!.filter(job => job.key === verifying.key);

  await cycle(10);
  assert.deepEqual(pending(0), [{ key: verifying.key, epoch: verifying.epoch, state: 'queued' }], 'the snapshot names the attempt\'s verification: its item, its epoch, queued');
  await cycle(20);
  // The host takes the verification: queued, then running.
  const [job] = await ok(coordinator, 'POST', 'worker-verifications/take', { host: 'loop-host' }) as { id: string }[];
  assert.ok(job, 'the coordinator took the verification');
  await cycle(30);
  // GY-83's test script ends.
  await writeFile(harness.go('later'), '');
  assert.equal(await testingRun.closed, 0, testingRun.stderr());
  assert.equal((await reading(trees.testing.root))?.testing, undefined, 'an ended run marks its checkout no longer');
  await cycle(40);
  assert.deepEqual(pending(3), [{ key: verifying.key, epoch: verifying.epoch, state: 'running' }]);
  // The host returns its result: GY-82's verification has ended.
  await ok(coordinator, 'POST', 'worker-verifications/finish', { id: job.id, result: { record: { key: verifying.key, head: trees.verifying.head, clean: true, at: new Date().toISOString(), ran: [], outstanding: [] }, rerun: { flaked: [], baseFailures: [] } } });
  await cycle(50);
  await cycle(60);
  await cycle(70);
  await writeFile(harness.go('never'), '');
  await writeFile(harness.go('build'), '');
  assert.equal(await built.closed, 0, built.stderr());
  assert.equal(await ceilingRun.closed, 0, ceilingRun.stderr());

  const stopAt = (item: Work) => stops.filter(stop => stop.key === item.key).map(stop => [stop.at, stop.why]);
  assert.deepEqual(stopAt(idle), [[20, 'no file change for 20 minutes']], 'with no run of its own, the attempt is stopped at 20 minutes');
  assert.deepEqual(stopAt(verifying), [[60, 'no file change for 20 minutes']], 'a pending verification keeps the attempt until 20 minutes after it ends');
  assert.deepEqual(stopAt(testing), [[50, 'no file change for 20 minutes']], 'a live test script keeps the attempt until 20 minutes after it ends');
  assert.deepEqual(stopAt(ceiling), [[70, 'it ran past the 65m ceiling with no submission, however steadily it progressed']], 'the ceiling still ends an attempt whose test script runs on');
  for (const item of [idle, verifying, testing, ceiling]) assert.equal((await reload(item.id)).lease, null, `${item.key}'s stop released its lease`);
  assert.deepEqual(seen.map(list => list.filter(job => job.key === verifying.key).map(job => job.state)), [['queued'], ['queued'], ['running'], ['running'], [], [], []], 'the control plane listed the verification until the host returned it');
  assert.deepEqual(pending(0), [{ key: verifying.key, epoch: verifying.epoch, state: 'queued' }]);
  assert.equal((await verification).error, null, 'the worker\'s verification request was answered');
});

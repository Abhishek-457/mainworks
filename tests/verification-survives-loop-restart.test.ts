import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { withDatabase } from './helpers/postgres.js';
import { databaseDropsOn } from './helpers/database-drops.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { runWorkerVerification } from '../src/merge-writer/worker-verification.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { completeCommand } from '../src/cli/complete.js';
import { requestWorkerVerification } from '../src/cli/worker-verification.js';
import { createContext } from '../src/cli/context.js';
import { checkCommand } from '../src/cli/check.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { spawnSync } from 'node:child_process';
import { patchEnv } from './helpers/env.js';
import type { CliContext } from '../src/cli/context.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { listen } from './helpers/http-server.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { until } from './helpers/until.js';
import { api as request } from './helpers/api.js';

// Require pre-merge review for the fixture's changed source, just as this sensitive fix does.
setRepositoryPolicy({ ...repositoryPolicy(), risk: { sensitive: [{ glob: 'app.js', rule: 'fixture requires independent review' }], declared: true }, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

async function fixture(t: TestContext) {
  const root = await temporaryDirectory('verification-restart', process.cwd());
  const { git } = await gitRepo({ root, files: { '.gitignore': '.mainworks/\nnode_modules/\n', 'package.json': '{"type":"module"}', 'app.js': 'export const answer = 0;\n' } });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-qb', 'mainworks/restart');
  await writeFile(join(root, 'app.js'), 'export const answer = 42;\n');
  await mkdir(join(root, 'tests'));
  await writeFile(join(root, 'tests/required.test.ts'), `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answer } from '../app.js';
test('integration:restart-required', () => assert.equal(answer, 42));
`);
  git('add', '.'); git('commit', '-qm', 'implementation\n\nAC-1 — met: verification fixture');
  const head = git('rev-parse', 'HEAD');
  const store = await withDatabase('verification-restart'); await store.init(); t.after(() => store.close());
  const engine = new Engine(store, 600, 'owner/project'); engine.gitRunner = gitRunnerFor(root);
  const operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
  const worker = { id: 'worker', role: 'worker' as const, token: 'worker-test-token' };
  const host = { id: 'host', role: 'coordinator' as const, token: 'host-test-token' };
  const peer = { id: 'peer', role: 'coordinator' as const, token: 'peer-test-token' };
  const master = { id: 'master', role: 'operator-agent' as const, token: 'master-test-token', scope: { workItems: ['*'], repositories: ['owner/project'] } };
  engine.principals = [operator, worker, host, peer, master];
  let work = await lifecycle(engine, operator, { type: 'chore', title: 'Survives loop restart', criteria: [{ id: 'AC-1', text: 'Required validation', proofs: ['integration:restart-required', 'e2e:fixture'] }] }, { claim: worker, workspace: { host: 'test', path: root, branch: 'mainworks/restart' } });
  // GY-5811: one control-plane process; `restart` stops it and starts a new one, with its own engine, on the same port.
  const credentials = [worker, host, peer, master];
  let plane = await listen(server(engine, credentials));
  const url = plane.url, port = plane.port;
  t.after(() => plane.close());
  const restart = async () => {
    await plane.close();
    const next = new Engine(store, 600, 'owner/project'); next.gitRunner = gitRunnerFor(root); next.principals = engine.principals;
    plane = await listen(server(next, credentials), port);
  };
  const api = async (path: string, body?: unknown, token = host.token) => {
    const result = await request(url, token, path, { body });
    if (result.status >= 300) throw new Error(`${result.status}: ${JSON.stringify(result.body)}`);
    return result.body;
  };
  const start = () => api(`work/${work.id}/worker-verification`, { head, epoch: 1, mode: 'verify' }, worker.token).then(value => ({ value, error: null }), error => ({ value: null, error }));
  const pending = async (token = host.token) => (await api('work-snapshot', undefined, token)).workerVerifications;
  const result = { record: { key: work.key, head, clean: true, at: new Date().toISOString(), ran: [], outstanding: [] }, rerun: { flaked: [], baseFailures: [] } };
  return { root, git, head, work, store, api, start, pending, result, worker, host, peer, master, url, restart };
}

test('integration:verification-survives-loop-restart — a restarted loop runs the verification its predecessor held again in its place and returns its real verdict', async t => {
  const f = await fixture(t);
  const old = workerVerificationPump(f.root, () => 'test', f.api, () => f.root);
  await old(); // Initialize the old loop before a request is assigned.
  const waiting = f.start();
  await until(async () => (await f.pending()).length === 1, 'request queued', 2_000, 10);
  const [job] = await f.api('worker-verifications/take', { host: 'test' });
  assert.deepEqual(await f.api('worker-verifications/take', { host: 'test' }), [], 'active work is never taken twice');
  assert.deepEqual(await f.api('worker-verifications/restart', { host: 'test' }, f.peer.token), { requeued: 0 });
  assert.deepEqual(await f.api('worker-verifications/restart', { host: 'other' }), { requeued: 0 });
  await assert.rejects(f.api('worker-verifications/restart', { host: 'test' }, f.worker.token), /403/);
  let runs = 0;
  const restarted = workerVerificationPump(f.root, () => 'test', f.api, () => f.root, undefined, async (...args) => { runs++; return runWorkerVerification(...args); });
  await restarted(); // Restarts, then takes the same request again.
  const { value, error } = await waiting;
  assert.equal(error, null, String(error));
  assert.equal(runs, 1);
  assert.equal(value.record.head, f.head);
  assert.ok(value.record.ran.some((run: any) => run.proof === 'integration:restart-required' && run.result === 'pass'), JSON.stringify(value.record.ran));
  await assert.rejects(f.api('worker-verifications/finish', { id: job.id, result: f.result }), /409/, 'a settled run takes no second verdict');
  await assert.rejects(f.api('worker-verifications/progress', { id: job.id, line: 'old reply' }), /409/);
  await restarted(); // Ordinary polling must not repeat restart cleanup.
  assert.equal((await f.pending()).length, 0);
  assert.equal((await f.store.events(f.work.id)).filter(event => event.kind === 'work.self-verified').length, 1);
});

test('integration:verification-coordinator-status — master and coordinator see queued/running age and progress without worker credentials', async t => {
  const f = await fixture(t);
  const request = f.start();
  await until(async () => (await f.pending()).length === 1, 'request queued', 2_000, 10);
  const [queued] = await f.pending(f.master.token);
  assert.equal(queued.key, f.work.key); assert.equal(queued.head, f.head);
  assert.equal(queued.state, 'queued'); assert.equal(queued.executor, null);
  assert.ok(queued.ageSeconds >= 0); assert.ok(Number.isFinite(Date.parse(queued.requestedAt)));
  // Starting a loop preserves work that has never been assigned.
  assert.deepEqual(await f.api('worker-verifications/restart', { host: 'test' }), { requeued: 0 });
  const [job] = await f.api('worker-verifications/take', { host: 'test' });
  await f.api('worker-verifications/progress', { id: job.id, line: 'waiting for a trial slot' });
  for (const token of [f.host.token, f.master.token]) {
    const [running] = (await f.api('status', undefined, token)).workerVerifications;
    assert.equal(running.state, 'running'); assert.equal(running.executor, f.host.id);
    assert.deepEqual(running.progress, ['waiting for a trial slot']);
    assert.ok(running.ageSeconds >= queued.ageSeconds);
    assert.deepEqual(Object.keys(running).sort(), ['key', 'head', 'epoch', 'host', 'executor', 'requestedAt', 'ageSeconds', 'state', 'progress'].sort());
  }
  assert.deepEqual(await f.pending(f.worker.token), []);
  await f.api('worker-verifications/finish', { id: job.id, result: f.result });
  assert.equal((await request).error, null);
  assert.deepEqual(await f.pending(), []);
});

test('e2e:verification-survives-loop-restart — optional verify running when the loop restarts runs again, returns its real verdict, then complete submits and leaves independent gates intact', { timeout: 180_000 }, async t => {
  const f = await fixture(t);
  const printed: any[] = [];
  const context = { args: ['1', '--head', f.head], repositoryRoot: () => f.root,
    api: (path: string, body?: unknown) => f.api(path, body, f.worker.token), print: (value: any) => printed.push(value) } as unknown as CliContext;
  const completed = requestWorkerVerification(context, f.work, { mode: 'verify', head: f.head, epoch: 1 }).then(() => null, error => error);
  await until(async () => (await f.pending()).length === 1, 'verify queued', 2_000, 10);
  const [old] = await f.api('worker-verifications/take', { host: 'test' });
  let executions = 0;
  const restarted = workerVerificationPump(f.root, () => 'test', f.api, () => f.root, undefined, async (...args) => {
    executions++;
    return runWorkerVerification(...args);
  });
  await restarted();
  const completionError = await completed;
  if (completionError) throw completionError;
  assert.equal(f.git('rev-parse', 'HEAD'), f.head);
  assert.equal(executions, 1);
  await assert.rejects(f.api('worker-verifications/finish', { id: old.id, result: f.result }), /409/);
  await completeCommand.run(context, { ...f.work, passedTrialCheck: { head: f.head, host: 'test', at: new Date().toISOString() } });
  const recorded = (await f.store.list()).find(work => work.id === f.work.id)!;
  assert.equal(recorded.candidate?.sha, f.head); assert.equal(recorded.submission?.epoch, 1);
  assert.equal(recorded.lease, null); assert.equal(recorded.pipeline?.attempts.length, 1);
  assert.equal(recorded.gates.find(gate => gate.name === 'review')?.passed, false);
  assert.notEqual(recorded.stage, 'done'); assert.equal(recorded.evidence.length, 0);
  const records = (await f.store.events(f.work.id)).filter(event => event.kind === 'work.self-verified');
  assert.equal(records.length, 1);
  const ran = records[0]!.payload.details.record.ran;
  assert.ok(ran.some((run: any) => run.proof === 'integration:restart-required' && run.result === 'pass' && run.executed > 0), JSON.stringify(ran));
  assert.equal(printed.length, 1);
});

test('e2e:verification-survives-loop-restart — a Builder trial check running when the control plane restarts is adopted, and the waiting check trial receives its real verdict', { timeout: 180_000 }, async t => {
  const f = await fixture(t);
  patchEnv({ MAINWORKS_URL: f.url, MAINWORKS_TOKEN: f.worker.token, MAINWORKS_TOKEN_FILE: undefined, MAINWORKS_REPOSITORY_ROOT: f.root }, t);
  // The build machine runs the head's real tests; it finishes only once the control plane has restarted under it.
  let finish!: () => void;
  const restarted = new Promise<void>(resolve => { finish = resolve; });
  const trial = async ({ root, head, onHost }: Parameters<typeof runBuilderTrial>[0]) => {
    onHost?.('ci@build-1');
    await restarted;
    const run = spawnSync(process.execPath, ['--test', 'tests/required.test.ts'], { cwd: root, encoding: 'utf8' });
    return { head, host: 'build-1', passed: run.status === 0, failures: run.status === 0 ? [] : ['tests/required.test.ts'], output: run.stdout };
  };
  const loop = workerVerificationPump(f.root, () => 'test', f.api, () => f.root, undefined, undefined, trial);
  await loop();
  const printed: string[] = [];
  t.mock.method(console, 'log', (line: string) => { printed.push(line); });
  const context = await createContext('check', 'trial', [f.work.key], false);
  const checking = checkCommand.run(context, null).then(() => null, error => error);
  await until(async () => (await f.pending()).length === 1, 'trial check queued', 5_000, 20);
  await loop();
  await until(async () => (await f.pending())[0]?.host === 'build-1', 'build machine started the check', 5_000, 20).catch(async error => { throw new Error(JSON.stringify(await f.pending()), { cause: error }); });
  await f.restart();
  await until(async () => (await f.pending().catch(() => []))[0]?.state === 'running', 'the new control plane adopted the running check', 5_000, 20);
  finish();
  const error = await checking;
  if (error) throw error;
  t.mock.restoreAll();
  const output = printed.join('\n');
  assert.match(output, /trial check passed on [0-9a-f]{12} on build-1/);
  assert.doesNotMatch(output, /interrupted/);
  assert.equal(process.exitCode ?? 0, 0);
  const status = await f.api(`work/${f.work.key}`, undefined, f.worker.token);
  assert.equal(status.passedTrialCheck?.head, f.head);
  assert.equal(status.builderChecks.length, 1);
  assert.equal(status.builderChecks[0].outcome, 'pass'); assert.equal(status.builderChecks[0].host, 'build-1');
});

test('e2e:verification-survives-loop-restart — GY-5840: a take that loses its database hands the loop nothing, and the loop\'s next take runs the waiting Builder check once, then complete submits', { timeout: 180_000 }, async t => {
  const f = await fixture(t);
  let runs = 0;
  // The machine runs the head's real test itself and writes its record from what ran; only the container an install runs it in is absent here.
  const loop = workerVerificationPump(f.root, () => 'test', f.api, () => f.root, undefined, undefined, async ({ root, head, onHost }) => {
    runs++;
    onHost?.('build-1');
    const pass = spawnSync(process.execPath, ['--test', 'tests/required.test.ts'], { cwd: root, encoding: 'utf8' }).status === 0;
    return { head, host: 'build-1', passed: pass, failures: pass ? [] : ['tests/required.test.ts'], output: pass ? 'passed' : 'failed' };
  });
  await loop(); // The loop's first cycle restarts and takes nothing.
  const waiting = f.api(`work/${f.work.id}/worker-verification`, { head: f.head, epoch: 1, mode: 'trial' }, f.worker.token);
  await until(async () => (await f.pending()).length === 1, 'request queued', 2_000, 10);
  // The database drops while the loop takes the request, as a lost connection does.
  await databaseDropsOn(f.store, /^UPDATE worker_checks SET executor/);
  await assert.rejects(loop(), /500/, 'the take fails');
  assert.deepEqual((await f.pending()).map((entry: any) => [entry.state, entry.executor]), [['queued', null]], 'the loop received nothing and the request is back in the queue');
  assert.deepEqual((await f.store.pool.query('SELECT executor, started_at FROM worker_checks')).rows, [{ executor: null, started_at: null }], 'and its record says the same');
  await loop(); // The next cycle takes it.
  const value = await waiting;
  assert.equal(runs, 1, 'the verification ran once');
  assert.equal(f.git('rev-parse', 'HEAD'), f.head);
  assert.equal(value.head, f.head);
  assert.equal(value.passed, true);
  assert.deepEqual(await f.pending(), []);
  const recorded = (await f.store.list()).find(work => work.id === f.work.id)!;
  assert.equal(recorded.passedTrialCheck?.head, f.head, 'the verdict reached the item');
  assert.equal((await f.store.events(f.work.id)).filter(event => event.kind === 'work.trial-check-passed').length, 1);
  // complete submits the verified head through the unchanged gates.
  const context = { args: ['1', '--head', f.head], repositoryRoot: () => f.root,
    api: (path: string, body?: unknown) => f.api(path, body, f.worker.token), print: () => {} } as unknown as CliContext;
  await completeCommand.run(context, recorded);
  const submitted = (await f.store.list()).find(work => work.id === f.work.id)!;
  assert.equal(submitted.candidate?.sha, f.head); assert.equal(submitted.submission?.epoch, 1);
  assert.equal(submitted.lease, null); assert.equal(submitted.pipeline?.attempts.length, 1);
  assert.equal(submitted.gates.find(gate => gate.name === 'review')?.passed, false);
  assert.notEqual(submitted.stage, 'done');
});

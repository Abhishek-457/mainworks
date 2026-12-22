// GY-5794: a Builder trial check's 55-minute limit counts from when a build machine starts it, not from when it was
// queued. A check that waits behind the release check or merge trials keeps waiting and passes once it runs; one a
// build machine runs past the limit still times out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { api, apiOk } from './helpers/api.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { until } from './helpers/until.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import type { runMergeTrial } from '../src/merge-writer/executor.js';
import { acquireVerificationSlot, heldSlots, testMergeLabel, writeMachines } from '../src/master/verification-slots.js';
import { verificationQueue } from '../src/server/worker-verification-queue.js';
import type { Engine } from '../src/engine.js';
import type { Work } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const }, worker = { id: 'worker', role: 'worker' as const };
const credentials = [{ ...worker, token: 'worker-test-token' }, { id: 'host', role: 'coordinator' as const, token: 'host-test-token' }];
let engine: Engine, url = '', checkout = '';
useTestStore('verification-timeout-counts-from-start', { leaseSeconds: 600, principals: [operator, ...credentials], credentials, builderCheck: 'required' }, async ctx => {
  ({ engine, url } = ctx);
  checkout = join(await realpath(await temporaryDirectory('verification-timeout-counts-from-start')), 'checkout');
  await gitRepo({ root: checkout, origin: true, files: { 'src/app.ts': 'export const app = 1;\n' } });
  engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
});

const host = (path: string, body?: unknown) => apiOk(url, 'host-test-token', path, body === undefined ? {} : { method: 'POST', body });
const read = async (work: Work) => (await engine.store.list()).find(item => item.id === work.id)!;
let items = 0;
async function assigned() {
  const n = ++items, branch = `mainworks/gy-${n}-1`, worktree = join(checkout, '.mainworks', 'worktrees', `GY-${n}`);
  git(checkout, 'worktree', 'add', '-q', '-b', branch, worktree, 'main');
  const work = await lifecycle(engine, operator, { type: 'chore', title: `Checked head ${n}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['integration:claim-safety', 'e2e:fixture'] }] },
    { claim: worker, workspace: { host: 'test', path: worktree, branch } });
  await writeFile(join(worktree, 'src', 'app.ts'), `export const app = ${n + 1};\n`);
  git(worktree, 'commit', '-qam', `head ${n}`);
  return { work, head: git(worktree, 'rev-parse', 'HEAD') };
}
/** The Builder's `check trial` request through the real route; it settles to its HTTP reply. */
const checkTrial = (work: Work, head: string) => api(url, 'worker-test-token', `work/${work.id}/worker-verification`, { body: { mode: 'trial', head, epoch: work.epoch } });
const pendingState = async () => ((await host('work-snapshot')).workerVerifications as { state: string; progress: string[] }[]);
const pass = (head: string) => ({ head, host: 'gy-compute@build-a', passed: true, failures: [], output: 'ran' });

test('unit:tests/verification-timeout-counts-from-start.test.ts — AC-1: a check queued longer than the run limit, then run to a pass, returns that pass; AC-2: one a build machine runs past the limit still times out', { timeout: 60_000 }, async t => {
  const waitMs = verificationQueue.waitMs; verificationQueue.waitMs = 300;
  t.after(() => { verificationQueue.waitMs = waitMs; });

  // AC-1: queued with no host taking it, then taken but waiting for a build machine, each longer than the limit.
  const { work, head } = await assigned();
  let settled = false;
  const asking = checkTrial(work, head).finally(() => { settled = true; });
  await until(async () => (await pendingState()).length === 1, 'the check queues', 5_000, 20);
  await delay(800);
  assert.equal(settled, false, 'a queued check is never refused for queue time');
  const [job] = await host('worker-verifications/take', { host: 'test' });
  await host('worker-verifications/progress', { id: job.id, line: 'waiting for a free build machine: merge trials go first' });
  await delay(800);
  assert.equal(settled, false, 'a check waiting for a build machine is never refused for that wait');
  assert.deepEqual((await pendingState())[0]!.progress, ['waiting for a free build machine: merge trials go first'], 'the queue line keeps naming what it waits for');
  await host('worker-verifications/progress', { id: job.id, host: 'build-a' });
  await host('worker-verifications/finish', { id: job.id, result: pass(head) });
  const reply = await asking;
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.passed, true);
  assert.equal((await read(work)).passedTrialCheck?.head, head, 'the pass is kept for its head');

  // AC-2: started on a build machine and run past the limit, it times out as today.
  const { work: slow, head: slowHead } = await assigned();
  const timing = checkTrial(slow, slowHead);
  await until(async () => (await pendingState()).length === 1, 'the slow check queues', 5_000, 20);
  const [running] = await host('worker-verifications/take', { host: 'test' });
  await host('worker-verifications/progress', { id: running.id, host: 'build-a' });
  const started = Date.now(), timedOut = await timing;
  assert.equal(timedOut.status, 504);
  assert.match(JSON.stringify(timedOut.body), /Host worker verification timed out/);
  assert.ok(Date.now() - started < 5_000, 'it timed out at the limit, counted from its start');
  await host('worker-verifications/finish', { id: running.id, error: 'stopped' });
});

test('e2e:verification-timeout-counts-from-start — AC-3: with every build machine slot held longer than the scaled limit, a Builder\'s check trial passes once a slot frees and complete submits its head', { timeout: 120_000 }, async t => {
  const waitMs = verificationQueue.waitMs; verificationQueue.waitMs = 500;
  t.after(() => { verificationQueue.waitMs = waitMs; });
  // A one-slot build machine, held by a merge trial through the slots seam.
  const slots = await temporaryDirectory('held-slots');
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
    { name: 'gy-compute@build-a', away: false, cores: 6, busy: 0, celsius: 40 }]);
  const merge = await acquireVerificationSlot({ directory: slots, label: testMergeLabel('GY-M1'), step: 'merge trial', preferHost: true, pollMs: 20, signal: AbortSignal.timeout(5_000) });
  assert.equal(merge.host, 'gy-compute@build-a', 'the merge trial holds the build machine');
  t.after(() => merge.release());
  // The run on the build machine itself is a stand-in that passes; the wait for its slot and the pump are the real ones.
  const placed: string[] = [];
  const machine = (async (input: Parameters<typeof runMergeTrial>[0]) => { placed.push(input.trialHost!); return { build: 'pass', tests: { passed: [], failed: [] }, e2e: [], logTail: '' }; }) as unknown as typeof runMergeTrial;
  const pump = workerVerificationPump(checkout, () => 'test', host, () => checkout, undefined, undefined,
    request => runBuilderTrial({ ...request, slots, pollMs: 20, trial: machine }));
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  t.after(() => clearInterval(pumping));

  const { work, head } = await assigned();
  let settled = false;
  const asking = checkTrial(work, head).finally(() => { settled = true; });
  await until(async () => (await pendingState())[0]?.progress.length > 0, 'the check says what it waits for', 10_000, 20);
  assert.match((await pendingState())[0]!.progress[0]!, /^waiting for /);
  await delay(verificationQueue.waitMs * 3);
  assert.equal(settled, false, 'the check still waits for a slot past the limit');
  assert.deepEqual(placed, [], 'it has not run');
  merge.release();
  const reply = await asking;
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.passed, true);
  assert.deepEqual(placed, ['gy-compute@build-a']);
  // complete submits the head the check passed on, and the build gate takes it.
  await engine.execute(worker, 'submit', work.id, { epoch: work.epoch, head }, randomUUID());
  const submitted = await read(work);
  assert.equal(submitted.candidate?.sha, head);
  assert.deepEqual(submitted.gates.find(gate => gate.name === 'build')!.reasons.filter(reason => /trial check/.test(reason)), []);
  assert.deepEqual(heldSlots(slots), []);
});

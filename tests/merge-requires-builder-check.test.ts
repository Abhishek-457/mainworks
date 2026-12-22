import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { api, apiOk } from './helpers/api.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { mergeQueue } from '../src/model/merge-queue.js';
import { plainReason } from '../src/model/plain-status.js';
import { refusalAction } from '../src/model/next-action.js';
import { runBuilderTrial, type BuilderTrialResult } from '../src/merge-writer/worker-check.js';
import { writeMachines } from '../src/master/verification-slots.js';
import type { Engine } from '../src/engine.js';
import type { Work } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-5609 AC-1: a submitted head enters the merge queue only once a Builder trial check (`mainworks check trial`) passed on
// exactly that head. The control plane keeps a pass for its head; the build gate refuses any other head and status names the check.
// The trial itself is a stub: what the loop's host returns for a run on a build machine.

const operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const }, worker = { id: 'worker', role: 'worker' as const };
const credentials = [{ ...worker, token: 'worker-test-token' }, { id: 'host', role: 'coordinator' as const, token: 'host-test-token' }];
let engine: Engine, url = '', checkout = '';
useTestStore('merge-requires-builder-check', { leaseSeconds: 600, principals: [operator, ...credentials], credentials, builderCheck: 'required' }, async ctx => {
  ({ engine, url } = ctx);
  checkout = join(await realpath(await temporaryDirectory('merge-requires-builder-check')), 'checkout');
  await gitRepo({ root: checkout, origin: true, files: { 'src/app.ts': 'export const app = 1;\n' } });
  engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
});

const mutate = (path: string, body: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body });
const read = async (work: Work) => (await engine.store.list()).find(item => item.id === work.id)!;
const buildReasons = (work: Work) => work.gates.find(gate => gate.name === 'build')!.reasons;
/** The queue as the merge writer reads it, with the review gate passed so only the build gate decides. */
const queued = (work: Work) => mergeQueue([{ ...work, gates: work.gates.map(gate => gate.name === 'review' ? { ...gate, passed: true, reasons: [] } : gate) }], {}, Date.now()).queue.map(entry => entry.key);

async function assigned(n: number) {
  const branch = `mainworks/gy-${n}-check`, worktree = join(checkout, '.mainworks', 'worktrees', `GY-${n}`);
  git(checkout, 'worktree', 'add', '-q', '-b', branch, worktree, 'main');
  const work = await lifecycle(engine, operator, { type: 'chore', title: `Checked head ${n}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['integration:claim-safety', 'e2e:fixture'] }] },
    { claim: worker, workspace: { host: 'test', path: worktree, branch } });
  const commit = async (text: string) => { await writeFile(join(worktree, 'src', 'app.ts'), text); git(worktree, 'commit', '-qam', text); return git(worktree, 'rev-parse', 'HEAD'); };
  return { work, commit, worktree };
}

/** The Builder's `check trial` through the real route and the loop's pump, the build machine answering `passed`. */
async function checkTrial(work: Work, head: string, passed: boolean, trial: (request: Parameters<typeof runBuilderTrial>[0]) => Promise<BuilderTrialResult> =
  async request => ({ head: request.head, host: 'build-a', passed, failures: passed ? [] : ['test tests/app.test.ts'], output: '' })) {
  const pump = workerVerificationPump(checkout, () => 'test', mutate, () => checkout, undefined, undefined, trial as never);
  const asking = api(url, 'worker-test-token', `work/${work.id}/worker-verification`, { body: { mode: 'trial', head, epoch: work.epoch } });
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  try { return await asking; } finally { clearInterval(pumping); }
}

test('unit:merge-requires-builder-check — a submitted head with no passing Builder trial check on it stays out of the merge queue and status names the check; a head whose check passed queues as today', { timeout: 120_000 }, async () => {
  // A check that failed records nothing, and a pass on an earlier head does not carry to the head submitted.
  const { work, commit } = await assigned(1);
  const failed = await commit('export const app = 2;\n');
  assert.equal((await checkTrial(work, failed, false)).body.passed, false);
  assert.equal((await read(work)).passedTrialCheck, undefined, 'a failing check records nothing');
  const earlier = await commit('export const app = 3;\n');
  assert.equal((await checkTrial(work, earlier, true)).body.passed, true);
  assert.equal((await read(work)).passedTrialCheck?.head, earlier, 'a pass is kept for its head');
  const submitted = await commit('export const app = 4;\n');
  await engine.execute(worker, 'submit', work.id, { epoch: work.epoch, head: submitted }, randomUUID());
  const unchecked = await read(work);
  assert.equal(unchecked.candidate?.sha, submitted);
  const refusal = `No passing Builder trial check on ${submitted.slice(0, 12)}: the Builder runs check trial on this head`;
  assert.deepEqual(buildReasons(unchecked), [refusal]);
  assert.deepEqual(queued(unchecked), [], 'the head does not enter the merge queue');
  // Status names the missing check, in the API the CLI reads and in the owner's words, and the head goes back to a Builder.
  const status = await apiOk(url, 'worker-test-token', `work/${work.key}`);
  assert.ok(JSON.stringify(status.gates ?? status.work?.gates).includes(refusal), JSON.stringify(status).slice(0, 400));
  assert.equal(plainReason(refusal, 'build', Date.now()).text, `No passing trial check on ${submitted.slice(0, 12)} yet: the builder runs mainworks check trial`);
  assert.equal(refusalAction(unchecked, 'build', refusal, [unchecked], new Date()), 'request-rework');

  // A head whose check passed before it was submitted passes the build gate and queues.
  const { work: other, commit: commitOther } = await assigned(2);
  const checked = await commitOther('export const app = 5;\n');
  assert.equal((await checkTrial(other, checked, true)).body.passed, true);
  await engine.execute(worker, 'submit', other.id, { epoch: other.epoch, head: checked }, randomUUID());
  const passing = await read(other);
  assert.deepEqual(buildReasons(passing), []);
  assert.deepEqual(queued(passing), [passing.key]);
});

test('unit:merge-requires-builder-check — on an install with no build machine, check trial says the merge trial alone checks the head, and the head queues', { timeout: 120_000 }, async () => {
  // The real check, reading a machines file that lists only the Lead: it runs nothing and keeps its head as checked.
  const slots = await temporaryDirectory('no-build-machine');
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }]);
  const { work, commit } = await assigned(3);
  const head = await commit('export const app = 6;\n');
  const reply = (await checkTrial(work, head, true, request => runBuilderTrial({ ...request, slots }))).body;
  assert.equal(reply.passed, true);
  assert.equal(reply.output, 'This install has no build machine, so check trial runs nothing: the merge trial alone checks this head.');
  assert.equal((await read(work)).passedTrialCheck?.head, head);
  await engine.execute(worker, 'submit', work.id, { epoch: work.epoch, head }, randomUUID());
  const submitted = await read(work);
  assert.deepEqual(buildReasons(submitted), []);
  assert.deepEqual(queued(submitted), [submitted.key]);
});

// GY-5823: a Builder finishes with one command. `complete` runs the check trial on the final head when no pass is recorded
// there, through the same route and loop pump as `check trial`, and submits only once it passes; a recorded pass on that head
// submits with no second run. A failing or interrupted check, a changed HEAD, or a lost lease sends nothing.
const exec = promisify(execFile);
const cli = new URL('../bin/mainworks.mjs', import.meta.url).pathname;
/** `mainworks complete KEY EPOCH --head [SHA]` from the Builder's worktree, while the loop's pump answers trial checks with `trial`. */
async function complete(
  work: Work,
  worktree: string,
  trial: (request: Parameters<typeof runBuilderTrial>[0]) => Promise<BuilderTrialResult>,
  extraArgs: string[] = ['--head'],
) {
  const pump = workerVerificationPump(checkout, () => 'test', mutate, () => checkout, undefined, undefined, trial as never);
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, MAINWORKS_URL: url, MAINWORKS_TOKEN: 'worker-test-token' };
  try {
    return await exec(process.execPath, [cli, 'complete', work.key, String(work.epoch), ...extraArgs], { cwd: worktree, env, timeout: 120_000 })
      .then(({ stdout, stderr }) => ({ code: 0, stdout: String(stdout), stderr: String(stderr), out: `${stdout}${stderr}` }),
        (error: any) => ({ code: Number(error.code ?? 1), stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? ''), out: `${error.stdout ?? ''}${error.stderr ?? ''}` }));
  } finally { clearInterval(pumping); }
}
/** A stub build machine that records each head it runs and answers `passed`. */
const machine = (passed: boolean, ran: string[]) => async (request: Parameters<typeof runBuilderTrial>[0]): Promise<BuilderTrialResult> => {
  ran.push(request.head);
  return { head: request.head, host: 'build-a', passed, failures: passed ? [] : ['test tests/app.test.ts'], output: passed ? '' : 'app broke in app.ts' };
};

test('unit:merge-requires-builder-check — complete runs the check trial once on a final head with no pass or a pass only on an older commit, submits it and the head queues in one lease with no rework; a matching pass submits with no second run', { timeout: 240_000 }, async () => {
  // No recorded pass: complete runs the trial once on the final head, keeps JSON stdout clean, submits it, and it passes the build gate in one lease.
  const { work, commit, worktree } = await assigned(4);
  const head = await commit('export const app = 7;\n\nAC-1 — met: complete runs the trial');
  const ran: string[] = [];
  const done = await complete(work, worktree, machine(true, ran));
  assert.equal(done.code, 0, done.out);
  assert.deepEqual(ran, [head], 'the trial ran once, on the final head');
  assert.match(done.stderr, new RegExp(`trial check passed on ${head.slice(0, 12)} on build-a`));
  assert.equal(JSON.parse(done.stdout).candidate?.sha, head, 'stdout stays valid JSON with the submitted item');
  const submitted = await read(work);
  assert.equal(submitted.candidate?.sha, head);
  assert.equal(submitted.passedTrialCheck?.head, head);
  assert.deepEqual(buildReasons(submitted), []);
  assert.deepEqual(queued(submitted), [submitted.key]);
  assert.equal(submitted.reworkRequested, false, 'no rework: the head finished in its first lease');
  assert.equal(submitted.pipeline?.reworkRounds, 0, 'zero rework rounds');
  assert.equal(submitted.pipeline?.attempts.length, 1, 'finished in a single lease');

  // A pass only on an older commit runs the trial once on the final head; a pass on the final head submits without a second run.
  const { work: other, commit: commitOther, worktree: otherTree } = await assigned(5);
  const older = await commitOther('export const app = 8;\n\nAC-1 — met: older');
  assert.equal((await checkTrial(other, older, true)).body.passed, true);
  const final = await commitOther('export const app = 9;\n\nAC-1 — met: final');
  const reran: string[] = [];
  const otherDone = await complete(other, otherTree, machine(true, reran));
  assert.equal(otherDone.code, 0, otherDone.out);
  assert.deepEqual(reran, [final], 'stale pass on older commit triggers one run on final head');
  assert.equal((await read(other)).candidate?.sha, final);
  assert.equal((await read(other)).passedTrialCheck?.head, final);
  assert.deepEqual(queued(await read(other)), [other.key]);

  const { work: checked, commit: commitChecked, worktree: checkedTree } = await assigned(6);
  const passedHead = await commitChecked('export const app = 10;\n\nAC-1 — met: checked');
  assert.equal((await checkTrial(checked, passedHead, true)).body.passed, true);
  const none: string[] = [];
  const reused = await complete(checked, checkedTree, machine(true, none));
  assert.equal(reused.code, 0, reused.out);
  assert.deepEqual(none, [], 'a matching pass is not run again');
  assert.equal(JSON.parse(reused.stdout).candidate?.sha, passedHead);
  assert.equal((await read(checked)).candidate?.sha, passedHead);
  assert.deepEqual(queued(await read(checked)), [checked.key]);
});

test('unit:merge-requires-builder-check — a failing or interrupted check run by complete, a changed HEAD, or a lost lease sends no submission and tells the Builder why', { timeout: 240_000 }, async () => {
  const { work, commit, worktree } = await assigned(7);
  const head = await commit('export const app = 11;\n\nAC-1 — met: failing');
  // A failing check: its failures are printed, lease stays intact, and nothing is submitted.
  const failed = await complete(work, worktree, machine(false, []));
  assert.notEqual(failed.code, 0);
  assert.match(failed.out, /FAILED test tests\/app\.test\.ts/);
  assert.match(failed.out, /app broke in app\.ts/);
  assert.match(failed.out, new RegExp(`complete refused: the trial check failed on ${head.slice(0, 12)}`));
  assert.equal((await read(work)).candidate ?? null, null, 'nothing was submitted');
  assert.equal((await read(work)).lease?.epoch, work.epoch, 'lease remains held after failed check');

  // An interrupted check: the build machine's error reaches the Builder and nothing is submitted.
  const interrupted = await complete(work, worktree, async () => { throw new Error('ssh: connect to host build-a: Connection reset'); });
  assert.notEqual(interrupted.code, 0);
  assert.match(interrupted.out, /Connection reset/);
  assert.equal((await read(work)).candidate ?? null, null, 'nothing was submitted');
  assert.equal((await read(work)).passedTrialCheck, undefined);
  assert.equal((await read(work)).lease?.epoch, work.epoch, 'lease remains held after interrupted check');

  // Changed HEAD during complete: if HEAD advances while the trial runs, complete refuses to submit on the earlier result.
  const movedDuring: string[] = [];
  const moved = await complete(work, worktree, async request => {
    movedDuring.push(request.head);
    await commit('export const app = 12;\n\nAC-1 — met: moved mid-trial');
    return { head: request.head, host: 'build-a', passed: true, failures: [], output: '' };
  });
  assert.notEqual(moved.code, 0);
  assert.deepEqual(movedDuring, [head]);
  assert.match(moved.out, /HEAD changed|not /i);
  assert.equal((await read(work)).candidate ?? null, null, 'changed HEAD mid-trial submits nothing');

  // Retrying with the old explicit SHA must not reuse the pass after HEAD advanced.
  assert.equal((await read(work)).passedTrialCheck?.head, head);
  const stale = await complete(work, worktree, machine(true, movedDuring), ['--head', head]);
  assert.notEqual(stale.code, 0);
  assert.match(stale.out, /HEAD changed/);
  assert.deepEqual(movedDuring, [head]);
  assert.equal((await read(work)).candidate ?? null, null);

  // Changed HEAD before complete: passing an unchecked older SHA while HEAD is newer refuses before starting a trial.
  const { work: mismatch, commit: commitMismatch, worktree: mismatchTree } = await assigned(8);
  const firstHead = await commitMismatch('export const app = 13;\n\nAC-1 — met: first');
  await commitMismatch('export const app = 14;\n\nAC-1 — met: second');
  const mismatchRan: string[] = [];
  const refusedMismatch = await complete(mismatch, mismatchTree, machine(true, mismatchRan), ['--head', firstHead]);
  assert.notEqual(refusedMismatch.code, 0);
  assert.deepEqual(mismatchRan, [], 'no trial runs when --head does not match checked-out HEAD');
  assert.equal((await read(mismatch)).candidate ?? null, null, 'mismatched HEAD submits nothing');

  // Lost lease before trial: the check is refused for the ended epoch, so no trial runs and nothing submits.
  await engine.execute(worker, 'release', work.id, { epoch: work.epoch }, randomUUID());
  const ran: string[] = [];
  const lost = await complete(work, worktree, machine(true, ran));
  assert.notEqual(lost.code, 0);
  assert.deepEqual(ran, [], 'no trial ran for a lost lease');
  assert.equal((await read(work)).candidate ?? null, null, 'nothing was submitted');

  // Lost lease after an earlier passing trial: cannot submit on the earlier result.
  const { work: lostAfterPass, commit: commitLost, worktree: lostTree } = await assigned(9);
  const passedBeforeLoss = await commitLost('export const app = 15;\n\nAC-1 — met: passed then lost');
  assert.equal((await checkTrial(lostAfterPass, passedBeforeLoss, true)).body.passed, true);
  await engine.execute(worker, 'release', lostAfterPass.id, { epoch: lostAfterPass.epoch }, randomUUID());
  const ranAfterLoss: string[] = [];
  const refusedLostPass = await complete(lostAfterPass, lostTree, machine(true, ranAfterLoss));
  assert.notEqual(refusedLostPass.code, 0);
  assert.deepEqual(ranAfterLoss, []);
  assert.equal((await read(lostAfterPass)).candidate ?? null, null, 'lost lease cannot submit on earlier passing check');

  // Lost lease mid-trial: even if a running trial answers pass, complete cannot submit under the ended epoch.
  const { work: lostMidTrial, commit: commitMidLoss, worktree: midLossTree } = await assigned(10);
  await commitMidLoss('export const app = 16;\n\nAC-1 — met: lost mid-trial');
  const refusedMidLoss = await complete(lostMidTrial, midLossTree, async request => {
    await engine.execute(worker, 'release', lostMidTrial.id, { epoch: lostMidTrial.epoch }, randomUUID());
    return { head: request.head, host: 'build-a', passed: true, failures: [], output: '' };
  });
  assert.notEqual(refusedMidLoss.code, 0);
  assert.equal((await read(lostMidTrial)).candidate ?? null, null, 'lease lost mid-trial cannot submit');
});

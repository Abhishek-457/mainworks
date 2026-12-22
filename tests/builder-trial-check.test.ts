import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runMergeTrial, type MergeTrialInput } from '../src/merge-writer/executor.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { trialHarness } from '../src/merge-writer/trial-container.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { patchEnv } from './helpers/env.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { acquireTrialSlot, acquireVerificationSlot, heavyJobLimit, heldSlots, requestHeavyDrain, setStrictCap, tryTakeHostTrialSlot, tryTakeIdleHostTrialSlot, testMergeLabel, writeMachines } from '../src/master/verification-slots.js';
import { workerPrompt } from '../src/master/dispatch.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import type { Engine } from '../src/engine.js';
import type { Work } from '../src/model.js';

// GY-4908: a Builder's `mainworks check trial` asks the loop to run its committed head as the merge
// trial would — the trial's checkout, checks and bound e2e cases on a build machine — and prints every
// failing check, test and e2e step with the end of its output. It records no proof and satisfies no
// gate, and it takes a build machine's trial slot only when one is free and no merge trial waits.
// The build machine is a stub: machines.json lists it, and the trial placed on it runs here, its
// children unwrapped (the trial container needs Docker) with the harness at this checkout.
const cli = new URL('../bin/mainworks.mjs', import.meta.url).pathname;
const worker = { id: 'worker', role: 'worker' as const }, operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
const credentials = [{ ...worker, token: 'worker-test-token' }, { id: 'host', role: 'coordinator' as const, token: 'host-test-token' }];
let engine: Engine, url = '';
useTestStore('builder-trial-check', { leaseSeconds: 600, principals: [operator, ...credentials], credentials }, ctx => { ({ engine, url } = ctx); engine.gitRunner = null; });

const build = 'gy-compute@build-a';
/** A command that prints `text` and exits `code`, from the fixture's fail.mjs: checks split their command on spaces. */
const failing = (text: string, code: number) => `node fail.mjs ${text.replaceAll(' ', '-')} ${code}`;
const failScript = "console.log(process.argv[2].replaceAll('-', ' ')); process.exit(Number(process.argv[3]));\n";

test('integration:builder-trial-check — check trial runs the head on a free build machine after waiting merge trials, reports every failing check and e2e step with its output, and records no proof', { timeout: 300_000 }, async t => {
  const root = await temporaryDirectory('builder-trial-check', process.cwd());
  const slots = await temporaryDirectory('slots', root), base = await temporaryDirectory('trials', root);
  // This machine has one heavy-job slot and the stub build machine one trial slot.
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: build, away: false, cores: 6, busy: 0, celsius: 40 }]);

  let work = await lifecycle(engine, operator, { type: 'feature', title: 'Trial check', criteria: [{ id: 'AC-1', text: 'Flow passes', proofs: ['e2e:flow', 'e2e:solo'] }] }, { claim: worker });
  const coordinator = await temporaryDirectory('coordinator', root), branch = `mainworks/${work.key.toLowerCase()}-1`, repository = join(root, 'worker');
  await gitRepo({ root: coordinator, files: {} });
  git(coordinator, 'worktree', 'add', '-qb', branch, repository);
  writeFileSync(join(repository, '.gitignore'), '.mainworks/\n');
  writeFileSync(join(repository, 'fail.mjs'), failScript);
  writeFileSync(join(repository, 'mainworks.json'), mergeGateConfigFixture([
    { check: 'lint', command: failing('lint broke in a.ts', 3) }, { check: 'types', command: failing('types broke in b.ts', 4) }, { check: 'format', command: 'node -e "0"' },
  ]));
  mkdirSync(join(repository, 'e2e', 'cases'), { recursive: true });
  const step = (name: string, run: string) => ({ kind: 'command', name, run, timeoutSeconds: 30 });
  writeFileSync(join(repository, 'e2e', 'cases', 'flow.json'), JSON.stringify({ id: 'flow', title: 'Flow', tags: ['api'], target: 'any', required: true, steps: [
    step('first', failing('first step broke', 1)), step('second', 'node -e "0"'), step('third', failing('third step broke', 2)),
  ] }));
  // A case failing on its one step still names it with the end of its output.
  writeFileSync(join(repository, 'e2e', 'cases', 'solo.json'), JSON.stringify({ id: 'solo', title: 'Solo', tags: ['api'], target: 'any', required: false, steps: [
    step('only', `node -e "console.log('solo head line'); console.log('solo tail line'); process.exit(1)"`),
  ] }));
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'a head with two failing checks and three failing e2e steps');
  const head = git(repository, 'rev-parse', 'HEAD');
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'test', path: repository, branch }, randomUUID());
  const eventsBefore = (await engine.store.events(work.id)).length;

  // The stub build machine: the trial the loop places there runs here, as the merge trial's code runs it.
  const run: ChildRun = async (command, args, options = {}) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    const script = args.find(arg => arg.endsWith('.mjs') && !arg.includes('loader'));
    if (script?.includes('/e2e-')) writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, process.cwd()));
    return defaultChildRun(command, args.map(arg => arg.replaceAll(trialHarness, process.cwd())), { ...options, wrapper: undefined });
  };
  const placed: MergeTrialInput[] = [];
  const order: string[] = [];
  const onBuildMachine = async (input: MergeTrialInput) => {
    placed.push(input);
    order.push('builder trial');
    assert.equal(heldSlots(slots).find(entry => entry.owner?.host === build)?.owner?.label, `builder trial check ${work.key}`, 'the run holds the build machine\'s trial slot');
    return runMergeTrial({ ...input, trialHost: undefined, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] }, e2eOrigins: { flow: 'http://127.0.0.1:1', solo: 'http://127.0.0.1:1' } });
  };

  // Merge trial A holds the build machine, B this machine's slots, and C waits in the queue.
  const a = await tryTakeHostTrialSlot(slots, testMergeLabel('GY-A'));
  assert.ok(a);
  const b: Awaited<ReturnType<typeof acquireVerificationSlot>>[] = [];
  for (let slot = 0; slot < heavyJobLimit(slots); slot++) b.push(await acquireVerificationSlot({ directory: slots, label: testMergeLabel(`GY-B${slot}`), pollMs: 20 }));
  const c = acquireTrialSlot({ directory: slots, label: testMergeLabel('GY-C'), pollMs: 20 }).then(held => { order.push('merge trial C'); return held; });

  const hostMutation = (path: string, data: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body: data });
  const pump = workerVerificationPump(coordinator, () => 'test', hostMutation, () => base, undefined, undefined,
    request => runBuilderTrial({ ...request, slots, pollMs: 20, trial: onBuildMachine }));
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  t.after(() => clearInterval(pumping));

  const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, MAINWORKS_URL: url, MAINWORKS_TOKEN: 'worker-test-token' };
  const checking = defaultChildRun(process.execPath, [cli, 'check', 'trial'], { cwd: repository, env, timeoutMs: 240_000 })
    .then(out => ({ code: 0, out }), (error: any) => ({ code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` }));

  // While merge trials hold or wait for every slot, the Builder's run waits; it starts only after C.
  await new Promise(done => setTimeout(done, 1_500));
  assert.deepEqual(order, [], 'nothing ran while every slot was held');
  a.release();
  const cHeld = await c;
  await new Promise(done => setTimeout(done, 500));
  assert.deepEqual(order, ['merge trial C'], 'the waiting merge trial took the freed build machine, not the Builder');
  cHeld.release();
  const result = await checking;
  for (const held of b) held.release();
  assert.deepEqual(order, ['merge trial C', 'builder trial']);

  // The run is the merge trial's own, placed on the build machine, kept going, with the item's bound cases.
  assert.equal(placed.length, 1);
  assert.equal(placed[0]!.trialHost, build);
  assert.equal(placed[0]!.mergeSha, head);
  assert.equal(placed[0]!.keepGoing, true);
  assert.ok(placed[0]!.signal instanceof AbortSignal && !placed[0]!.signal.aborted, 'the run carries its deadline as a signal');
  assert.deepEqual(placed[0]!.e2eProofs, ['e2e:flow', 'e2e:solo']);
  assert.equal(heldSlots(slots).length, 0, 'every slot is free once the run ends');

  // Every failing check and both failing e2e steps come back with their output; the passing step does not.
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /FAILED test lint/);
  assert.match(result.out, /FAILED test types/);
  assert.doesNotMatch(result.out, /FAILED test format/);
  assert.match(result.out, /lint broke in a\.ts/);
  assert.match(result.out, /types broke in b\.ts/);
  assert.match(result.out, /FAILED e2e case flow: step 1 first/);
  assert.match(result.out, /first step broke/);
  assert.match(result.out, /step 3 third/);
  assert.match(result.out, /third step broke/);
  assert.doesNotMatch(result.out, /step 2 second/);
  assert.match(result.out, /FAILED e2e case solo: step 1 only: [^\n]*\n(?:[^\n]*\n)*?solo tail line\n/, 'a single failing step keeps the tail of its output');
  assert.match(result.out, new RegExp(`trial check failed: 4 failure\\(s\\) on ${head.slice(0, 12)} on ${build}; no proof recorded, the merge trial still decides`));

  // It records nothing on the item: no proof, no verification, no gate input.
  const after = await engine.store.events(work.id);
  assert.equal(after.length, eventsBefore, `no event was recorded: ${after.slice(eventsBefore).map(event => event.kind).join(', ')}`);
  const current = (await engine.store.list()).find(item => item.id === work.id)!;
  assert.equal(current.passedVerification, undefined);
  assert.equal(current.candidate ?? null, null, 'nothing was submitted');
  assert.deepEqual(current.evidence ?? [], [], 'no proof evidence was recorded');
});

test('integration:builder-trial-check — when the build machine drops, the run\'s local part waits behind merge trials for this machine\'s slot and holds just one', { timeout: 120_000 }, async t => {
  const root = await temporaryDirectory('builder-trial-fallback', process.cwd());
  const slots = await temporaryDirectory('slots', root), marker = join(root, 'ran');
  patchEnv({ MAINWORKS_VERIFICATION_SLOTS_DIR: slots, MAINWORKS_HWMON: join(root, 'no-sensor') }, t);
  // One slot on this machine, under a strict cap of one: a second take by the same run would never be granted.
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: build, away: false, cores: 6, busy: 0, celsius: 40 }]);
  setStrictCap(slots, { value: 1, until: new Date(Date.now() + 3_600_000).toISOString() }, 'test');
  const { head } = await gitRepo({ root: join(root, 'repo'), files: { 'mainworks.json': mergeGateConfigFixture([{ check: 'mark', command: `node -e require("fs").writeFileSync(${JSON.stringify(marker)},"")` }]) } });
  // The build machine is gone: its SSH fails, so the whole trial falls back to this machine.
  const run: ChildRun = async (command, args, options = {}) => {
    if (command === 'ssh') throw Object.assign(new Error('ssh: connect to host build-a: No route to host'), { status: 255, stdout: '', stderr: 'ssh: connect to host build-a: No route to host' });
    return defaultChildRun(command, args, command === 'git' ? options : { ...options, wrapper: undefined });
  };
  const b = await acquireVerificationSlot({ directory: slots, label: testMergeLabel('GY-B'), pollMs: 20 });
  const order: string[] = [];
  const trial = runTrial({ root: join(root, 'repo'), base: await temporaryDirectory('trials', root), mergeSha: head, changedFiles: ['mainworks.json'], timeoutMs: 90_000, retries: 0, secretScan: false,
    key: 'GY-L', trialHost: build, keepGoing: true, localSlot: 'builder trial check GY-L', run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] } })
    .then(verdict => { order.push('builder trial'); return verdict; });
  await new Promise(done => setTimeout(done, 1_000));
  // A merge trial queued after the run started still goes first.
  const c = acquireVerificationSlot({ directory: slots, label: testMergeLabel('GY-C'), pollMs: 20 }).then(held => { order.push('merge trial C'); return held; });
  await new Promise(done => setTimeout(done, 300));
  b.release();
  const cHeld = await c;
  await new Promise(done => setTimeout(done, 500));
  assert.deepEqual(order, ['merge trial C']);
  assert.equal(existsSync(marker), false, 'the local part did not run ahead of merge trial C');
  cHeld.release();
  const verdict = await trial;
  assert.equal(verdict.build, 'pass', verdict.logTail);
  assert.deepEqual(verdict.tests.failed, [], verdict.logTail);
  assert.ok(existsSync(marker), 'the check ran on this machine under one slot');
  assert.equal(heldSlots(slots).length, 0);
});

test('integration:builder-trial-check — a local fallback waiting on a drained machine ends at the run\'s deadline, and a drain holds back the build machine too', { timeout: 60_000 }, async t => {
  const root = await temporaryDirectory('builder-trial-deadline', process.cwd());
  const slots = await temporaryDirectory('slots', root);
  patchEnv({ MAINWORKS_VERIFICATION_SLOTS_DIR: slots }, t);
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: build, away: false, cores: 6, busy: 0, celsius: 40 }]);
  requestHeavyDrain(slots, 'test drain', 'test');
  assert.equal(await tryTakeIdleHostTrialSlot(slots, 'builder trial check GY-D'), null, 'a drain holds back the build machine');
  const { head } = await gitRepo({ root: join(root, 'repo'), files: { 'mainworks.json': mergeGateConfigFixture([{ check: 'pass', command: 'node -e 0' }]) } });
  const run: ChildRun = async (command, args, options = {}) => {
    if (command === 'ssh') throw Object.assign(new Error('ssh: No route to host'), { status: 255, stdout: '', stderr: 'ssh: No route to host' });
    return defaultChildRun(command, args, command === 'git' ? options : { ...options, wrapper: undefined });
  };
  const started = Date.now();
  await assert.rejects(runTrial({ root: join(root, 'repo'), base: await temporaryDirectory('trials', root), mergeSha: head, changedFiles: ['mainworks.json'], timeoutMs: 30_000, retries: 0, secretScan: false,
    key: 'GY-D', trialHost: build, keepGoing: true, localSlot: 'builder trial check GY-D', run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] }, signal: AbortSignal.timeout(1_500) }));
  assert.ok(Date.now() - started < 20_000, 'the wait ended at the deadline');
  assert.equal(heldSlots(slots).length, 0);
});

test('integration:builder-trial-check — a merge trial run alone still stops at the first failing check, as it decides today', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('merge-trial-stops', process.cwd());
  const { head: baseTip } = await gitRepo({ root, files: { 'fail.mjs': failScript, 'mainworks.json': mergeGateConfigFixture([{ check: 'lint', command: failing('lint broke', 3) }, { check: 'types', command: failing('types broke', 4) }]) } });
  const run: ChildRun = (command, args, options = {}) => defaultChildRun(command, args, command === 'git' ? options : { ...options, wrapper: undefined });
  const verdict = await runMergeTrial({ root, base: await temporaryDirectory('trials', root), mergeSha: baseTip, changedFiles: ['mainworks.json'], timeoutMs: 60_000, retries: 0, secretScan: false,
    proofs: [], proofFiles: [], attribute: false, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] } });
  assert.deepEqual(verdict.tests.failed, ['lint']);
});

test('integration:builder-trial-check — with no build machine added, check trial runs nothing, says so in one line and passes its head to the merge trial', async () => {
  const slots = await temporaryDirectory('no-build-machine', process.cwd());
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }]);
  assert.deepEqual(await runBuilderTrial({ root: slots, base: slots, baseBranch: 'main', head: '0'.repeat(40), work: { key: 'GY-1', criteria: [] }, slots }),
    { head: '0'.repeat(40), host: '', passed: true, failures: [], output: 'This install has no build machine, so check trial runs nothing: the merge trial alone checks this head.' });
  assert.equal(heldSlots(slots).length, 0);
});

test('integration:builder-trial-check — the Builder brief and complete guide name complete as the one final command, which runs the trial check on the final head, with check trial kept for earlier feedback', async () => {
  const brief = workerPrompt({ cliPath: '/bin/mainworks.mjs', kind: 'claude' }, { key: 'GY-4908', title: 'Example', type: 'feature' }, { principal: 'mainworks-worker-1' }, 1);
  assert.ok(brief.includes('5. After all commits, complete checks HEAD. Optional: node /bin/mainworks.mjs check trial GY-4908. '));
  assert.doesNotMatch(brief, /check trial GY-4908 on your final head before complete/);
  assert.ok(brief.indexOf('check trial GY-4908') < brief.indexOf('You decide and act on your own; end with complete'));
  const guide = await defaultChildRun(process.execPath, [cli, 'guide', 'complete'], { cwd: process.cwd() });
  assert.match(guide, /Make `complete` your one final command after all commits: when no trial check passed on the submitted head, it runs `check trial` on it first/);
  assert.match(guide, /Run `check trial GY-N` earlier only for feedback/);
});

// GY-5555: a Builder trial check for a closed item, or under a lease epoch that has ended, never starts
// and takes no heavy-job slot; one already running stops on the loop's next cycle and frees its slots.

const mutate = (path: string, body: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body });
const requestTrial = (work: Work, head: string, epoch: number) => api(url, 'worker-test-token', `work/${work.id}/worker-verification`, { body: { mode: 'trial', head, epoch } });
const close = (work: Work) => mutate(`work/${work.id}/close`, { kind: 'obsolete', reason: 'No longer wanted' });
const snapshot = () => engine.store.list();

async function fixture(name: string, check: string) {
  const root = await temporaryDirectory(name, process.cwd());
  const slots = await temporaryDirectory('slots', root), base = await temporaryDirectory('trials', root);
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: build, away: false, cores: 6, busy: 0, celsius: 40 }]);
  const work = await lifecycle(engine, operator, { type: 'feature', title: name, criteria: [{ id: 'AC-1', text: 'Flow passes', proofs: ['e2e:flow'] }] }, { claim: worker });
  const coordinatorRoot = await temporaryDirectory('coordinator', root), branch = `mainworks/${work.key.toLowerCase()}-1`, repository = join(root, 'worker');
  await gitRepo({ root: coordinatorRoot, files: {} });
  git(coordinatorRoot, 'worktree', 'add', '-qb', branch, repository);
  writeFileSync(join(repository, '.gitignore'), '.mainworks/\n');
  writeFileSync(join(repository, 'mainworks.json'), mergeGateConfigFixture([{ check: 'slow', command: check }]));
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'a head with one slow check');
  const head = git(repository, 'rev-parse', 'HEAD');
  await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'test', path: repository, branch }, randomUUID());
  const placed: MergeTrialInput[] = [];
  const run: ChildRun = (command, args, options = {}) => defaultChildRun(command, args, command === 'git' ? options : { ...options, wrapper: undefined });
  // The stub build machine: the trial placed there runs here, as the merge trial's code runs it.
  const onBuildMachine = (input: MergeTrialInput) => { placed.push(input); return runMergeTrial({ ...input, trialHost: undefined, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] }, e2eOrigins: { flow: 'http://127.0.0.1:1' } }); };
  const pump = workerVerificationPump(coordinatorRoot, () => 'test', mutate, () => base, undefined, undefined,
    request => runBuilderTrial({ ...request, slots, pollMs: 20, trial: onBuildMachine }));
  return { root, slots, work, head, pump, placed };
}

test('unit:closed-item-trial-check-refused — a trial check for a closed item or an ended lease epoch is refused in one line naming the item and its state, and takes no slot', { timeout: 60_000 }, async () => {
  // A closed item: refused at the request, before anything is queued for a host.
  const closed = await fixture('closed-refused', 'node -e 0');
  await close(closed.work);
  const refusedClosed = await requestTrial(closed.work, closed.head, 1);
  assert.equal(refusedClosed.status, 409);
  assert.equal(refusedClosed.body.error, `${closed.work.key} is closed as obsolete: its trial check does not run`);
  await closed.pump(await snapshot());
  assert.deepEqual(heldSlots(closed.slots), [], 'no heavy-job slot was taken on any machine');
  assert.equal(closed.placed.length, 0, 'no trial ran');

  // An ended lease epoch: the Builder released epoch 1 and the item was claimed again under epoch 2.
  const ended = await fixture('ended-refused', 'node -e 0');
  await engine.execute(worker, 'release', ended.work.id, { epoch: 1 }, randomUUID());
  assert.equal((await engine.execute(worker, 'claim', ended.work.id, {}, randomUUID())).lease?.epoch, 2);
  const refusedEnded = await requestTrial(ended.work, ended.head, 1);
  assert.equal(refusedEnded.status, 409);
  assert.equal(refusedEnded.body.error, `${ended.work.key}'s lease epoch 1 has ended: its trial check does not run`);
  await ended.pump(await snapshot());
  assert.deepEqual(heldSlots(ended.slots), []);
  assert.equal(ended.placed.length, 0);

  // A request queued under a live lease, whose item closed before the host took it, is refused by the host without a slot.
  const queued = await fixture('queued-refused', 'node -e 0');
  const asking = requestTrial(queued.work, queued.head, 1);
  await new Promise(done => setTimeout(done, 300));
  await close(queued.work);
  await queued.pump(await snapshot());
  const refusedQueued = await asking;
  assert.equal(refusedQueued.status, 422);
  assert.equal(refusedQueued.body.error, `${queued.work.key} is closed as obsolete: its trial check does not run`);
  assert.deepEqual(heldSlots(queued.slots), []);
  assert.equal(queued.placed.length, 0);
});

test('integration:closed-item-trial-check-stops — an item closed while its trial check runs stops the check on the next loop cycle and frees its slots on every machine', { timeout: 120_000 }, async () => {
  const marker = join(await temporaryDirectory('marker', process.cwd()), 'pid');
  // The check records its pid and runs for longer than the test.
  const check = `node -e require("fs").writeFileSync(${JSON.stringify(marker)},String(process.pid));setTimeout(()=>{},600000)`;
  const { work, head, pump, slots, placed } = await fixture('closed-stops', check);
  const asking = requestTrial(work, head, 1);
  // The loop's cycles: each passes the pump the open work, as the loop's snapshot does.
  const deadline = Date.now() + 60_000;
  while (!existsSync(marker) || !readFileSync(marker, 'utf8')) {
    assert.ok(Date.now() < deadline, 'the check started');
    await pump(await snapshot());
    await new Promise(done => setTimeout(done, 50));
  }
  const pid = Number(readFileSync(marker, 'utf8'));
  assert.equal(placed.length, 1);
  assert.ok(heldSlots(slots).some(entry => entry.owner?.label === `builder trial check ${work.key}` && entry.owner?.host === build), 'the check holds the build machine\'s slot');

  await close(work);
  // One cycle: the pump sees the item closed.
  await pump(await snapshot());
  const reply = await asking;
  assert.equal(reply.status, 422);
  assert.equal(reply.body.error, `${work.key} is closed as obsolete: its trial check does not run`);
  assert.deepEqual(heldSlots(slots), [], 'every heavy-job slot on every machine is free');
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let wait = 0; alive() && wait < 100; wait++) await new Promise(done => setTimeout(done, 50));
  assert.equal(alive(), false, 'the check\'s process stopped');
});

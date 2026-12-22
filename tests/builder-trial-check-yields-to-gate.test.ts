import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { until } from './helpers/until.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runMergeTrial, type MergeTrialInput } from '../src/merge-writer/executor.js';
import { trialHarness } from '../src/merge-writer/trial-container.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import {
  acquireVerificationSlot,
  activeBuilderTrialCount,
  activeTrialCount,
  heldSlots,
  setStrictCap,
  takeIdleSlot,
  testMergeLabel,
  tryTakeHostTrialSlot,
  tryTakeIdleHostTrialSlot,
  writeMachines,
} from '../src/master/verification-slots.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import type { Engine } from '../src/engine.js';

const cli = new URL('../bin/mainworks.mjs', import.meta.url).pathname;
const worker = { id: 'worker', role: 'worker' as const };
const operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
const credentials = [
  { ...worker, token: 'worker-test-token' },
  { id: 'host', role: 'coordinator' as const, token: 'host-test-token' },
];
let engine: Engine, url = '';
useTestStore('builder-trial-check-yields-to-gate', { leaseSeconds: 600, principals: [operator, ...credentials], credentials }, ctx => {
  ({ engine, url } = ctx);
  engine.gitRunner = null;
});

const buildA = 'gy-compute@build-a';
const buildB = 'gy-compute@build-b';
const gateLine = 'waiting for the release check: it has first claim on trial slots';

test('integration:builder-trial-check-yields-to-gate — AC-1: on a one-slot machine, a waiting gate takes the next freed slot before a queued builder check, and while a gate is in flight builder checks leave half of each machine free', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('builder-yields-ac1', process.cwd());

  // Part 1: One-slot fixture machine with a running builder check, a queued gate, and a second waiting builder check.
  // Order must be: builder-1 -> gate -> builder-2.
  const oneSlot = await temporaryDirectory('one-slot', root);
  writeMachines(oneSlot, [
    { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
    { name: buildA, away: false, cores: 6, busy: 0, celsius: 40 },
  ]);
  setStrictCap(oneSlot, { value: 1, until: new Date(Date.now() + 3_600_000).toISOString() }, 'test');

  const order: string[] = [];
  const builder1 = await takeIdleSlot(oneSlot, 'builder trial check GY-1', undefined, undefined, 20);
  order.push('builder-1');

  const gateWaiting = acquireVerificationSlot({
    directory: oneSlot,
    label: testMergeLabel('batch-gate'),
    step: 'batch gate',
    reserved: true,
    pollMs: 20,
    hwmon: join(root, 'no-hwmon'),
  }).then(held => {
    order.push('gate');
    return held;
  });
  const builder2Waiting = takeIdleSlot(oneSlot, 'builder trial check GY-2', undefined, undefined, 20).then(held => {
    order.push('builder-2');
    return held;
  });

  await new Promise(done => setTimeout(done, 200));
  assert.deepEqual(order, ['builder-1'], 'neither queued gate nor second builder check started while slot is held');

  builder1.release();
  const gateHeld = await gateWaiting;
  await new Promise(done => setTimeout(done, 250));
  assert.deepEqual(order, ['builder-1', 'gate'], 'waiting gate took the freed slot ahead of the queued builder check');

  gateHeld.release();
  const builder2Held = await builder2Waiting;
  assert.deepEqual(order, ['builder-1', 'gate', 'builder-2'], 'second builder check ran only after the gate finished');
  builder2Held.release();
  assert.equal(heldSlots(oneSlot).length, 0);

  // Part 2: While a batch gate is in flight on gateSlot (no strict cap), a one-slot machine leaves 0 slots for builder checks.
  const gateInFlight = await temporaryDirectory('gate-in-flight', root);
  writeMachines(gateInFlight, [
    { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
    { name: buildA, away: false, cores: 6, busy: 0, celsius: 40 },
  ]);
  const runningGate = await acquireVerificationSlot({
    directory: gateInFlight,
    label: testMergeLabel('batch-gate'),
    step: 'batch gate',
    reserved: true,
    pollMs: 20,
  });

  // On a 1-slot build machine, gate has first claim on half (ceil(1/2) = 1), so builder check must wait.
  assert.equal(await tryTakeIdleHostTrialSlot(gateInFlight, 'builder trial check GY-3'), null,
    'builder check yields 1-slot build machine while batch gate is in flight');

  // On a 1-slot local machine, takeIdleSlot must also wait until the gate releases.
  const localOrder: string[] = [];
  const localWaiting = takeIdleSlot(gateInFlight, 'builder trial check GY-4', undefined, undefined, 20).then(held => {
    localOrder.push('builder-local');
    return held;
  });
  await new Promise(done => setTimeout(done, 250));
  assert.deepEqual(localOrder, [], 'builder check yields 1-slot local machine while batch gate is in flight');

  runningGate.release();
  const localHeld = await localWaiting;
  assert.deepEqual(localOrder, ['builder-local'], 'builder check runs once the gate finishes');
  localHeld.release();

  // Part 3: On a 4-slot machine with a batch gate in flight, builder checks take at most half (2 of 4) and leave the other half for the gate.
  const fourSlot = await temporaryDirectory('four-slot', root);
  writeMachines(fourSlot, [
    { name: 'lead', local: true, away: false, cores: 24, busy: 0, celsius: 40 },
    { name: buildA, away: false, cores: 24, busy: 12, celsius: 40 },
    { name: buildB, away: false, cores: 24, busy: 2, celsius: 40 },
  ]);
  const gate4 = await acquireVerificationSlot({
    directory: fourSlot,
    label: testMergeLabel('batch-gate'),
    step: 'batch gate',
    reserved: true,
    pollMs: 20,
  });

  // Prefers build-b (more free cores: 22 vs 12) and caps each 4-slot build machine at 2 while gate is in flight.
  const h1 = await tryTakeIdleHostTrialSlot(fourSlot, 'builder trial check GY-10');
  assert.ok(h1);
  assert.equal(h1.host, buildB, 'prefers the build machine with more free cores');
  const h2 = await tryTakeIdleHostTrialSlot(fourSlot, 'builder trial check GY-11');
  assert.ok(h2);
  const h3 = await tryTakeIdleHostTrialSlot(fourSlot, 'builder trial check GY-12');
  assert.ok(h3);
  const h4 = await tryTakeIdleHostTrialSlot(fourSlot, 'builder trial check GY-13');
  assert.ok(h4);
  // Both 4-slot build machines now hold 2 each (half of 4); a 5th builder check must wait.
  assert.equal(await tryTakeIdleHostTrialSlot(fourSlot, 'builder trial check GY-14'), null,
    'each 4-slot build machine leaves half its slots for the in-flight gate');

  // Local 4-slot machine also caps builder checks at half (2 of 4) while gate is in flight.
  const l1 = await takeIdleSlot(fourSlot, 'builder trial check GY-20', undefined, undefined, 20);
  const l2 = await takeIdleSlot(fourSlot, 'builder trial check GY-21', undefined, undefined, 20);
  let thirdLocalTook = false;
  const abortThird = new AbortController();
  const l3 = takeIdleSlot(fourSlot, 'builder trial check GY-22', undefined, abortThird.signal, 20)
    .then(held => { thirdLocalTook = true; held.release(); })
    .catch(() => {});
  await new Promise(done => setTimeout(done, 250));
  assert.equal(thirdLocalTook, false, '4-slot local machine leaves half its slots free while batch gate is in flight');
  abortThird.abort(new Error('done'));
  await l3;

  for (const held of [h1, h2, h3, h4, l1, l2, gate4]) held.release();
  assert.equal(heldSlots(fourSlot).length, 0);
});

test('integration:builder-trial-check-yields-to-gate — AC-2: builder trial checks count toward trialCap with merge trials; with trialCap=1 and one merge trial running, check trial waits and tells its Builder in one line', { timeout: 180_000 }, async t => {
  const root = await temporaryDirectory('builder-yields-ac2', process.cwd());
  const slots = await temporaryDirectory('slots', root);
  const base = await temporaryDirectory('trials', root);
  // Build machine has 2 slots (12 cores) so a build-machine slot IS free — only trialCap=1 holds the builder check back.
  writeMachines(slots, [
    { name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 },
    { name: buildA, away: false, cores: 12, busy: 0, celsius: 40 },
  ]);

  let work = await lifecycle(engine, operator, {
    type: 'bug',
    title: 'Trial cap check',
    criteria: [{ id: 'AC-1', text: 'Passes', proofs: ['e2e:ok'] }],
  }, { claim: worker });
  const coordinator = await temporaryDirectory('coordinator', root);
  const branch = `mainworks/${work.key.toLowerCase()}-1`;
  const repository = join(root, 'worker');
  await gitRepo({ root: coordinator, files: {} });
  git(coordinator, 'worktree', 'add', '-qb', branch, repository);
  writeFileSync(join(repository, '.gitignore'), '.mainworks/\n');
  writeFileSync(join(repository, 'mainworks.json'), mergeGateConfigFixture([{ check: 'ok', command: 'node -e "0"' }]));
  mkdirSync(join(repository, 'e2e', 'cases'), { recursive: true });
  writeFileSync(join(repository, 'e2e', 'cases', 'ok.json'), JSON.stringify({
    id: 'ok', title: 'Ok', tags: ['api'], target: 'any', required: false,
    steps: [{ kind: 'command', name: 'pass', run: 'node -e "0"', timeoutSeconds: 30 }],
  }));
  git(repository, 'add', '-A');
  git(repository, 'commit', '-qm', 'passing check');
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'test', path: repository, branch }, randomUUID());

  const run: ChildRun = async (command, args, options = {}) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    const script = args.find(arg => arg.endsWith('.mjs') && !arg.includes('loader'));
    if (script?.includes('/e2e-')) writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, process.cwd()));
    return defaultChildRun(command, args.map(arg => arg.replaceAll(trialHarness, process.cwd())), { ...options, wrapper: undefined });
  };
  const order: string[] = [];
  const onBuildMachine = async (input: MergeTrialInput) => {
    order.push('builder trial');
    return runMergeTrial({ ...input, trialHost: undefined, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] }, e2eOrigins: { ok: 'http://127.0.0.1:1' } });
  };

  // One merge trial is already running on the 2-slot build machine (1 slot still free on buildA).
  const mergeTrial = await tryTakeHostTrialSlot(slots, testMergeLabel('GY-M'));
  assert.ok(mergeTrial, 'merge trial holds one of the two build-machine slots');

  const waitLines: string[] = [];
  const mutate = (path: string, data: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body: data });
  const pump = workerVerificationPump(
    coordinator,
    () => 'test',
    mutate,
    () => base,
    undefined,
    undefined,
    request => runBuilderTrial({
      ...request,
      slots,
      pollMs: 20,
      trial: onBuildMachine,
      onWait: line => { waitLines.push(line); request.onWait?.(line); },
    }),
    () => 1,
  );
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  t.after(() => clearInterval(pumping));

  const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, MAINWORKS_URL: url, MAINWORKS_TOKEN: 'worker-test-token' };
  let cliStdout = '';
  let cliStderr = '';
  const child = spawn(process.execPath, [cli, 'check', 'trial'], { cwd: repository, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => { cliStdout += chunk; });
  child.stderr.on('data', chunk => { cliStderr += chunk; });
  const checking = new Promise<{ code: number; out: string; err: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code: code ?? 1, out: cliStdout, err: cliStderr }));
  });

  // Wait until the Builder's CLI prints the one-line trialCap wait message on stderr while mergeTrial still runs.
  await until(() => cliStderr.includes('trialCap'), 'Builder CLI prints the one-line trialCap wait message', 15_000, 100);
  assert.deepEqual(order, [], 'builder trial check waited while merge trial held the trialCap=1 slot');
  assert.equal(waitLines.length, 1, 'Builder is told in one line');
  assert.match(waitLines[0]!, /trialCap/i, 'wait line names trialCap');
  assert.ok(!waitLines[0]!.includes('\n'), 'wait message is a single line');
  assert.equal(cliStderr.trim().split('\n').length, 1, 'Builder CLI printed one wait line');
  assert.equal(activeTrialCount(slots), 1, 'running merge trial counts as 1 active trial');

  // Once the merge trial ends, the builder trial check runs and passes.
  mergeTrial.release();
  const result = await checking;
  assert.equal(result.code, 0, `${result.out}\n${result.err}`);
  assert.deepEqual(order, ['builder trial']);
  assert.equal(heldSlots(slots).length, 0);

  // Inverse: a running builder trial check counts toward trialCap together with merge trials.
  const heldBuilder = await tryTakeIdleHostTrialSlot(slots, 'builder trial check GY-INV', undefined, { trialCap: 1 });
  assert.ok(heldBuilder, 'builder trial check acquires a slot under trialCap=1 when idle');
  assert.equal(activeTrialCount(slots), 1, 'builder trial check counts toward activeTrialCount');
  assert.equal(activeBuilderTrialCount(slots), 1, 'builder trial check counts toward activeBuilderTrialCount');
  assert.equal(await tryTakeIdleHostTrialSlot(slots, 'builder trial check GY-INV-2', undefined, { trialCap: 1 }), null,
    'second builder trial check waits under trialCap=1');
  heldBuilder.release();
  assert.equal(heldSlots(slots).length, 0);
});

// GY-5799: main's latest batch gate already knows a case red. A Builder trial check must not fail a head
// for it: the run still reports the failing case, and the check names it as already red on main instead.
test('integration:builder-trial-check-yields-to-gate — AC-3: a head whose check fails only a case known red on main is submitted, and the output names that case as already red on main', { timeout: 180_000 }, async t => {
  const root = await temporaryDirectory('builder-known-red', process.cwd());
  const slots = await temporaryDirectory('slots', root), base = await temporaryDirectory('trials', root);
  writeMachines(slots, [
    { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
    { name: buildA, away: false, cores: 6, busy: 0, celsius: 40 },
  ]);
  let work = await lifecycle(engine, operator, {
    type: 'bug', title: 'Known red case', criteria: [{ id: 'AC-1', text: 'The change lands', proofs: ['e2e:known-red'] }],
  }, { claim: worker });
  const coordinator = await temporaryDirectory('coordinator', root);
  const branch = `mainworks/${work.key.toLowerCase()}-1`, repository = join(root, 'worker');
  await gitRepo({ root: coordinator, files: {} });
  git(coordinator, 'worktree', 'add', '-qb', branch, repository);
  writeFileSync(join(repository, '.gitignore'), '.mainworks/\n');
  writeFileSync(join(repository, 'mainworks.json'), mergeGateConfigFixture([{ check: 'ok', command: 'node -e "0"' }]));
  mkdirSync(join(repository, 'e2e', 'cases'), { recursive: true });
  writeFileSync(join(repository, 'e2e', 'cases', 'known-red.json'), JSON.stringify({
    id: 'known-red', title: 'Known red', tags: ['api'], target: 'any', required: false,
    steps: [{ kind: 'command', name: 'the case fails on main too', run: 'node -e "process.exit(1)"', timeoutSeconds: 30 }],
  }));
  git(repository, 'add', '-A');
  git(repository, 'commit', '-qm', 'a head whose only failure is a known-red case');
  const head = git(repository, 'rev-parse', 'HEAD');
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'test', path: repository, branch }, randomUUID());

  const run: ChildRun = async (command, args, options = {}) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    const script = args.find(arg => arg.endsWith('.mjs') && !arg.includes('loader'));
    if (script?.includes('/e2e-')) writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, process.cwd()));
    return defaultChildRun(command, args.map(arg => arg.replaceAll(trialHarness, process.cwd())), { ...options, wrapper: undefined });
  };
  const onBuildMachine = (input: MergeTrialInput) => runMergeTrial({ ...input, trialHost: undefined, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] }, e2eOrigins: { 'known-red': 'http://127.0.0.1:1' } });
  const mutate = (path: string, data: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body: data });
  const pump = workerVerificationPump(
    coordinator,
    () => 'test',
    mutate,
    () => base,
    undefined,
    undefined,
    request => runBuilderTrial({ ...request, slots, pollMs: 20, trial: onBuildMachine }),
  );
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  t.after(() => clearInterval(pumping));

  const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, MAINWORKS_URL: url, MAINWORKS_TOKEN: 'worker-test-token' };
  const checkTrial = () => new Promise<{ code: number; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'check', 'trial'], { cwd: repository, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { out += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code: code ?? 1, out }));
  });

  // Before main's gate knows the case red, the same head fails its check as today.
  const failing = await checkTrial();
  assert.equal(failing.code, 1, failing.out);
  assert.match(failing.out, /FAILED e2e case known-red/);
  assert.doesNotMatch(failing.out, /already red on main/);

  // Main's latest batch gate records the case red; the same head's check now passes and names it.
  await writeGateRecord(gateRecordPath(coordinator), {
    ...bootstrapGate('cryptob1/project', head), verified: head, verifiedAt: new Date().toISOString(),
    results: { [head]: { 'e2e:known-red': true } },
  });
  const passing = await checkTrial();
  assert.equal(passing.code, 0, passing.out);
  assert.match(passing.out, /already red on main: e2e case known-red/);
  assert.doesNotMatch(passing.out, /FAILED e2e case known-red/);
  assert.match(passing.out, new RegExp(`trial check passed on ${head.slice(0, 12)}`));
  assert.equal(heldSlots(slots).length, 0);

  // The Builder submits the head the check passed: the control plane observes it and binds it as the candidate.
  engine.gitRunner = gitRunnerFor(coordinator);
  const submitted = await engine.execute(worker, 'submit', work.id, { epoch: 1, head }, randomUUID()).finally(() => { engine.gitRunner = null; });
  assert.equal(submitted.candidate?.sha, head, 'the head whose only failure was known red on main is submitted');
  assert.equal(submitted.submission?.epoch, 1);
});

// GY-5839: seeding only e2e:fresh as red on main must never excuse an independent failing
// tests/fresh.test.ts through runBuilderTrial / check trial — no guessed basename alias.
test('integration:builder-trial-check-yields-to-gate — GY-5839: seeding only e2e:fresh as red never exempts an independent failing tests/fresh.test.ts with 1 !== 2 through check trial', { timeout: 180_000 }, async t => {
  const root = await temporaryDirectory('builder-known-red-fresh-e2e', process.cwd());
  const slots = await temporaryDirectory('slots', root), base = await temporaryDirectory('trials', root);
  writeMachines(slots, [
    { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
    { name: buildA, away: false, cores: 6, busy: 0, celsius: 40 },
  ]);
  let work = await lifecycle(engine, operator, {
    type: 'bug', title: 'Same basename failure', criteria: [{ id: 'AC-1', text: 'Fails honestly', proofs: ['e2e:ok'] }],
  }, { claim: worker });
  const coordinator = await temporaryDirectory('coordinator', root);
  const branch = `mainworks/${work.key.toLowerCase()}-1`, repository = join(root, 'worker');
  await gitRepo({ root: coordinator, files: {} });
  git(coordinator, 'worktree', 'add', '-qb', branch, repository);
  writeFileSync(join(repository, '.gitignore'), '.mainworks/\n');
  writeFileSync(join(repository, 'package.json'), JSON.stringify({
    name: 'fresh-fixture', version: '1.0.0', type: 'module',
    scripts: { build: 'node -e "0"' },
  }));
  writeFileSync(join(repository, 'select.mjs'), "console.log('tests/fresh.test.ts');\n");
  writeFileSync(join(repository, 'run-tests.mjs'), `import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const files = readFileSync(process.argv[process.argv.indexOf('--files-from') + 1], 'utf8').split('\\n').filter(Boolean);
const results = files.map(file => {
  const ran = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { stdio: 'inherit' });
  return { file, durationMs: 1, passed: ran.status === 0 };
});
writeFileSync(process.argv[process.argv.indexOf('--durations') + 1], results.map(r => JSON.stringify(r)).join('\\n') + '\\n');
process.exit(results.every(r => r.passed) ? 0 : 1);
`);
  writeFileSync(join(repository, 'mainworks.json'), mergeGateConfigFixture([{
    check: 'test',
    command: 'node run-tests.mjs',
    selection: { command: 'node select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' },
  }]));
  mkdirSync(join(repository, 'tests'), { recursive: true });
  writeFileSync(join(repository, 'tests', 'fresh.test.ts'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fresh fails', () => { assert.strictEqual(1, 2); });\n");
  mkdirSync(join(repository, 'e2e', 'cases'), { recursive: true });
  writeFileSync(join(repository, 'e2e', 'cases', 'ok.json'), JSON.stringify({
    id: 'ok', title: 'Ok', tags: ['api'], target: 'any', required: false,
    steps: [{ kind: 'command', name: 'pass', run: 'node -e "0"', timeoutSeconds: 30 }],
  }));
  git(repository, 'add', '-A');
  git(repository, 'commit', '-qm', 'independent failing tests/fresh.test.ts');
  const head = git(repository, 'rev-parse', 'HEAD');
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'test', path: repository, branch }, randomUUID());

  // Seed ONLY e2e:fresh as red on main (no e2e/cases/fresh.json maps it to tests/fresh.test.ts).
  await writeGateRecord(gateRecordPath(coordinator), {
    ...bootstrapGate('cryptob1/project', head), verified: head, verifiedAt: new Date().toISOString(),
    results: { [head]: { 'e2e:fresh': true } },
  });

  const run: ChildRun = async (command, args, options = {}) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    const script = args.find(arg => arg.endsWith('.mjs') && !arg.includes('loader'));
    if (script?.includes('/e2e-')) writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, process.cwd()));
    return defaultChildRun(command, args.map(arg => arg.replaceAll(trialHarness, process.cwd())), { ...options, wrapper: undefined });
  };
  const onBuildMachine = (input: MergeTrialInput) => runMergeTrial({ ...input, trialHost: undefined, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] }, e2eOrigins: { ok: 'http://127.0.0.1:1' } });
  const mutate = (path: string, data: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body: data });
  const pump = workerVerificationPump(
    coordinator,
    () => 'test',
    mutate,
    () => base,
    undefined,
    undefined,
    request => runBuilderTrial({ ...request, slots, pollMs: 20, trial: onBuildMachine }),
  );
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  t.after(() => clearInterval(pumping));

  const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, MAINWORKS_URL: url, MAINWORKS_TOKEN: 'worker-test-token' };
  const result = await new Promise<{ code: number; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'check', 'trial'], { cwd: repository, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { out += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code: code ?? 1, out }));
  });
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /FAILED test tests\/fresh\.test\.ts/, result.out);
  assert.match(result.out, /1 !== 2/, result.out);
  assert.doesNotMatch(result.out, /already red on main/, result.out);
  assert.equal(heldSlots(slots).length, 0);
});

// GY-5591: a priority-0 item (the fix for a red main) does not wait behind the release check that keeps
// re-finding the same failure. Through the Builder's own `check trial`, the control plane's queue and the
// loop's pump, the item's priority is the one thing the slot order reads.
test('integration:builder-trial-check-yields-to-gate — GY-5591: while the release check holds its first claim on trial slots, a priority-0 item\'s check trial starts on the next free slot without waiting for it, and a priority-2 item\'s still waits and is told so in one line', { timeout: 180_000 }, async t => {
  const root = await temporaryDirectory('builder-yields-p0', process.cwd());
  const slots = await temporaryDirectory('slots', root), base = await temporaryDirectory('trials', root);
  // A one-slot build machine: while the release check is in flight it is all the release check's, except to a priority-0 item's check.
  writeMachines(slots, [
    { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
    { name: buildA, away: false, cores: 6, busy: 0, celsius: 40 },
  ]);
  const runningGate = await acquireVerificationSlot({
    directory: slots,
    label: testMergeLabel('batch-gate'),
    step: 'batch gate',
    reserved: true,
    pollMs: 20,
  });

  const coordinator = await temporaryDirectory('coordinator', root);
  await gitRepo({ root: coordinator, files: {} });
  /** A claimed item of `priority` whose assigned worktree holds a head with one passing check and case. */
  const item = async (name: string, priority: number) => {
    let work = await lifecycle(engine, operator, { type: 'bug', title: `Trial check ${name}`, priority, criteria: [{ id: 'AC-1', text: 'Passes', proofs: ['e2e:ok'] }] }, { claim: worker });
    assert.equal(work.priority, priority, 'the control plane holds the item at its priority');
    const branch = `mainworks/${work.key.toLowerCase()}-1`, repository = join(root, `worker-${name}`);
    git(coordinator, 'worktree', 'add', '-qb', branch, repository);
    writeFileSync(join(repository, '.gitignore'), '.mainworks/\n');
    writeFileSync(join(repository, 'mainworks.json'), mergeGateConfigFixture([{ check: 'ok', command: 'node -e "0"' }]));
    mkdirSync(join(repository, 'e2e', 'cases'), { recursive: true });
    writeFileSync(join(repository, 'e2e', 'cases', 'ok.json'), JSON.stringify({
      id: 'ok', title: 'Ok', tags: ['api'], target: 'any', required: false,
      steps: [{ kind: 'command', name: 'pass', run: 'node -e "0"', timeoutSeconds: 30 }],
    }));
    git(repository, 'add', '-A');
    git(repository, 'commit', '-qm', 'passing check');
    work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'test', path: repository, branch }, randomUUID());
    return { work, repository };
  };
  const ordinary = await item('priority 2', 2), first = await item('priority 0', 0);

  const run: ChildRun = async (command, args, options = {}) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    const script = args.find(arg => arg.endsWith('.mjs') && !arg.includes('loader'));
    if (script?.includes('/e2e-')) writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, process.cwd()));
    return defaultChildRun(command, args.map(arg => arg.replaceAll(trialHarness, process.cwd())), { ...options, wrapper: undefined });
  };
  const placed: { key?: string; ahead?: boolean }[] = [], waits: string[] = [];
  const onBuildMachine = async (input: MergeTrialInput) => {
    placed.push({ key: input.key, ahead: input.ahead });
    return runMergeTrial({ ...input, trialHost: undefined, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] }, e2eOrigins: { ok: 'http://127.0.0.1:1' } });
  };
  const mutate = (path: string, data: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body: data });
  // The loop's own stop for each check it runs, as a closed item or an ended lease gives it; the test gives it too when it ends.
  const stop = new AbortController();
  const pump = workerVerificationPump(
    coordinator,
    () => 'test',
    mutate,
    () => base,
    undefined,
    undefined,
    request => runBuilderTrial({
      ...request,
      slots,
      pollMs: 20,
      trial: onBuildMachine,
      signal: AbortSignal.any([request.signal!, stop.signal]),
      onWait: line => { waits.push(`${request.work.key}: ${line}`); request.onWait?.(line); },
    }),
  );
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  const children: ReturnType<typeof spawn>[] = [];
  t.after(() => { stop.abort(new Error('the test ended')); clearInterval(pumping); runningGate.release(); for (const child of children) child.kill(); });

  const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, MAINWORKS_URL: url, MAINWORKS_TOKEN: 'worker-test-token' };
  /** The Builder's `mainworks check trial` in `repository`: what it printed, and whether it has returned. */
  const checkTrial = (repository: string) => {
    let out = '', err = '', ended = false;
    const child = spawn(process.execPath, [cli, 'check', 'trial'], { cwd: repository, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    const done = new Promise<{ code: number; out: string; err: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve({ code: code ?? 1, out, err }));
    }).finally(() => { ended = true; });
    return { done, err: () => err, ended: () => ended };
  };

  // A priority-2 item's check waits as today and is told why.
  const second = checkTrial(ordinary.repository);
  await until(() => waits.some(line => line.startsWith(`${ordinary.work.key}: `)), 'the priority-2 item\'s check says why it waits', 15_000, 100);
  assert.deepEqual(waits, [`${ordinary.work.key}: ${gateLine}`]);

  // A priority-0 item's check starts on the build machine while the release check is still in flight, and runs to its end.
  const zero = checkTrial(first.repository);
  await until(() => zero.ended() || waits.some(line => line.startsWith(`${first.work.key}: `)), 'the priority-0 item\'s check ends or says why it waits', 60_000, 100);
  assert.deepEqual(waits.slice(1), [], 'the priority-0 item\'s check never waited for the release check');
  const result = await zero.done;
  assert.equal(result.code, 0, `${result.out}\n${result.err}`);
  assert.match(result.out, /trial check passed on [0-9a-f]{12} on gy-compute@build-a;/);
  assert.doesNotMatch(result.err, /waiting/, 'the priority-0 Builder is told no wait');
  assert.deepEqual(placed, [{ key: first.work.key, ahead: true }], 'the priority-0 check ran on the build machine ahead of the release check; the priority-2 check has not started');
  assert.ok(heldSlots(slots).some(entry => entry.owner?.step === 'batch gate'), 'the release check is still in flight');

  // The priority-2 Builder is told in one line, and its check runs only once the release check is over.
  await until(() => second.err().includes('first claim'), 'the priority-2 Builder is told why it waits', 15_000, 100);
  runningGate.release();
  const secondResult = await second.done;
  assert.equal(secondResult.code, 0, `${secondResult.out}\n${secondResult.err}`);
  assert.deepEqual(placed, [{ key: first.work.key, ahead: true }, { key: ordinary.work.key, ahead: false }], 'the priority-2 check ran after the release check, as today');
  assert.deepEqual(waits, [`${ordinary.work.key}: ${gateLine}`, `${ordinary.work.key}: running on ${buildA}`], 'the priority-2 Builder is told why it waited and where it runs, each once');
  assert.equal(secondResult.err.trim().split('\n').filter(line => line.includes('first claim')).length, 1, 'the priority-2 Builder is told the wait in one line');
  assert.equal(heldSlots(slots).length, 0);
});

// GY-5591: main stays red longest when the fix for it waits behind the release check that keeps
// re-finding the same failure. While the release check holds its first claim on trial slots — in
// flight, with half of each machine its, or queued for the next freed slot — a priority-0 item's
// Builder trial check starts on the next free slot; a priority 1-3 item's check still waits and says
// so. Everything else that holds a Builder check holds a priority-0 one too: the drain, a deploy, a
// waiting merge trial, trialCap and the slot counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runMergeTrial, type MergeTrialInput } from '../src/merge-writer/executor.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { acquireVerificationSlot, heldSlots, queueDirectory, setStrictCap, takeIdleSlot, testMergeLabel, writeMachines } from '../src/master/verification-slots.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const buildA = 'gy-compute@build-a';
/** A one-slot Lead machine and a one-slot build machine. */
const machines = [
  { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
  { name: buildA, away: false, cores: 6, busy: 0, celsius: 40 },
];
const gateLine = 'waiting for the release check: it has first claim on trial slots';
/** The release check in flight: it holds the deploy path's reserved slot beside this machine's limit. */
const gateInFlight = (directory: string) => acquireVerificationSlot({ directory, label: testMergeLabel('batch-gate'), step: 'batch gate', reserved: true, pollMs: 20 });

/** A Builder's `check trial` as the loop's pump runs it — `runBuilderTrial` under the item's priority — with what it said while it waited; `ended` flips once it has returned. */
function check(input: { slots: string; root: string; base: string; head: string; key: string; priority: number }, trial: typeof runMergeTrial) {
  const { slots, root, base, head, key, priority } = input, lines: string[] = [], controller = new AbortController();
  let ended = false;
  const result = runBuilderTrial({ root, base, baseBranch: 'main', head, work: { key, criteria: [], priority }, slots, pollMs: 20, trial, onWait: line => lines.push(line), signal: controller.signal })
    .catch((error: Error) => error).finally(() => { ended = true; });
  return { lines, result, ended: () => ended, stop: () => controller.abort(new Error('stopped')) };
}
/** The build machine as a stand-in: the run placed there is recorded and passes at once. */
const buildMachine = (placed: MergeTrialInput[]) => (async (input: MergeTrialInput) => {
  placed.push(input);
  return { build: 'pass', tests: { passed: [], failed: [] }, e2e: [], logTail: '' };
}) as unknown as typeof runMergeTrial;

test('unit:p0-builder-check-ahead-of-gate — AC-1: while the release check holds its first claim on trial slots, a priority-0 item\'s Builder trial check starts on the next free slot, and a priority 1-3 item\'s check still waits and says so', { timeout: 60_000 }, async t => {
  const stops: (() => void)[] = [];
  t.after(() => { for (const stop of stops) stop(); });
  const root = await temporaryDirectory('p0-ahead-of-gate', process.cwd());
  const repo = await gitRepo({ root: join(root, 'repo'), files: { 'a.txt': 'a' } });

  // In flight: the release check's half of a one-slot build machine is the whole machine, except to a priority-0 item's check.
  const inFlight = await temporaryDirectory('in-flight', root);
  writeMachines(inFlight, machines);
  const gate = await gateInFlight(inFlight);
  const head = { root: repo.root, base: repo.root, head: repo.head };
  for (const priority of [1, 2, 3]) {
    const placed: MergeTrialInput[] = [];
    const waiting = check({ ...head, slots: inFlight, key: `GY-P${priority}`, priority }, buildMachine(placed));
    stops.push(waiting.stop);
    await until(() => waiting.lines.length > 0, `the priority ${priority} check says why it waits`, 5_000, 20);
    assert.deepEqual([waiting.lines, placed], [[gateLine], []], `a priority ${priority} check waits as today and has not started`);
    waiting.stop();
    assert.match(String(await waiting.result), /stopped/);
  }
  const placed: MergeTrialInput[] = [];
  const first = check({ ...head, slots: inFlight, key: 'GY-P0', priority: 0 }, buildMachine(placed));
  stops.push(first.stop);
  await until(() => placed.length > 0 || first.lines.length > 0, 'the priority-0 check starts or says why it waits', 5_000, 20);
  assert.deepEqual(first.lines, [], 'the priority-0 check never waited for the release check');
  const done = await first.result;
  assert.ok(!(done instanceof Error), String(done));
  assert.deepEqual([done.passed, done.host, placed.map(input => input.ahead)], [true, buildA, [true]], 'the priority-0 check ran on the build machine while the release check was in flight');

  // Its part on this machine takes the free slot too, where a priority 1-3 item's part still waits for the release check.
  const giveUp = new AbortController();
  const bound = setTimeout(() => giveUp.abort(new Error('the priority-0 part on this machine did not start')), 5_000);
  const local = await takeIdleSlot(inFlight, 'builder trial check GY-P0', undefined, giveUp.signal, 20, { ahead: true });
  clearTimeout(bound);
  local.release();
  const abort = new AbortController(), localLines: string[] = [];
  const ordinary = takeIdleSlot(inFlight, 'builder trial check GY-P2', undefined, abort.signal, 20, { onWait: line => localLines.push(line) }).catch(() => null);
  await until(() => localLines.length > 0, 'the priority 2 part on this machine says why it waits', 5_000, 20);
  assert.deepEqual(localLines, [gateLine], 'a priority 1-3 item\'s part on this machine still waits for the release check');
  abort.abort(new Error('stopped'));
  assert.equal(await ordinary, null);

  // A deploy still goes first: with this machine's slot held and the release check's reserved slot taken, a queued deploy holds the priority-0 check too.
  const merge = await acquireVerificationSlot({ directory: inFlight, label: testMergeLabel('GY-M'), step: 'merge trial', pollMs: 20 });
  const deploy = acquireVerificationSlot({ directory: inFlight, label: 'deploy 1a2b3c4d5e6f', step: 'deploy', reserved: 'deploy', pollMs: 20 });
  await until(() => readdirSync(queueDirectory(inFlight)).some(name => name.endsWith('-deploy')), 'the deploy queues', 5_000, 20);
  const behindDeploy: MergeTrialInput[] = [];
  const held = check({ ...head, slots: inFlight, key: 'GY-D0', priority: 0 }, buildMachine(behindDeploy));
  stops.push(held.stop);
  await until(() => held.lines.length > 0, 'the priority-0 check behind the deploy says why it waits', 5_000, 20);
  assert.deepEqual(behindDeploy, [], 'a queued deploy still holds a priority-0 check');
  assert.equal(held.lines.length, 1, 'it is told in one line');
  assert.doesNotMatch(held.lines[0]!, /release check/, 'it is not the release check that holds it');
  held.stop();
  await held.result;
  merge.release();
  (await deploy).release();
  gate.release();
  assert.deepEqual(heldSlots(inFlight), []);

  // Queued: under a strict cap of one the release check waits for the next freed slot on this machine, and a priority-0 check still goes to the free build machine ahead of it.
  const queued = await temporaryDirectory('queued', root);
  writeMachines(queued, machines);
  setStrictCap(queued, { value: 1, until: new Date(Date.now() + 3_600_000).toISOString() }, 'test');
  const noSensor = join(root, 'no-hwmon');
  const running = await acquireVerificationSlot({ directory: queued, label: testMergeLabel('GY-M'), step: 'merge trial', pollMs: 20, hwmon: noSensor });
  const gateWaiting = acquireVerificationSlot({ directory: queued, label: testMergeLabel('batch-gate'), step: 'batch gate', reserved: true, pollMs: 20, hwmon: noSensor });
  await until(() => readdirSync(queueDirectory(queued)).some(name => name.startsWith('0-')), 'the release check queues', 5_000, 20);
  const secondPlaced: MergeTrialInput[] = [];
  const second = check({ ...head, slots: queued, key: 'GY-Q2', priority: 2 }, buildMachine(secondPlaced));
  stops.push(second.stop);
  await until(() => second.lines.length > 0, 'the priority 2 check says why it waits', 5_000, 20);
  assert.deepEqual([second.lines, secondPlaced], [[gateLine], []], 'a priority 2 check still waits behind the queued release check');
  second.stop();
  await second.result;
  const aheadPlaced: MergeTrialInput[] = [];
  const ahead = check({ ...head, slots: queued, key: 'GY-Q0', priority: 0 }, buildMachine(aheadPlaced));
  await until(() => aheadPlaced.length > 0 || ahead.lines.length > 0, 'the priority-0 check starts or says why it waits', 5_000, 20);
  assert.deepEqual(ahead.lines, [], 'the priority-0 check never waited for the queued release check');
  const aheadDone = await ahead.result;
  assert.ok(!(aheadDone instanceof Error), String(aheadDone));
  assert.deepEqual([aheadDone.host, aheadPlaced.map(input => input.ahead)], [buildA, [true]], 'the priority-0 check ran on the build machine ahead of the queued release check');

  // The release check still takes the next freed slot.
  running.release();
  (await gateWaiting).release();
  assert.deepEqual(heldSlots(queued), []);
});

test('unit:p0-builder-check-ahead-of-gate — AC-1: a priority-0 item\'s part on this machine takes the free slot ahead of a queued release check too, where a priority 1-3 item\'s part still waits for its ticket', { timeout: 30_000 }, async () => {
  const root = await temporaryDirectory('p0-ahead-queued-here', process.cwd());
  const hot = await temporaryDirectory('hot', root);
  writeMachines(hot, machines);
  setStrictCap(hot, { value: 1, until: new Date(Date.now() + 3_600_000).toISOString() }, 'test');
  // Under the strict cap the release check starts nothing while the CPU reads hot: it waits with its ticket in the queue and this machine's one slot free.
  const sensor = join(root, 'hwmon');
  for (const [name, text] of [['name', 'coretemp'], ['temp1_input', '90000'], ['temp1_label', 'Package id 0']] as const) {
    mkdirSync(join(sensor, 'hwmon0'), { recursive: true });
    writeFileSync(join(sensor, 'hwmon0', name), text);
  }
  const stopGate = new AbortController();
  const queuedGate = acquireVerificationSlot({ directory: hot, label: testMergeLabel('batch-gate'), step: 'batch gate', reserved: true, pollMs: 20, hwmon: sensor, signal: stopGate.signal }).catch(() => null);
  await until(() => readdirSync(queueDirectory(hot)).some(name => name.startsWith('0-')), 'the release check queues', 5_000, 20);
  const abort = new AbortController(), lines: string[] = [];
  const ordinary = takeIdleSlot(hot, 'builder trial check GY-H2', undefined, abort.signal, 20, { onWait: line => lines.push(line) }).catch(() => null);
  await until(() => lines.length > 0, 'the priority 2 part on this machine says why it waits', 5_000, 20);
  assert.deepEqual(lines, [gateLine], 'a priority 1-3 item\'s part on this machine still waits for the queued release check');
  abort.abort(new Error('stopped'));
  assert.equal(await ordinary, null);
  const giveUp = new AbortController();
  const bound = setTimeout(() => giveUp.abort(new Error('the priority-0 part on this machine did not start')), 5_000);
  const local = await takeIdleSlot(hot, 'builder trial check GY-H0', undefined, giveUp.signal, 20, { ahead: true });
  clearTimeout(bound);
  assert.equal(local.slot, 0, 'the priority-0 part took this machine\'s free slot');
  local.release();
  stopGate.abort(new Error('stopped'));
  assert.equal(await queuedGate, null);
  assert.deepEqual(heldSlots(hot), []);
});

test('unit:p0-builder-check-ahead-of-gate — AC-1: with its build machine gone, a priority-0 item\'s check runs on this machine ahead of an in-flight release check, where a priority 1-3 item\'s check still waits for it', { timeout: 120_000 }, async t => {
  const stops: (() => void)[] = [];
  t.after(() => { for (const stop of stops) stop(); });
  const root = await temporaryDirectory('p0-ahead-local', process.cwd());
  const slots = await temporaryDirectory('slots', root), base = await temporaryDirectory('trials', root), marker = join(root, 'ran');
  // A one-slot Lead machine and a two-slot build machine: the release check's half leaves one slot there for a Builder check of any priority.
  writeMachines(slots, [machines[0]!, { ...machines[1]!, cores: 12 }]);
  const repo = await gitRepo({ root: join(root, 'repo'), files: { 'a.txt': 'a' } });
  // The head, one commit past main's base, declares a check that marks that it ran.
  writeFileSync(join(repo.root, 'mainworks.json'), mergeGateConfigFixture([{ check: 'mark', command: `node -e require("fs").writeFileSync(${JSON.stringify(marker)},"")` }]));
  git(repo.root, 'add', '-A');
  git(repo.root, 'commit', '-qm', 'a check that marks it ran');
  const head = git(repo.root, 'rev-parse', 'HEAD');
  // The build machine is gone: its SSH fails, so the run placed there falls back to this machine. The trial itself is the real one.
  const run: ChildRun = async (command, args, options = {}) => {
    if (command === 'ssh') throw Object.assign(new Error('ssh: connect to host build-a: No route to host'), { status: 255, stdout: '', stderr: 'ssh: connect to host build-a: No route to host' });
    return defaultChildRun(command, args, command === 'git' ? options : { ...options, wrapper: undefined });
  };
  const droppedMachine: typeof runMergeTrial = input => runMergeTrial({ ...input, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] } });
  const trial = { slots, root: repo.root, base, head };

  // With the release check in flight, a priority 1-3 item's run takes the build machine's free half, and once it falls back here it waits for the release check, holding no slot anywhere.
  const gate = await gateInFlight(slots);
  const ordinary = check({ ...trial, key: 'GY-L2', priority: 2 }, droppedMachine);
  stops.push(ordinary.stop);
  await until(() => ordinary.lines.length > 0 || ordinary.ended(), 'the priority-2 run says why it waits', 60_000, 50);
  if (!ordinary.lines.length) assert.fail(`the priority-2 run ended without waiting: ${String(await ordinary.result)}`);
  assert.deepEqual(ordinary.lines, [gateLine], 'a priority 1-3 item\'s check still waits for the release check');
  assert.deepEqual(heldSlots(slots).map(entry => entry.owner?.step), ['batch gate'], 'a run waiting for this machine holds no slot of its own');
  assert.ok(!existsSync(marker), 'the priority-2 run has not run its check');
  ordinary.stop();
  assert.match(String(await ordinary.result), /stopped/);

  // The same for a priority-0 item: its run takes the build machine ahead of the release check and, fallen back here, this machine's free slot too.
  const first = check({ ...trial, key: 'GY-L0', priority: 0 }, droppedMachine);
  stops.push(first.stop);
  await until(() => first.lines.length > 0 || first.ended(), 'the priority-0 run ends or says why it waits', 60_000, 50);
  assert.deepEqual(first.lines, [], 'the priority-0 check never waited for the release check');
  const done = await first.result;
  assert.ok(!(done instanceof Error), String(done));
  assert.deepEqual([done.passed, done.host], [true, buildA], 'the priority-0 check ran to its end while the release check stayed in flight');
  assert.ok(existsSync(marker), 'its check ran on this machine');
  gate.release();
  assert.deepEqual(heldSlots(slots), []);
});

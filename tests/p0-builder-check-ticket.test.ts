// GY-5818: the fix that unblocks a red main waits behind ordinary Builder checks for most of an hour when every
// build-machine slot is busy: each check polls for a freed slot and whichever polls first takes it. A waiting
// priority-0 Builder check now holds a waiter ticket, which every other Builder check already yields to; it leaves
// the ticket when it takes a slot or ends, and a process that dies leaves its ticket unlocked, so it is reaped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { MergeTrialInput, runMergeTrial } from '../src/merge-writer/executor.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { heldSlots, queueDirectory, writeMachines } from '../src/master/verification-slots.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const buildA = 'gy-compute@build-a';
/** A one-slot Lead machine and a one-slot build machine. */
const machines = [
  { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
  { name: buildA, away: false, cores: 6, busy: 0, celsius: 40 },
];
const p0Tickets = (slots: string) => readdirSync(queueDirectory(slots)).filter(name => name.endsWith('-p0-builder'));

/** A Builder's `check trial` as the loop's pump runs it; its run on the build machine holds the slot until `finish` is called. */
function check(slots: string, head: { root: string; head: string }, key: string, priority: number, pollMs: number, order: string[]) {
  const lines: string[] = [], controller = new AbortController();
  let finish = () => {};
  const finished = new Promise<void>(done => { finish = done; });
  const trial = (async (_input: MergeTrialInput) => {
    order.push(key);
    await finished;
    return { build: 'pass', tests: { passed: [], failed: [] }, e2e: [], logTail: '' };
  }) as unknown as typeof runMergeTrial;
  const result = runBuilderTrial({ root: head.root, base: head.root, baseBranch: 'main', head: head.head, work: { key, criteria: [], priority }, slots, pollMs, trial, onWait: line => lines.push(line), signal: controller.signal })
    .catch((error: Error) => error);
  return { lines, result, finish, started: () => order.includes(key), stop: () => controller.abort(new Error('stopped')) };
}

test('unit:p0-builder-check-ticket-first — AC-1: while a priority-0 Builder check waits for a build-machine slot, no priority 1-3 check takes the freed slot before it; with none waiting, checks take slots as today', { timeout: 60_000 }, async t => {
  const stops: (() => void)[] = [];
  t.after(() => { for (const stop of stops) stop(); });
  const root = await temporaryDirectory('p0-ticket-first', process.cwd());
  const repo = await gitRepo({ root: join(root, 'repo'), files: { 'a.txt': 'a' } });
  const slots = await temporaryDirectory('slots', root);
  writeMachines(slots, machines);
  const order: string[] = [];

  // An ordinary check holds the one build-machine slot.
  const running = check(slots, repo, 'GY-R2', 2, 20, order);
  stops.push(running.stop);
  await until(running.started, 'the running check starts');

  // A priority-0 check that polls slowly and priority 1-3 checks that poll fast all wait for it.
  const urgent = check(slots, repo, 'GY-P0', 0, 400, order);
  stops.push(urgent.stop);
  await until(() => urgent.lines.length > 0, 'the priority-0 check says why it waits');
  assert.equal(p0Tickets(slots).length, 1, 'the waiting priority-0 check holds one ticket');
  const ordinary = [1, 2, 3].map(priority => check(slots, repo, `GY-P${priority}`, priority, 20, order));
  for (const waiting of ordinary) stops.push(waiting.stop);
  await until(() => ordinary.every(waiting => waiting.lines.length > 0), 'the priority 1-3 checks say why they wait');
  assert.deepEqual(ordinary.map(waiting => waiting.lines), ordinary.map(() => ['waiting for a free build machine: a priority-0 fix goes first']), 'each priority 1-3 check is told in one line why it waits');

  // The slot frees: the priority-0 check takes it, though the others poll twenty times as often.
  running.finish();
  assert.equal((await running.result as { passed: boolean }).passed, true);
  await until(urgent.started, 'the priority-0 check takes the freed slot', 10_000);
  assert.deepEqual(order, ['GY-R2', 'GY-P0'], 'no priority 1-3 check took the freed slot before the priority-0 check');
  assert.deepEqual(p0Tickets(slots), [], 'the priority-0 check left its ticket when it took the slot');

  // With no priority-0 check waiting, the others take slots as today, one at a time as each frees.
  urgent.finish();
  assert.equal((await urgent.result as { passed: boolean }).passed, true);
  for (let done = 0; done < 3; done++) {
    await until(() => order.length === 3 + done, 'an ordinary check takes the freed slot', 10_000);
    const next = ordinary.find(waiting => order.at(-1) === `GY-P${ordinary.indexOf(waiting) + 1}`)!;
    next.finish();
    assert.equal((await next.result as { passed: boolean }).passed, true);
  }
  assert.deepEqual(order.slice(2).sort(), ['GY-P1', 'GY-P2', 'GY-P3']);
  assert.deepEqual(heldSlots(slots), []);
});

test('unit:p0-builder-check-ticket-cleared — AC-2: a waiting priority-0 Builder check that is aborted, or whose process dies, leaves no ticket that keeps other Builder checks waiting', { timeout: 60_000 }, async t => {
  const stops: (() => void)[] = [];
  t.after(() => { for (const stop of stops) stop(); });
  const root = await temporaryDirectory('p0-ticket-cleared', process.cwd());
  const repo = await gitRepo({ root: join(root, 'repo'), files: { 'a.txt': 'a' } });
  const slots = await temporaryDirectory('slots', root);
  writeMachines(slots, machines);
  const order: string[] = [];
  const running = check(slots, repo, 'GY-R2', 2, 20, order);
  stops.push(running.stop);
  await until(running.started, 'the running check starts');

  // Aborted (the item closed or its lease ended): the check stops and its ticket goes with it.
  const urgent = check(slots, repo, 'GY-A0', 0, 20, order);
  stops.push(urgent.stop);
  await until(() => p0Tickets(slots).length === 1, 'the priority-0 check queues its ticket');
  urgent.stop();
  assert.match(String(await urgent.result), /stopped/);
  assert.deepEqual(p0Tickets(slots), [], 'the aborted check left no ticket');

  // Its process dies while it waits: the ticket's lock goes with it, and the next Builder check reaps it.
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { runBuilderTrial } from ${JSON.stringify(new URL('../src/merge-writer/worker-check.ts', import.meta.url).pathname)};
    await runBuilderTrial({ root: ${JSON.stringify(repo.root)}, base: ${JSON.stringify(repo.root)}, baseBranch: 'main', head: ${JSON.stringify(repo.head)}, work: { key: 'GY-K0', criteria: [], priority: 0 }, slots: ${JSON.stringify(slots)}, pollMs: 20 });
  `], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await until(() => p0Tickets(slots).length === 1, 'the priority-0 check in its own process queues its ticket', 30_000);
  child.kill('SIGKILL');
  await new Promise(done => child.once('exit', done));
  assert.equal(p0Tickets(slots).length, 1, 'the dead process left its ticket file behind');

  // A priority 2 check waiting now takes the freed slot: nothing holds it back.
  const ordinary = check(slots, repo, 'GY-O2', 2, 20, order);
  stops.push(ordinary.stop);
  await until(() => ordinary.lines.length > 0, 'the priority 2 check says why it waits');
  running.finish();
  await running.result;
  await until(ordinary.started, 'the priority 2 check takes the freed slot', 10_000);
  assert.deepEqual(p0Tickets(slots), [], 'the dead check\'s ticket was reaped');
  ordinary.finish();
  assert.equal((await ordinary.result as { passed: boolean }).passed, true);
  assert.deepEqual(heldSlots(slots), []);
});

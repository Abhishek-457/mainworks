// GY-4834: on 12-04 the deploy of 09c200d1 (trial-hang fixes) waited behind merge trials and the batch
// gate on an older main. A deploy of a verified commit takes the next heavy-job slot that frees, the
// ordinary slot or the deploy path's reserved one, ahead of every waiting merge trial and batch gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deployOnce } from '../src/deploy-watch.js';
import { acquireVerificationSlot, gateSlot, heldSlots, projectVariable, slotsDirectoryVariable, type HeldSlot } from '../src/master/verification-slots.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';
import { until } from './helpers/until.js';

const repository = 'owner/project', previous = 'a'.repeat(40);
process.env.MAINWORKS_LOCK_ROOT ??= await temporaryDirectory('deploy-slot-priority-locks');

/** A deploy of a verified commit; its restart records the slot it runs in. A failed one's rejection is taken here, and `await` rethrows it. */
const startDeploy = (slots: string, commit: string, order: string[]) => {
  const deploy = deployOnce(join(slots, `${commit[0]}-deploy.json`), deployPorts(commit, previous, {
    restart: async () => { order.push(`deploy in slot ${heldSlots(slots).find(entry => entry.owner?.label === `deploy ${commit.slice(0, 12)}`)?.slot}`); },
  }), () => {});
  deploy.catch(() => {});
  return deploy;
};

test('e2e:deploy-takes-next-heavy-job-slot-ahead-of-merge-trials — with every heavy-job slot held by merge trials and a deploy waiting, the deploy takes the next slot that frees, ordinary or reserved, before any waiting merge trial or batch gate', { timeout: 60_000 }, async t => {
  const slots = await temporaryDirectory('deploy-slot-priority');
  await writeFile(join(slots, 'limit'), '2\n');
  patchEnv({ [slotsDirectoryVariable]: slots, [projectVariable]: repository, MAINWORKS_VERIFICATION_POLL_MS: '200' }, t);
  const queued = () => readdirSync(join(slots, 'queue')).length;
  const take = (label: string, reserved = false) => acquireVerificationSlot({ directory: slots, label, project: repository, reserved, pollMs: 10 });

  // Every slot held by merge trials: the reserved one by a batch gate, both ordinary ones by item trials.
  const order: string[] = [];
  const runDeploy = (commit: string) => startDeploy(slots, commit, order);
  const waitFor = (label: string, slot: Promise<HeldSlot>) => slot.then(held => { order.push(`${label} in slot ${held.slot}`); return held; });

  // Part 1: an ordinary slot frees while a batch gate and a merge trial have waited longer than the deploy.
  const gate = await take('test merge batch-gate', true);
  let trial1 = await take('test merge GY-1');
  const trial2 = await take('test merge GY-2');
  const waitingGate = waitFor('batch gate', take('test merge batch-gate', true));
  const waitingTrial = waitFor('merge trial', take('test merge GY-3'));
  await until(() => queued() === 2, 'the batch gate and the merge trial queue');
  const deploy = runDeploy('b'.repeat(40));
  await until(() => queued() === 3, 'the deploy queues behind them');
  trial1.release();
  await until(() => order.length, 'someone takes the freed slot');
  assert.equal(order[0], 'deploy in slot 0', `the freed ordinary slot went to the deploy first: ${order.join(', ')}`);
  assert.equal(await deploy, 'deployed');

  // The deploy freed its slot; the waiting batch gate and merge trial take what frees after it.
  trial1 = await waitingGate;
  trial2.release();
  const third = await waitingTrial;

  // Part 2: the reserved slot frees while a batch gate polling far faster than the deploy waits for it.
  order.length = 0;
  const fastGate = waitFor('batch gate', take('test merge batch-gate', true));
  await until(() => queued() === 1, 'the next batch gate queues');
  const second = runDeploy('c'.repeat(40));
  await until(() => queued() === 2, 'the deploy queues behind it');
  gate.release();
  await until(() => order.length, 'someone takes the freed reserved slot');
  assert.equal(order[0], `deploy in slot ${gateSlot}`, `the freed reserved slot went to the deploy first: ${order.join(', ')}`);
  assert.equal(await second, 'deployed');
  (await fastGate).release();
  trial1.release(); third.release();
});

// GY-5224: the batch gate read queue/ (no deploy waiting) and took the reserved slot; a deploy whose ticket
// landed before that take ended then waited behind the gate's whole run. The deploy queues as the gate's take
// shows in the directory, during the take. The gate's take now reads queue/ again once it holds the slot and
// steps back for the deploy; on a tip whose take keeps the slot, the deploy's ticket waits behind the gate.
test('e2e:deploy-takes-next-heavy-job-slot-ahead-of-merge-trials — a batch gate that took the reserved slot while a deploy queued during its take steps back, and the deploy takes that slot ahead of the gate and a waiting merge trial', { timeout: 60_000 }, async t => {
  const slots = await temporaryDirectory('deploy-slot-priority-mid-take');
  await writeFile(join(slots, 'limit'), '2\n');
  patchEnv({ [slotsDirectoryVariable]: slots, [projectVariable]: repository, MAINWORKS_VERIFICATION_POLL_MS: '200' }, t);
  const queued = () => readdirSync(join(slots, 'queue')).length;
  const deployTicket = () => readdirSync(join(slots, 'queue')).some(name => name.endsWith('-deploy'));
  const order: string[] = [], stop = new AbortController();
  // A waiter records the slot it takes in `order`, and gives up when `stop` aborts.
  const waiter = (label: string, reserved = false, onBeforeQueueRead?: () => Promise<void>) => {
    const taken = acquireVerificationSlot({ directory: slots, label, project: repository, reserved, pollMs: 10, signal: stop.signal, onBeforeQueueRead })
      .then(held => { order.push(`${label} in slot ${held.slot}`); return held; });
    taken.catch(() => {});
    return taken;
  };
  // Every slot held: the reserved one by an earlier gate (named apart from the waiting one, so the seam can tell which holds it), both ordinary ones by merge trials.
  const holder = await acquireVerificationSlot({ directory: slots, label: 'earlier batch gate', project: repository, reserved: true, pollMs: 10 });
  const trial1 = await acquireVerificationSlot({ directory: slots, label: 'test merge GY-1', project: repository, pollMs: 10 });
  const trial2 = await acquireVerificationSlot({ directory: slots, label: 'test merge GY-2', project: repository, pollMs: 10 });
  let deploying: Promise<string> | undefined, markMidTake!: () => void, firstRead = true;
  const deploy = () => deploying ??= startDeploy(slots, 'd'.repeat(40), order);
  const midTake = new Promise<void>(resolve => { markMidTake = resolve; });
  // The seam runs before the take's second read of queue/: the gate holds the reserved slot by then, and the deploy's ticket is in queue/ before that read.
  const gate = waiter('test merge batch-gate', true, async () => {
    if (!firstRead) return; // a later read, once the deploy has run
    firstRead = false;
    assert.equal(heldSlots(slots).find(entry => entry.slot === gateSlot)?.owner?.label, 'test merge batch-gate',
      'the take reads queue/ a second time only once it holds the reserved slot');
    deploy();
    await until(deployTicket, 'the deploy queues while the gate holds the reserved slot');
    markMidTake();
  });
  const trial3 = waiter('test merge GY-3');
  // The gate's take of the reserved slot shows in the directory as its staging entry or as the slot itself.
  const taking = () => readdirSync(slots).some(name => name === `slot-${gateSlot}` || name.startsWith(`.taking-${gateSlot}-`));
  // A wait that ends at the gate's own error when its acquire throws; a gate that settles ends it too, and the check after reads which way.
  const untilGate = (condition: () => unknown, what: string, pollMs?: number) => Promise.race([until(condition, what, 10_000, pollMs).then(() => {}), gate.then(() => {})]);
  try {
    await untilGate(() => queued() === 2, 'the batch gate and the merge trial queue');
    holder.release();
    await untilGate(taking, 'the gate takes the reserved slot', 1);
    deploy(); // during the take: after its read of queue/ and before it is settled
    const kept = 'the gate kept the reserved slot'; // a gate that throws fails the test with its own error
    const first = await Promise.race([midTake.then(() => 'the deploy queued during the take'), gate.then(() => kept)]);
    if (first === kept) await until(deployTicket, 'the deploy queues behind the gate holding the reserved slot');
    assert.equal(first, 'the deploy queued during the take',
      `the gate kept the reserved slot with the deploy's ticket waiting in queue/: the take of slot ${gateSlot} reads queue/ only before it, so a deploy queueing while the gate takes it waits behind the gate's whole run (${order.join(', ')})`);
    await until(() => order.length > 0, 'the deploy takes the reserved slot');
    assert.equal(order[0], `deploy in slot ${gateSlot}`, `the deploy takes the reserved slot first: ${order.join(', ')}`);
    assert.equal(await deploying, 'deployed');
    // The deploy freed it: the batch gate takes the reserved slot next, ahead of the merge trial, which takes the ordinary slot freed after it.
    assert.equal((await gate).slot, gateSlot, `the batch gate takes the reserved slot after the deploy: ${order.join(', ')}`);
    trial1.release();
    assert.equal((await trial3).slot, trial1.slot, `the merge trial takes the next freed ordinary slot: ${order.join(', ')}`);
  } finally {
    stop.abort();
    for (const held of [holder, trial1, trial2]) held.release();
    for (const pending of [gate, trial3]) (await pending.catch(() => null))?.release();
    await deploying?.catch(() => null);
  }
});

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { liveRun } from '../src/runner/registry.js';
import { runLogTail } from '../src/headless-session.js';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';

// GY-4702: on 12-02 a codex Builder logged "thread/resume failed: no rollout found for thread id …"
// and then did nothing, yet its session stayed running for 16 minutes until the Lead stepped in.
// A runtime whose run log reports a fatal runtime error now ends its session on the supervisor's
// next look, naming the error, and the item is dispatched again. The real control plane, dispatch
// and `watch` supervisor run; only the model executable is a stub.

const proof = 'integration:dead-runtime-session-ends';
const fatal = 'Error: thread/resume: thread/resume failed: no rollout found for thread id 0199-gone (code -32600)';
// A 15 s lease makes the supervisor look every 5 s (a third of the lease).
const leaseSeconds = 15, tickMs = leaseSeconds * 1000 / 3;
let f: HeadlessWorkers;
before(async () => { f = await headlessWorkers('dead-runtime', leaseSeconds, 'eng-dead-runtime', false); });
after(async () => { await f.stop(); });

test(`${proof} — a runtime that logs a fatal resume error and stops is ended within one cycle with that error, and the item is dispatched again`, { timeout: 120_000 }, async () => {
  // The first start prints the fatal error and then hangs without exiting, as the codex Builder did;
  // a later start does the work and submits.
  await f.configure([{ name: 'codex-dead', kind: 'claude', afterWait: `if (fs.readFileSync(home + '/starts', 'utf8').length === 1) { console.error(${JSON.stringify(fatal)}); setInterval(() => {}, 1000); return; }` }]);
  const home = f.homes.get('codex-dead')!;
  const work = await f.readyItem('GY-4702');
  const first = await f.dispatch(work, startupOn(() => join(home, 'started.json')));
  assert.equal(first.epoch, 1);
  const printedAt = Date.now();

  // The session ends and its lease is released on the supervisor's next look.
  let item = await f.stored(work.id);
  while (item.lease?.epoch === 1 && Date.now() - printedAt < 4 * tickMs) { await new Promise(resolve => setTimeout(resolve, 50)); item = await f.stored(work.id); }
  const endedAfter = Date.now() - printedAt;
  assert.equal(item.lease, null, `the dead session still holds the lease ${Math.round(endedAfter / 1000)}s after its fatal error`);
  assert.ok(endedAfter <= tickMs + 3000, `ended within one cycle (${endedAfter} ms, cycle ${tickMs} ms)`);
  for (let tries = 0; liveRun(f.agentName) && tries < 400; tries++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(!liveRun(f.agentName), 'the run is no longer listed as a live session');
  const tail = runLogTail(f.root, first.run) ?? '';
  assert.match(tail, /no rollout found for thread id 0199-gone/, 'the run log keeps the error');
  assert.match(tail, /mainworks: the runtime reported a fatal error: .*no rollout found/, 'the run says why it ended');
  assert.match(JSON.stringify(item), /reported a fatal error: .*no rollout found/, 'the item records the error as the attempt\'s outcome');

  // The item is dispatchable again: the next dispatch launches a fresh Builder that submits.
  // The ended run frees its account reservation as it settles, a moment after the lease is released.
  const redispatchBy = Date.now() + tickMs;
  let second: Awaited<ReturnType<HeadlessWorkers['dispatch']>> | undefined;
  while (!second) {
    try { second = await f.dispatch(await f.stored(work.id), startupOn(() => null)); }
    catch (error) { if (!/already reserved/.test(String(error)) || Date.now() > redispatchBy) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  assert.equal(second.epoch, 2);
  const submitted = await f.submitted(work.id, 2, f.agentName);
  assert.equal(submitted.submission?.epoch, 2);
  assert.equal((await readFile(join(home, 'starts'), 'utf8')).length, 2, 'two starts: the dead one and its replacement');
  assert.ok(existsSync(join(home, 'started.json')));
});

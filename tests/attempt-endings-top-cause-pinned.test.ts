import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { readFlow } from '../src/server/flow.js';
import { plannerPrompt } from '../src/daemon/planner.js';
import { stallAlarm } from '../src/daemon/stall-alarm.js';
import { coordinationSnapshot } from '../src/server/work-view.js';

// GY-5019: of 153 attempts that ended in the 6 hours to 00:20Z on 2026-12-06, 87 were released with
// no rework, and the largest group, 32, was the watch supervisor ending the attempt because the agent
// process exited (code 0) while its lease was live. The supervisor records that cause on the attempt,
// but the work index the flow reads dropped it, so those endings showed in no report.
let store: Store, engine: Engine;
useTestStore('attempt-endings-top-cause-pinned', {}, ctx => { ({ store, engine } = ctx); });

const operator = { id: 'operator', role: 'admin', sessionKind: 'human' } as const;
const worker = { id: 'worker-a', role: 'worker', sessionKind: 'ai' } as const;
const exited = (epoch: number) => `Watch supervisor ended attempt ${epoch}: the agent process exited (code 0) while its lease was live`;

async function readyItem(title: string, priority = 2) {
  const work = await engine.execute(operator, 'create', null, { title, type: 'chore', priority, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:attempt-endings-top-cause-pinned', 'e2e:create-work-item'] }] }, randomUUID());
  return engine.execute(operator, 'ready', work.id, {}, randomUUID());
}
/** One attempt as the watch supervisor ends it: a real claim, then the supervisor's release naming its cause. */
async function supervisorEnds(id: string, cause: (epoch: number) => string) {
  const claimed = await engine.execute(worker, 'claim', id, {}, randomUUID());
  const epoch = claimed.lease!.epoch;
  return engine.execute(worker, 'release', id, { epoch, cause: cause(epoch) }, randomUUID());
}

test('unit:attempt-endings-top-cause-pinned — an attempt the supervisor ends because the agent exited shows, by its recorded reason, in the flow, the planner prompt and the stall alarm', { timeout: 120_000 }, async () => {
  const looping = await readyItem('Looping P0', 0);
  const other = await readyItem('Other');
  const stopped = await readyItem('Stopped');
  const blocked = await readyItem('Blocked');
  for (let i = 0; i < 3; i++) await supervisorEnds(looping.id, exited);
  await supervisorEnds(other.id, exited);
  await supervisorEnds(stopped.id, epoch => `Watch supervisor ended attempt ${epoch}: the supervisor received SIGTERM`);
  // A worker's blocked report ends its attempt too, and now records why.
  const claimed = await engine.execute(worker, 'claim', blocked.id, {}, randomUUID());
  await engine.execute(worker, 'blocked', blocked.id, { epoch: claimed.lease!.epoch, reason: 'The fixture needs a credential.' }, randomUUID());

  const works = await Promise.all([looping, other, stopped, blocked].map(async work => (await store.workItem(work.id))!));
  const report = await readFlow(store.pool, works, Date.now() + 1_000);
  const window = report['6h'];
  assert.equal(window.attempts, 6);
  assert.deepEqual(window.endings, [
    { reason: 'the agent process exited (code 0) while its lease was live', count: 4, keys: [looping.key, other.key] },
    { reason: 'the supervisor received SIGTERM', count: 1, keys: [stopped.key] },
    { reason: 'the worker reported a blocker', count: 1, keys: [blocked.key] },
  ]);

  // The Lead's planner reads them beside the rework causes.
  const prompt = plannerPrompt({ brief: 'Cut rework at the source.', flow6h: window, flow24h: report['24h'], openTitles: [], now: Date.now() });
  assert.match(prompt, /Attempts ended without a merge or rework \(6h\): the agent process exited \(code 0\) while its lease was live \(4: GY-\d+, GY-\d+\); the supervisor received SIGTERM \(1: GY-\d+\); the worker reported a blocker \(1: GY-\d+\)\./);

  // The stall alarm names why a looping P0 item's last attempt ended, from the view the loop reads.
  const view = coordinationSnapshot({ work: await store.list(), now: new Date().toISOString() }).work;
  const alarm = stallAlarm({ now: Date.now(), work: view, open: view, ready: [], freeSlots: 0, state: { actions: {} } as never });
  assert.match(alarm ?? '', new RegExp(`${looping.key} reached attempt 3 without merging.*${looping.key} \\(last attempt ended: the agent process exited \\(code 0\\) while its lease was live\\)`));
});

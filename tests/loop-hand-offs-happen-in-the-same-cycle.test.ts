import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MasterConfig, WorkerProfile } from '../src/master/profiles.js';
import { Launcher, runCycle } from '../src/daemon/cycle.js';
import { tickWaitMs } from '../src/daemon/cycle-dispatch.js';
import type { Work } from '../src/model.js';
import { loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';
import { until } from './helpers/until.js';
import { workFixture } from './helpers/work-fixture.js';
import { base, iso, mergeWriterReadsFixture, sha } from './helpers/merge-writer-cycle.js';

// GY-3965: a change moves to its next station in the same loop cycle. Each case records the
// loop's effects in order, with a marker where each cycle begins.
const proof = 'unit:loop-hand-offs-happen-in-the-same-cycle';
const clock = Date.parse('2030-09-01T00:00:00Z');

async function masterConfig(workers: number): Promise<MasterConfig> {
  const { directory, config } = await loopConfigWithToken('loop-hand-offs');
  const credential = join(directory, 'worker.token'); await writeFile(credential, 'worker-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const profile = (name: string): WorkerProfile => ({ name, principal: `${name}-principal`, agentName: `agent-${name}`, mode: 'launch', kind: 'codex', credentialFile: credential, agentArgs: [], approvals: 'auto', environment: {} });
  return { ...config, workers: Array.from({ length: workers }, (_, index) => profile(`worker-${index + 1}`)) };
}

/** A ready item waiting for a builder. */
const ready = (key: string, priority: number): Work => workFixture({ key, title: `Item ${key}`, priority, createdAt: iso(clock - 3_600_000), updatedAt: iso(clock), stageEnteredAt: iso(clock - 3_600_000) });

test(`${proof} — the merge step starts without waiting for a dispatch tick already running, and no second tick starts while it runs`, async t => {
  const config = await masterConfig(1), state = loopState(config), order: string[] = [];
  let ticks = 0, finishTick!: () => void;
  const effects = loopEffects({
    snapshot: async () => { order.push('snapshot'); return { work: [], now: iso(clock) }; },
    dispatchTick: () => { ticks++; order.push('tick'); return new Promise<void>(resolve => { finishTick = resolve; }); },
    // The step's GitHub rate-limit read marks it; the read is asked again each cycle.
    mergeWriter: mergeWriterReadsFixture({ githubRateLimit: async () => { order.push('merge step'); state.github.limitAskedAt = null; return null; } }),
  });
  // Cycle 1 starts the tick, which outlasts the cycle's wait for it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = runCycle(config, state, effects, () => clock, undefined, () => {});
  for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(tickWaitMs);
  await first;
  t.mock.timers.reset();
  assert.deepEqual(order, ['snapshot', 'tick', 'merge step']);

  // Cycle 2 finds it still running: it starts no second tick and goes straight to the merge step.
  order.length = 0;
  const started = Date.now();
  await runCycle(config, state, effects, () => clock, undefined, () => {});
  assert.deepEqual(order, ['snapshot', 'merge step'], 'the merge step does not wait on the running tick');
  assert.ok(Date.now() - started < tickWaitMs / 2, 'the cycle ends without the tick wait');
  assert.equal(ticks, 1, 'no second tick starts while one runs');

  // Once it ends, the next cycle starts the next tick.
  finishTick();
  await new Promise(resolve => setImmediate(resolve));
  order.length = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const third = runCycle(config, state, effects, () => clock, undefined, () => {});
  for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(tickWaitMs);
  await third;
  assert.deepEqual(order, ['snapshot', 'tick', 'merge step']);
  assert.equal(ticks, 2);
});

test(`${proof} — a rework decided this cycle is applied before launches are chosen, so the reworked item takes the free builder in the same cycle`, async () => {
  const config = await masterConfig(1), state = loopState(config), order: string[] = [];
  const candidate = { sha: sha('reworked'), baseSha: base, pr: 7, branch: 'mainworks/gy-7-1', author: 'worker-1-principal' };
  const review = { reviewer: 'reviewer', state: 'CHANGES_REQUESTED', sha: candidate.sha, body: 'BLOCKING: the assertion was weakened', submittedAt: iso(clock - 60_000) };
  const item = workFixture({ key: 'GY-7', title: 'Reworked', priority: 1, createdAt: iso(clock - 3_600_000), updatedAt: iso(clock), stageEnteredAt: iso(clock - 3_600_000), epoch: 1,
    submission: { epoch: 1, pr: 7 }, candidate, observation: { source: 'control-plane', candidate, files: ['src/app.ts'], checks: [], reviews: [review], merged: false, mergeSha: null, mergeable: true, protected: false, baseTip: base, baseTipContained: true, at: iso(clock) } } as never);
  let brief: string | undefined;
  const effects = loopEffects({
    credentials: async list => Object.fromEntries(list.map(entry => [entry.name, { available: true, reason: null }])),
    snapshot: async () => ({ work: [structuredClone(item)], now: iso(clock) }),
    rework: async work => { order.push(`rework:${work.key}`); },
    dispatch: async work => { order.push(`worker:${work.key}`); brief = work.lastRework?.reason; },
  });
  const launcher = new Launcher();
  await runCycle(config, state, effects, () => clock, launcher, () => {});
  await launcher.idle();
  assert.deepEqual(order, ['rework:GY-7', 'worker:GY-7'], 'the reworked item is launched in the cycle that reworked it');
  assert.match(brief ?? '', /requested changes .*the assertion was weakened/, 'the launch carries the rework reason');
});

test(`${proof} — a worker launch does not wait for the merge step, and launches keep priority order`, async () => {
  const config = await masterConfig(2), state = loopState(config), order: string[] = [];
  const items = [ready('GY-11', 1), ready('GY-10', 0)];
  let dispatched = 0;
  const effects = loopEffects({
    credentials: async list => Object.fromEntries(list.map(entry => [entry.name, { available: true, reason: null }])),
    snapshot: async () => ({ work: items, now: iso(clock) }),
    dispatch: async work => {
      order.push(`worker:${work.key}`);
      await new Promise(resolve => setTimeout(resolve, 20));
      dispatched++;
    },
    // The merge step holds until both workers are launched (or a second has passed).
    mergeWriter: mergeWriterReadsFixture({ githubRateLimit: async () => { order.push('merge step'); await until(() => dispatched === 2, 'both workers are dispatched', 1_000, 5); order.push('merge step ends'); return null; } }),
  });
  const launcher = new Launcher();
  await runCycle(config, state, effects, () => clock, launcher, () => {});
  await launcher.idle();
  assert.deepEqual(order.filter(entry => entry !== 'merge step'), ['worker:GY-10', 'worker:GY-11', 'merge step ends'], 'both workers launch before the merge step ends, the priority-0 item first');
});

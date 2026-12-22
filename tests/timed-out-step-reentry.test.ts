import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCycle, standingStepFailures, stepTimeoutMs } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { loopEffects } from './helpers/loop-fixture.js';
import type { WorkerProfile } from '../src/master/profiles.js';
import { workFixture } from './helpers/work-fixture.js';
import { cycleConfig, iso, mergePortsFixture, sha, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

const start = Date.parse('2030-04-01T00:00:00Z');
const tip = sha('main-tip');
const worker = { name: 'w1', principal: 'w1-principal', agentName: 'agent-w1', mode: 'launch', kind: 'claude', credentialFile: '/outside/w1.token', agentArgs: [], environment: {} } as unknown as WorkerProfile;
const config = cycleConfig({ workers: [worker], run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });
const gates = (passed: string[]) => ['ready', 'build', 'review', 'test', 'merge'].map(name => ({ name, passed: passed.includes(name), reasons: passed.includes(name) ? [] : [`${name} refused`] }));
const makeItem = (fields: Record<string, unknown>) => workFixture({
  priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }],
  createdAt: iso(start), updatedAt: iso(start), stageEnteredAt: iso(start - 60_000), sessions: [], gates: gates(['ready']), ...fields,
});
const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };

test('unit:timed-out-step-is-not-reentered — a merge step whose body takes three cycles is entered once, close and dispatch run in between, and status shows one line while it lasts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = start;
  let mergeEntries = 0, dispatches = 0, closes = 0;
  let releaseMerge!: () => void;
  const mergeBody = new Promise<null>(resolve => { releaseMerge = () => resolve(null); });
  let snapshotCount = 0;
  const doneItem = (n: number) => makeItem({
    id: `w3-${n}`, key: `GY-3${n}`, title: 'Delivered', stage: 'done', epoch: n,
    sessions: [{ id: `w1-principal:${n}`, kind: 'implementation', principal: 'w1-principal', epoch: n, runtime: 'claude', host: 'machine-a', workspace: null, tab: null, pane: `p${n}`, agentName: 'agent-w1', role: null, head: null, attach: null, transcript: null, subject: `GY-3${n}: Delivered`, startedAt: iso(start), updatedAt: iso(start), endedAt: null, state: 'running', outcome: null }],
  });
  const reads = mergeWriterReadsFixture({ ...mergePortsFixture({ now: () => clock, fetch: async () => tip }),
    githubRateLimit: () => { mergeEntries += 1; return mergeEntries === 1 ? mergeBody : Promise.resolve(null); },
  });
  const effects = loopEffects({
    snapshot: async () => ({ work: [doneItem(++snapshotCount)], now: iso(clock) }),
    credentials: async () => ({ w1: { available: true, reason: null } }),
    closeSession: () => { closes += 1; },
    dispatchTick: async () => { dispatches += 1; },
    mergeWriter: reads,
  });
  const state = emptyDaemonState(config);
  const lines: string[] = [];

  // Cycle 1: merge writer starts and outlives its step timeout.
  const c1 = runCycle(config, state, effects, () => clock, undefined, line => lines.push(line));
  await settle();
  assert.equal(mergeEntries, 1, 'merge step entered on cycle 1');
  t.mock.timers.tick(stepTimeoutMs(config));
  await c1;
  assert.equal(closes, 1, 'close ran on cycle 1');
  assert.equal(dispatches, 1, 'dispatch ran on cycle 1');
  const status1 = standingStepFailures(state);
  assert.equal(status1.length, 1, `status shows one line while merge writer is still running: ${JSON.stringify(status1)}`);
  assert.ok(status1[0]!.includes('merge writer') && status1[0]!.includes(iso(start)), status1[0]);

  // Cycle 2: merge writer is still running — skipped, while close and dispatch still run.
  clock += 30_000;
  const c2 = await runCycle(config, state, effects, () => clock, undefined, line => lines.push(line));
  assert.equal(mergeEntries, 1, 'merge step is NOT re-entered on cycle 2 while cycle 1 body is still running');
  assert.equal(closes, 2, 'close still runs on cycle 2');
  assert.equal(dispatches, 2, 'dispatch still runs on cycle 2');
  assert.deepEqual(c2.metrics.steps, ['snapshot', 'close', 'dispatch', 'persist']);
  assert.equal(standingStepFailures(state).length, 1, 'status still shows one line on cycle 2');

  // Cycle 3: still running — skipped again, while close and dispatch still run.
  clock += 30_000;
  const c3 = await runCycle(config, state, effects, () => clock, undefined, line => lines.push(line));
  assert.equal(mergeEntries, 1, 'merge step is NOT re-entered on cycle 3 while cycle 1 body is still running');
  assert.equal(closes, 3, 'close still runs on cycle 3');
  assert.equal(dispatches, 3, 'dispatch still runs on cycle 3');
  assert.deepEqual(c3.metrics.steps, ['snapshot', 'close', 'dispatch', 'persist']);

  // Now the cycle 1 body settles; status clears and cycle 4 enters merge writer again.
  releaseMerge();
  await settle();
  assert.equal(standingStepFailures(state).length, 0, 'status clears once the running step settles');
  clock += 30_000;
  await runCycle(config, state, effects, () => clock, undefined, line => lines.push(line));
  assert.equal(mergeEntries, 2, 'merge step is entered again on cycle 4 after the old body settled');
});

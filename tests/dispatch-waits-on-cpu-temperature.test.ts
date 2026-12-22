import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle } from '../src/daemon/cycle-merge-writer.js';
import { cpuCelsius } from '../src/daemon/cpu-pressure.js';
import type { HerdrAgent } from '../src/master/herdr.js';
import { cpuDispatchHarness, pressureText, statText } from './helpers/dispatch-fixture.js';
import { hwmonFixture } from './helpers/heat-hold.js';

// GY-3501: a hot CPU sensor never holds a launch. GY-3373's episode — on core (24 cores, 18
// workers) a sensor read 98C with CPU pressure near 20 percent — once made the loop hold every
// launch at the trial guard's own heat limit (GY-3416: min(85C, crit-3)), so ready work idled for
// hours while the hot work ran on. Now the launch hold reads PSI pressure alone; the sensor keeps
// governing only the work that makes the heat: a trial container waits at its own limit (tests/heat-never-holds-workers.test.ts
// shows the guard). So at 99C, with pressure low, a ready item launches in the first cycle, its
// submitted head lands, no waiting line stands, and a running session is untouched. Where no sensor is readable the check
// is skipped. Driven through the loop's own cycle against a temporary control plane, with an
// injected /sys/class/hwmon tree read by the production reader.

const proof = 'integration:dispatch-waits-on-cpu-temperature';
const harness = cpuDispatchHarness({
  label: 'dispatch-waits-on-cpu-temperature', proof, e2eProof: 'e2e:dispatch-waits-on-cpu-temperature',
  repository: 'owner/cpu-temperature', mergeWriterExtra: { parallel: 4, cores: 24 },
});

/** A /sys/class/hwmon tree: a CPU sensor at `celsius` and a hotter non-CPU one the reading ignores. */
const hwmon = (celsius: number | null) => hwmonFixture('cpu-temperature-hwmon', [
  ...(celsius === null ? [] : [{ name: 'k10temp', temps: [celsius, celsius - 10] }]),
  { name: 'nvme', temps: [110] },
]);
const calm = (stat: number) => ({ pressure: pressureText(20), stat: statText(stat, 0) });

test(`${proof} — at 99C a ready item launches and its head lands, no waiting line stands and a running session is untouched, hot or cooler`, async () => {
  const { config, state } = await harness.reset('cpu-temperature-credentials');
  const herdr = { agents: [{ name: 'agent-running', pane_id: 'pane-gy2', agent: 'claude', agent_status: 'working' }] as HerdrAgent[] };
  const { readyItem, runningItem } = await harness.seedWork(config);

  // CPU pressure is low throughout (20 percent): the 99C sensor once held every launch; now it holds none.
  // The guard averages the last 120 s, so each reading here is a minute after the last.
  let sensors = await hwmon(99), stat = 0, clock = Date.now();
  const { daemon, seen } = harness.effects(herdr, async () => ({ ...calm(stat += 1000), celsius: await cpuCelsius(sensors) }));

  await runCycle(config, state, daemon, () => clock);
  await mergeWriterIdle(state);
  assert.deepEqual(seen.dispatched, [readyItem.key], 'a CPU at 99C launches the ready item');
  assert.ok(seen.merges >= 1, 'a CPU at 99C still lands the submitted head');
  assert.deepEqual(seen.ticks, [undefined], 'no launch waits on the temperature');
  assert.equal(state.cpuPressure?.celsius, 99, 'the hottest CPU sensor is read; a hotter non-CPU sensor is not');
  let running = (await harness.reload(runningItem.id)).sessions ?? [];
  assert.equal(running.at(-1)?.state, 'running', 'the session already running is untouched');
  assert.ok(!seen.closed.includes('pane-gy2'), 'its pane is never closed');
  let report = await harness.status(config, state);
  assert.equal(report.cpuPressure?.celsius, 99, 'master status carries the hottest sensor');
  assert.equal(report.cpuPressure?.avg60, 20);
  assert.equal(report.cpuPressure?.waiting, null, 'master status shows no waiting line for heat');

  sensors = await hwmon(79);
  clock += 61_000;
  await runCycle(config, state, daemon, () => clock);
  await mergeWriterIdle(state);
  assert.deepEqual(seen.ticks, [undefined, undefined], 'nothing holds the launches below the limit either');
  running = (await harness.reload(runningItem.id)).sessions ?? [];
  assert.equal(running.at(-1)?.state, 'running', 'the session already running is untouched once cool too');
  report = await harness.status(config, state);
  assert.equal(report.cpuPressure?.celsius, 79);
  assert.equal(report.cpuPressure?.waiting, null, 'no waiting line stands');
});

test(`${proof} — with no readable CPU sensor launches proceed`, async () => {
  const { config, state } = await harness.reset('cpu-temperature-missing');
  const readyItem = await harness.fileReady('No sensor');
  const sensors = await hwmon(null);
  const { daemon, seen } = harness.effects({ agents: [] }, async () => ({ ...calm(1000), celsius: await cpuCelsius(sensors) }));
  await runCycle(config, state, daemon);
  await mergeWriterIdle(state);
  assert.deepEqual(seen.dispatched, [readyItem.key], 'the check is skipped where no CPU sensor is readable');
  assert.deepEqual(seen.ticks, [undefined]);
  assert.equal(state.cpuPressure?.celsius, null);
  const report = await harness.status(config, state);
  assert.equal(report.cpuPressure?.celsius, null, 'no temperature and no waiting line');
  assert.equal(report.cpuPressure?.waiting, null);
});

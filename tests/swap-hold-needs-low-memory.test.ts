import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpuDispatchHarness, pressureText, statText } from './helpers/dispatch-fixture.js';
import { cpuPressureStep, cpuWaiting, hostWaiting } from '../src/daemon/cpu-pressure.js';
import { runCycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle } from '../src/daemon/cycle-merge-writer.js';
import { daemonStateSchema, emptyDaemonState } from '../src/daemon/state.js';
import { leadLaunchHold } from '../src/headless-session.js';
import { overviewBottleneck } from '../src/model/overview-bottleneck.js';

// GY-5797: Linux swaps idle pages all the time, so growing swap alone held every Builder launch for
// hours while a quarter of memory was free. Growing swap holds new sessions only while MemAvailable
// is under 10% of MemTotal; the load rule and PSI are unchanged.

const proof = 'unit:tests/swap-hold-needs-low-memory.test.ts';
const harness = cpuDispatchHarness({ label: 'swap-hold-needs-low-memory', proof, e2eProof: 'e2e:launch-holds-on-host-load', repository: 'owner/swap-hold' });
const total63GbKb = 66060288;
const meminfoKb = (totalKb: number, availableKb: number | null, swapMb: number) =>
  `MemTotal:       ${totalKb} kB\nMemFree:          524288 kB\n${availableKb === null ? '' : `MemAvailable:   ${availableKb} kB\n`}SwapTotal:       8388608 kB\nSwapFree:        ${8388608 - swapMb * 1024} kB\n`;
const meminfoGb = (availableGb: number, swapMb: number) => meminfoKb(total63GbKb, Math.round(availableGb * 1024 * 1024), swapMb);
const t0 = Date.parse('2026-12-11T12:00:00Z');

async function runScenario(label: string, readingFor: (pass: number) => { pressure?: number; load5?: number; meminfo: string }) {
  const { config, state } = await harness.reset(label);
  let clock = t0, pass = 0;
  const { daemon, seen } = harness.effects({ agents: [] }, async () => {
    const sample = readingFor(pass);
    return {
      pressure: pressureText(sample.pressure ?? 20),
      stat: statText(1000 + pass, 20),
      celsius: 60,
      loadavg: `0.20 ${(sample.load5 ?? 1).toFixed(2)} 0.30 1/100 1\n`,
      cores: 8,
      meminfo: sample.meminfo,
    };
  });
  const log: string[] = [];
  const cycle = async () => {
    clock += 60_000;
    await runCycle(config, state, daemon, () => clock, undefined, line => log.push(line));
    await mergeWriterIdle(state);
    pass += 1;
  };
  await cycle();
  const ready = await harness.fileReady('Swap');
  await cycle();
  return { config, state, ready, seen, log, cycle, clock: () => clock, report: () => harness.status(config, state) };
}

test(`${proof} — AC-1, AC-3: rising swap over 5 minutes with ample available memory (15 GB of 63 GB) returns null and still launches the Builder`, async () => {
  const scenario = await runScenario('swap-hold-ample', pass => ({ meminfo: meminfoGb(15, pass * 500) }));
  assert.equal(hostWaiting(scenario.state), null, 'hostWaiting returns null with ample available memory');
  assert.equal(cpuWaiting(scenario.state), null, 'cpuWaiting returns null');
  assert.deepEqual(scenario.seen.dispatched, [scenario.ready.key], 'the Builder launches');
  assert.deepEqual(scenario.seen.ticks, [undefined, undefined], 'reviewer and producer launches are not held');
  const report = await scenario.report();
  assert.equal(report.cpuPressure?.waiting, null, 'lead status names no hold');
  assert.equal(overviewBottleneck({ cpu: { hold: hostWaiting(scenario.state) } } as any, [], scenario.clock()), null, 'Overview banner names no hold');
  assert.equal(scenario.log.filter(line => line.includes('swap growing')).length, 0, 'no swap hold is journaled');
  const persisted = daemonStateSchema.parse(JSON.parse(JSON.stringify(scenario.state)));
  assert.equal(hostWaiting(persisted), null, 'persisted state keeps the unheld reading');
});

test(`${proof} — AC-1: rising swap with MemAvailable at exactly 10% of MemTotal returns null and launches the Builder`, async () => {
  const totalKb = 66060280, exactTenPercentKb = 6606028;
  const scenario = await runScenario('swap-hold-exact-10pct', pass => ({ meminfo: meminfoKb(totalKb, exactTenPercentKb, pass * 500) }));
  assert.equal(hostWaiting(scenario.state), null, 'exact 10% available does not hold');
  assert.deepEqual(scenario.seen.dispatched, [scenario.ready.key], 'the Builder launches at exactly 10% available');

  // Check exact 10% across totals where floating-point 0.1 multiplication could over-estimate.
  const state = emptyDaemonState(scenario.config);
  let clock = t0;
  for (const swapMb of [0, 500]) {
    clock += 60_000;
    await cpuPressureStep({
      state,
      effects: { cpuPressure: async () => ({ pressure: pressureText(10), stat: statText(1000, 0), celsius: 50, loadavg: '0.10 0.50 0.20 1/100 1\n', cores: 8, meminfo: meminfoKb(30000000, 3000000, swapMb) }) } as any,
      now: () => clock,
      log: () => {},
    });
  }
  assert.equal(hostWaiting(state), null, '3,000,000 kB of 30,000,000 kB is exact 10% and does not hold');
});

test(`${proof} — AC-2: rising swap with MemAvailable under 10% holds on 'New sessions held: swap growing', and resumes once memory recovers above 10%`, async () => {
  let availableKb = Math.round(4 * 1024 * 1024);
  const scenario = await runScenario('swap-hold-low-mem', pass => ({ meminfo: meminfoKb(total63GbKb, availableKb, pass === 0 ? 0 : 500) }));
  assert.equal(hostWaiting(scenario.state), 'New sessions held: swap growing', 'hostWaiting holds on growing swap with low memory');
  assert.equal(leadLaunchHold(), 'New sessions held: swap growing', 'the lead host holds new launches on swap growing');
  assert.deepEqual(scenario.seen.dispatched, [], 'the Builder is held');
  assert.deepEqual(scenario.seen.ticks, [undefined, undefined], 'GY-5749: the lead host hold stops only launches on the lead host, not the dispatcher itself');
  let report = await scenario.report();
  assert.equal(report.cpuPressure?.waiting, 'New sessions held: swap growing', 'lead status names swap growing');
  assert.equal(overviewBottleneck({ cpu: { hold: hostWaiting(scenario.state) } } as any, [], scenario.clock())?.title, 'New sessions held: swap growing', 'Overview banner names swap growing');
  assert.equal(scenario.log.filter(line => line.includes('New sessions held: swap growing')).length, 1, 'hold is journaled once');
  const persisted = daemonStateSchema.parse(JSON.parse(JSON.stringify(scenario.state)));
  assert.equal(hostWaiting(persisted), 'New sessions held: swap growing', 'persisted state preserves the low-memory swap hold');

  // Inverse: memory recovers to 15 GB while swap is still elevated inside the 5-minute window.
  availableKb = Math.round(15 * 1024 * 1024);
  await scenario.cycle();
  assert.equal(hostWaiting(scenario.state), null, 'hostWaiting clears as soon as available memory recovers');
  assert.equal(leadLaunchHold(), null, 'the lead host hold clears as soon as available memory recovers');
  assert.deepEqual(scenario.seen.dispatched, [scenario.ready.key], 'the Builder launches once memory recovers');
  report = await scenario.report();
  assert.equal(report.cpuPressure?.waiting, null, 'lead status clears the hold');
  assert.equal(scenario.log.filter(line => line.includes('launches resume')).length, 1, 'resumption is journaled once');

  // Boundary: 1 kB under 10% still holds, including when swap rose while memory was ample and memory then drops.
  const state = emptyDaemonState(scenario.config);
  let clock = t0;
  for (const [availKb, swapMb] of [[15 * 1024 * 1024, 0], [15 * 1024 * 1024, 500], [6606027, 500]] as const) {
    clock += 60_000;
    await cpuPressureStep({
      state,
      effects: { cpuPressure: async () => ({ pressure: pressureText(10), stat: statText(1000, 0), celsius: 50, loadavg: '0.10 0.50 0.20 1/100 1\n', cores: 8, meminfo: meminfoKb(66060280, availKb, swapMb) }) } as any,
      now: () => clock,
      log: () => {},
    });
  }
  assert.equal(hostWaiting(state), 'New sessions held: swap growing', '1 kB under 10% holds once memory drops after swap grew');
});

test(`${proof} — AC-2: flat or falling swap with MemAvailable under 10% returns null and launches the Builder`, async () => {
  const flat = await runScenario('swap-hold-flat', () => ({ meminfo: meminfoGb(4, 500) }));
  assert.equal(hostWaiting(flat.state), null, 'flat swap does not hold even with low memory');
  assert.deepEqual(flat.seen.dispatched, [flat.ready.key], 'the Builder launches with flat swap');
  assert.equal((await flat.report()).cpuPressure?.waiting, null);

  const falling = await runScenario('swap-hold-falling', pass => ({ meminfo: meminfoGb(4, pass === 0 ? 500 : 400) }));
  assert.equal(hostWaiting(falling.state), null, 'falling swap does not hold even with low memory');
  assert.deepEqual(falling.seen.dispatched, [falling.ready.key], 'the Builder launches with falling swap');
});

test(`${proof} — load rule and PSI stay unchanged with ample available memory, and missing or zero-total meminfo does not hold`, async () => {
  const highLoad = await runScenario('swap-hold-high-load', () => ({ load5: 24.8, meminfo: meminfoGb(15, 0) }));
  assert.equal(hostWaiting(highLoad.state), 'New sessions held: load 24.8 on 8 cores', 'load rule still holds');
  assert.deepEqual(highLoad.seen.dispatched, [], 'high load holds the Builder');

  const highPsi = await runScenario('swap-hold-high-psi', pass => ({ pressure: 90, meminfo: meminfoGb(15, pass * 500) }));
  assert.equal(hostWaiting(highPsi.state), null, 'hostWaiting does not hold on growing swap when memory is ample');
  assert.equal(cpuWaiting(highPsi.state), 'launches waiting: CPU pressure 90 percent', 'PSI pressure still holds');
  assert.deepEqual(highPsi.seen.dispatched, [], 'high PSI holds the Builder');

  const missingAvail = await runScenario('swap-hold-no-avail', pass => ({ meminfo: meminfoKb(total63GbKb, null, pass * 500) }));
  assert.equal(hostWaiting(missingAvail.state), null, 'missing MemAvailable does not hold on growing swap');
  assert.deepEqual(missingAvail.seen.dispatched, [missingAvail.ready.key], 'the Builder launches when MemAvailable is absent');

  const zeroTotal = await runScenario('swap-hold-zero-total', pass => ({ meminfo: meminfoKb(0, 0, pass * 500) }));
  assert.equal(hostWaiting(zeroTotal.state), null, 'zero MemTotal does not hold on growing swap');
  assert.deepEqual(zeroTotal.seen.dispatched, [zeroTotal.ready.key]);
});

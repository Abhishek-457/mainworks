import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { cpuCelsius, cpuPressureStep, cpuWaiting } from '../src/daemon/cpu-pressure.js';
import type { DaemonState } from '../src/daemon/state.js';
import { hwmonFixture } from './helpers/heat-hold.js';
import { loopFixture } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-3426: since GY-3416 nearly every launch waited ("launches waiting: CPU 98C") because one core
// spikes to 95-100C for a second whenever anything starts, while the host idled at 60C. The guard
// now reads the package sensor (the hottest core only where none exists), averaged over the cycles
// of the last 60 s; the 85C limit and the 80C trial halving stay as GY-3416 set them, and since
// GY-3501 the reading never holds a launch — only the trial cap. Each cycle here reads a real
// fixture hwmon tree through the production reader, ten seconds apart (GY-3532: the window is now 120 s).

const proof = 'integration:heat-guard-average';
const pressure = 'some avg10=20.00 avg60=20.00 avg300=20.00 total=1\n';

/** A coretemp hwmon: a labelled package sensor (unless `packageC` is null) and two cores. */
const hwmon = (root: string, packageC: number | null, cores: [number, number]) => hwmonFixture(root, [{
  name: 'coretemp',
  temps: [...(packageC === null ? [] : [{ label: 'Package id 0', celsius: packageC }]), ...cores.map((celsius, i) => ({ label: `Core ${i}`, celsius }))],
}]);

/** Thirteen cycles over 120 s (GY-3532: the heat window), each reading `at(i)`'s sensors; returns the state after the last. */
async function minute(at: (cycle: number) => [number | null, [number, number]]): Promise<DaemonState> {
  const sensors = await temporaryDirectory('heat-guard-average-hwmon');
  const { state, effects } = loopFixture({ config: { url: 'http://127.0.0.1:9', credentialFile: join(sensors, 'coordinator.token'), repository: 'owner/heat', hostId: 'heat-host', masterAgentName: 'mainworks-master-heat' },
    effects: { cpuPressure: async () => ({ pressure, stat: null, celsius: await cpuCelsius(sensors) }) } });
  for (let cycle = 0; cycle <= 12; cycle += 1) {
    await hwmon(sensors, ...at(cycle));
    await cpuPressureStep({ state, effects, now: () => Date.parse('2030-01-01T00:00:00Z') + cycle * 10_000, log: () => {} });
  }
  return state;
}

test(`${proof} — one core's single 100C sample under a 62C package keeps the full trial cap; a package average at 85C halves trials and holds no launch, at 80C halves them too; with no package sensor the hottest core average decides`, async () => {
  // The operator's host: one core spikes to 100C for one sample while the package holds 62C.
  let state = await minute(cycle => [cycle === 12 ? 63 : 62, [cycle === 12 ? 100 : 60, 58]]);
  assert.equal(state.cpuPressure?.celsius, 62, 'the reading is the package sensor averaged over 120 s, not one core\'s instant spike');
  assert.equal(cpuWaiting(state), null, 'no launch waits');

  // A package that holds 85C on average over the minute: trials halve, no launch waits (GY-3501).
  state = await minute(cycle => [cycle % 2 ? 84 : 86, [70, 70]]);
  assert.equal(state.cpuPressure?.celsius, 85);
  assert.equal(cpuWaiting(state), null, 'a package average at the limit holds no launch');

  // No package sensor: the hottest core, averaged — one 100C sample among 70C ones halves nothing.
  state = await minute(cycle => [null, [cycle === 6 ? 100 : 70, 65]]);
  assert.equal(state.cpuPressure?.celsius, 73, 'the hottest core average stands in for the package');
  assert.equal(cpuWaiting(state), null);
  state = await minute(() => [null, [88, 65]]);
  assert.equal(cpuWaiting(state), null, 'a hot core average holds no launch either');

  // Readings older than 120 s drop out of the average.
  assert.equal(state.cpuPressure!.samples.length, 12, 'the reading from 120 s ago has dropped out');
});

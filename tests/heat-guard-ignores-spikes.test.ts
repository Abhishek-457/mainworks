import assert from 'node:assert/strict';
import { gitRepo } from './helpers/git-repo.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cpuCelsius, cpuPressureStep } from '../src/daemon/cpu-pressure.js';
import { mergeWriterStep } from '../src/daemon/cycle-merge-writer.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { daemonStatePath, emptyDaemonState } from '../src/daemon/state.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { cycleConfig, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { hwmonFixture } from './helpers/heat-hold.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// e2e:heat-guard-ignores-spikes (GY-3426): a core sensor spikes to 99C for one reading whenever
// something starts while the package stays near 61C. A minute of loop cycles over that fixture
// hwmon leaves master status showing the averaged package temperature, the full trial cap and no
// launches waiting — where GY-3416's guard showed "launches waiting: CPU 99C".

test('e2e:heat-guard-ignores-spikes — with a fixture hwmon whose core spikes briefly while the package stays cool, master status shows the averaged package temperature and no launches waiting', async () => {
  const sensors = await temporaryDirectory('heat-guard-spikes-hwmon');
  const heat = (packageC: number, coreC: number) => hwmonFixture(sensors, [{ name: 'coretemp', temps: [{ label: 'Package id 0', celsius: packageC }, { label: 'Core 0', celsius: coreC }] }]);

  const credentials = await temporaryDirectory('heat-guard-spikes');
  const config = cycleConfig({ url: 'http://127.0.0.1:9', credentialFile: join(credentials, 'coordinator.token'), repository: 'owner/spikes', hostId: 'spike-host', masterAgentName: 'mainworks-master-spikes' });
  const state = emptyDaemonState(config), start = Date.parse('2030-01-01T00:00:00Z');
  let clock = start;
  const now = () => clock, snapshot = { work: [], now: new Date(start).toISOString() };
  const ports = mergeWriterReadsFixture({ now, fetch: async () => 'a'.repeat(40), merge: async () => { throw new Error('nothing to merge'); }, trial: async () => { throw new Error('nothing to trial'); }, parallel: 4, cores: 24 });
  const effects = loopEffects({ cpuPressure: async () => ({ pressure: 'some avg10=20.00 avg60=20.00 avg300=20.00 total=1\n', stat: null, celsius: await cpuCelsius(sensors) }), mergeWriter: ports });

  // A minute of cycles five seconds apart; the core spikes to 99C on the last one, as a launch does.
  for (let cycle = 0; cycle <= 12; cycle += 1) {
    clock = start + cycle * 5_000;
    await heat(cycle % 2 ? 62 : 60, cycle === 12 ? 99 : 58);
    await cpuPressureStep({ state, effects, now, log: () => {} });
    await mergeWriterStep({ state, effects, now, snapshot: { ...snapshot, now: new Date(clock).toISOString() }, performed: [] } as unknown as Cycle);
  }

  await writeFile(daemonStatePath(config), JSON.stringify(state));
  const { root } = await gitRepo({ label: 'heat-guard-spikes-root' });
  const run = async (command: string, args: string[]) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`;
  const report = await masterStatusReport(root, config, async path => { if (path.startsWith('work-snapshot')) return snapshot; throw Object.assign(new Error('absent'), { status: 404 }); }, run);
  assert.equal(report.cpuPressure?.celsius, 61, 'master status shows the package sensor averaged over 60 s, not the core\'s 99C spike');
  assert.equal(report.cpuPressure?.waiting, null, 'no launches wait');
});

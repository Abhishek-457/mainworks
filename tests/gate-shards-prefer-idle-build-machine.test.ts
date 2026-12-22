import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { heldSlots, hostShardRoom, takeHostSlot, testMergeLabel, writeMachines, type Machine } from '../src/master/verification-slots.js';
import { buildMachineShardRoom, HostBusyError, runShardsOnHosts, trialShardHosts, type HostReading } from '../src/merge-writer/remote-shards.js';
import { trialShardBreadth } from '../src/merge-writer/trial-shard-planning.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5798: at 16:12Z 2026-12-11 the release check ran its test shards on the Lead (build-host, load 89 on 24 cores) while
// worker-west-compute was ready at load 2 of 24 cores: the other install's shards filled its heavy-job share, so placement
// gave it no room and every shard fell back to the Lead. A ready build machine's free cores now count, not only its free
// heavy-job slots; a shard stays on the Lead only when no ready build machine has a core free.

const lead = 'build-host', msi = 'gy-compute@worker-west-compute';
const share = { shards: 0, shardsTotal: 22, shardsOthers: 22 };
const machines = (msiReading: Partial<Machine> = {}): Machine[] => [
  { name: lead, local: true, away: false, cores: 24, busy: 89, celsius: 80 },
  { name: msi, away: false, cores: 24, busy: 2, celsius: 55, share, ...msiReading },
];
const reading = (machine: Machine): HostReading => ({ name: machine.name, cores: machine.cores ?? 0, busy: machine.busy ?? 0, steal: 0, celsius: machine.celsius, limit: 90, away: machine.away, share: machine.share ? { install: 'mainworks', ...machine.share, shardsUsed: machine.share.shardsOthers, containers: 0, containersTotal: 22, containersUsed: 0, sessions: 0, sessionsTotal: 4, sessionsUsed: 0, sessionsOthers: 0 } : null });

let slots: string;
before(async () => { slots = join(await temporaryDirectory('gate-shards-prefer-idle-build-machine'), 'heavy-jobs'); mkdirSync(slots, { recursive: true }); });

/** The release check's test step as trial.ts places it: trialShardHosts within the heavy-jobs directory's room, each remote
 *  shard holding a host slot as trial.ts's shard does (refused: HostBusyError, re-queued). */
async function releaseCheck(state: Machine[], files = 40) {
  writeMachines(slots, state);
  const readings = state.map(reading), { lanes, breadth } = trialShardBreadth(24, files);
  const hosts = trialShardHosts(readings[0]!, readings.slice(1).map(entry => entry.name), readings, lanes, breadth, host => hostShardRoom(slots, host));
  const placement = await runShardsOnHosts({ count: files, hosts, breadth, run: async (host, index) => {
    const held = host.remote ? await takeHostSlot(slots, host.remote, `${testMergeLabel('GY-5798')} shard ${index + 1}`) : null;
    if (host.remote && !held) throw new HostBusyError(host.remote);
    try { await new Promise(resolve => setTimeout(resolve, 5)); } finally { held?.release(); }
  } });
  assert.deepEqual(heldSlots(slots).filter(entry => entry.owner?.label.startsWith(testMergeLabel('GY-5798'))), [], 'every shard released its slot');
  return placement;
}

test('unit:tests/gate-shards-prefer-idle-build-machine.test.ts — AC-1: with the Lead over its cores and a ready build machine under its cores, every release-check test shard runs on the build machine; none runs on the Lead', async () => {
  const placement = await releaseCheck(machines());
  assert.equal(placement.ran.length, 40, 'every shard ran');
  assert.deepEqual([...new Set(placement.ran)], [msi], `every shard runs on ${msi}, none on the Lead: ${JSON.stringify(placement.ran)}`);
  assert.ok(buildMachineShardRoom(reading(machines()[1]!), 1) >= 22, 'the idle machine counts its 22 free cores though its share slots are taken');
  assert.equal(buildMachineShardRoom(reading(machines({ busy: 22.5 })[1]!), 4), 1, 'a core and a half free, short of a lane, still takes one shard while a core is free');
});

test('unit:tests/gate-shards-prefer-idle-build-machine.test.ts — AC-2: with every build machine away or over its cores, shards run on the Lead as today and the check still finishes', async () => {
  for (const [label, state] of [['away', machines({ away: true })], ['over its cores', machines({ busy: 30 })]] as const) {
    const placement = await releaseCheck(state);
    assert.equal(placement.ran.length, 40, `every shard ran with the build machine ${label}`);
    assert.deepEqual([...new Set(placement.ran)], [lead], `every shard runs on the Lead with the build machine ${label}`);
  }
});

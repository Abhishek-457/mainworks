import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hostsFile } from '../src/hosts.js';
import { slotsDirectoryVariable, takeHostLaneSlot, trialsOnHost, writeMachines } from '../src/master/verification-slots.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { recordingCase, trialE2eHosts } from './helpers/trial-e2e-hosts.js';

// GY-5712: the post-verify sweep of 57f083cb4ec1 failed e2e-catalog: two lanes "timed out during its tests after
// 2700s". The Lead was over its cores, so each of the catalog's ten local lanes (four of its own, six shards the
// build machines dropped) sent its cases to the ready build machines (GY-5449) and took none of their heavy-job
// slots: nine landed on worker-west (24 cores, which the catalog deals at most four), ran at load 30, and the two
// slowest ran 2654 s and 2659 s. A busy Lead's lane now holds one of a build machine's slots (one per six cores)
// while its cases run there; a machine whose slots the other lanes hold gets none of this lane's cases.

const proofs = ['e2e:alpha', 'e2e:beta', 'e2e:smoke'];
let fixture: Awaited<ReturnType<typeof trialE2eHosts>>, slots: string, restoreEnv: () => void;

before(async () => {
  const home = await temporaryDirectory('gy-5712-config');
  await mkdir(dirname(hostsFile(home)), { recursive: true });
  await writeFile(hostsFile(home), JSON.stringify([{ target: 'gy-compute@a' }, { target: 'gy-compute@b' }]));
  slots = await temporaryDirectory('gy-5712-slots');
  // This machine is over its cores; each build machine has six cores, so one lane's slot.
  writeMachines(slots, [
    { name: 'build-host', local: true, away: false, cores: 2, busy: 3, celsius: 50 },
    { name: 'gy-compute@a', away: false, cores: 6, busy: 0, celsius: 50 },
    { name: 'gy-compute@b', away: false, cores: 6, busy: 0, celsius: 50 },
  ]);
  restoreEnv = patchEnv({ MAINWORKS_CONFIG_HOME: home, [slotsDirectoryVariable]: slots });
  fixture = await trialE2eHosts('gy-5712-lane-slots', { a: null, b: null }, (_port, ranLog) => ({ 'e2e/cases/smoke.json': recordingCase('smoke', ranLog) }));
});
after(() => { fixture.restore(); restoreEnv(); });

const e2eAsks = async (host: string, since: number) => (await fixture.commands(host)).slice(since).filter(verb => /^(?:run-e2e|run-shard) /.test(verb));

test('unit:e2e-catalog-pinned — a busy Lead\'s e2e lane sends no case to a build machine whose heavy-job slots other lanes hold, and gives back the slot it held where it sent cases', { timeout: 240_000 }, async () => {
  // Another catalog lane already runs on a: its one slot is taken.
  const other = await takeHostLaneSlot(slots, 'gy-compute@a', 'test merge batch-gate lane 1');
  assert.ok(other, 'the other lane holds a\'s slot');
  try {
    const since = { a: (await fixture.commands('a')).length, b: (await fixture.commands('b')).length };
    const ran = await fixture.trial([], proofs, () => ({}), { e2eOnly: true, thisMachine: { busy: 3 } });
    const where = Object.fromEntries(proofs.map(id => [id, ran.where(id.slice(4))]));
    assert.deepEqual(await e2eAsks('a', since.a), [], `a, whose slot another lane holds, ran none of this lane's cases: ${JSON.stringify(where)}\n${ran.result.logTail}`);
    assert.ok(proofs.every(id => where[id]!.length === 1 && ['b', 'here'].includes(where[id]![0]!)), `each case ran once, on b or here: ${JSON.stringify(where)}\n${ran.result.logTail}`);
    assert.ok(proofs.some(id => where[id]![0] === 'b'), `b, which had a free slot, ran this lane's cases: ${JSON.stringify(where)}\n${ran.result.logTail}`);
    assert.ok(ran.result.e2e?.length === proofs.length && ran.result.e2e.every(entry => entry.executed >= 1 && entry.failed === 0), JSON.stringify(ran.result.e2e));
    assert.equal(trialsOnHost(slots, 'gy-compute@b'), 0, 'the lane gave b\'s slot back when it ended');
    assert.equal(trialsOnHost(slots, 'gy-compute@a'), 1, 'the other lane still holds a\'s slot');
  } finally { other!.release(); }
});

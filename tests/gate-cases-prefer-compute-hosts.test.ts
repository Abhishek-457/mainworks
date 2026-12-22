import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hostsFile } from '../src/hosts.js';
import { gateTrialKey, trialStartLoad, trialStartOrder, trialStartWho } from '../src/merge-writer/trial-load.js';
import { trialShareAllowance } from '../src/daemon/cycle-merge-writer.js';
import { takeHostLaneSlot, writeMachines, type HeldSlot, type Machine } from '../src/master/verification-slots.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { trialDockerHost } from './helpers/merge-writer-cycle.js';
import { recordingCase, trialE2eHosts } from './helpers/trial-e2e-hosts.js';
import { until } from './helpers/until.js';

// GY-5810: a release check's hostable cases run on a ready compute host whatever the Lead's load,
// and a post-verify sweep never holds the half of a machine's container slots the release check needs.

const proof = 'unit:tests/gate-cases-prefer-compute-hosts.test.ts';
const hostTarget = 'gy-compute@a';
let fixture: Awaited<ReturnType<typeof trialE2eHosts>>, restoreEnv: () => void, restoreHosts: () => void;

before(async () => {
  const home = await temporaryDirectory('gy-5810-config');
  await mkdir(dirname(hostsFile(home)), { recursive: true });
  await writeFile(hostsFile(home), JSON.stringify([{ target: hostTarget }]));
  restoreHosts = patchEnv({ MAINWORKS_CONFIG_HOME: home });
  fixture = await trialE2eHosts('gy-5810-gate-hosts', { a: null }, (_port, ranLog) => ({
    'e2e/cases/smoke.json': recordingCase('smoke', ranLog),
  }));
});
after(() => { fixture.restore(); restoreHosts(); restoreEnv?.(); });

const machines: Machine[] = [
  { name: 'lead-box', local: true, away: false, cores: 8, busy: 0, celsius: 50 },
  { name: hostTarget, away: false, cores: 8, busy: 0, celsius: 50 },
];

/** A slots directory whose one heavy-job slot on the compute host a sweep's lane already holds. */
async function slotsWithSweepLane(label: string): Promise<{ slots: string; held: HeldSlot }> {
  const slots = await temporaryDirectory(label);
  writeMachines(slots, machines);
  const held = await takeHostLaneSlot(slots, hostTarget, 'test merge sweep', 'owner/project');
  assert.ok(held, 'the sweep takes the compute host lane slot');
  restoreEnv = patchEnv({ MAINWORKS_VERIFICATION_SLOTS_DIR: slots, MAINWORKS_HEAVY_JOB_PROJECT: 'owner/project' });
  return { slots, held };
}

test(`${proof} — a release check puts every hostable case on a ready compute host while a sweep holds its lane slot, whatever the Lead's load, and keeps only local-only cases here`, { timeout: 300_000 }, async () => {
  const { held } = await slotsWithSweepLane('gy-5810-lane-slots');
  try {
    for (const [lead, busy] of [['at its cores', 8], ['under its cores', 0]] as const) {
      const ran = await fixture.trial([], ['e2e:smoke', 'e2e:alpha', 'e2e:delta'], () => ({}), { key: gateTrialKey, e2eOnly: true, thisMachine: { busy } });
      assert.deepEqual([ran.where('smoke'), ran.where('alpha')], [['a'], ['a']],
        `with the Lead ${lead}, every hostable case ran on ${hostTarget}\n${JSON.stringify(ran.result.e2e)}\n${ran.result.logTail}`);
      // The secret-declaring case fails on its withheld secret before its recording step, so it shows in the trial's cases, not in the run log: it ran here, on no compute host.
      const local = ran.result.e2e?.find(entry => entry.case === 'delta');
      assert.ok(local, `the local-only case ran: ${JSON.stringify(ran.result.e2e)}`);
      assert.equal(local.host, undefined, `the local-only case never ran on ${hostTarget}`);
      assert.match(local.failingStep ?? '', /declared secret FIXTURE_TOKEN is withheld/, 'it ran here, and stopped at its withheld secret');
      const commands = (await fixture.commands(hostTarget)).join('\n');
      assert.match(commands, /run-e2e/, `the hostable cases were sent to ${hostTarget}`);
      assert.doesNotMatch(commands, /delta/, `the local-only case is never sent to ${hostTarget}`);
    }
  } finally { held.release(); }
});

test(`${proof} — sweeps alone on a 24-core Lead hold only the merge trials' half of the machine's slots, and the release check beside them fills its own half without a wait`, { timeout: 120_000 }, async () => {
  const host = await trialDockerHost('gy-5810-sweep-cap'), root = await temporaryDirectory('gy-5810-install');
  // The Lead host of 12-11: 24 cores, none stolen. The batch gate launches a diagnostic sweep alone on it (share 1) and the release check of main's tip beside a running one (share 2: half the cores).
  const lead = { usable: 24, cores: 24 };
  const load = async (sweep: boolean, share: number, commit: string) => ({ ...await trialStartLoad(root, { key: gateTrialKey, mergeSha: commit, ...(sweep ? { sweep: true } : {}), ...trialShareAllowance(share, undefined, lead.cores) }, lead),
    slots: host.slots, hwmon: host.hwmon, hotCelsius: 95, floorBytes: 30e9, pollSeconds: 0.05 });
  try {
    const sweeps = await Promise.all(Array.from({ length: 8 }, (_, index) => load(true, 1, String(index + 1).repeat(40))));
    const cap = sweeps[0]!.cap, half = Math.max(1, Math.floor(cap / 2));
    assert.equal(cap, 12, 'the machine-wide cap on the 24-core Lead');
    const queued = sweeps.map(sweep => host.launch([host.base], sweep));
    const settled = async () => (await host.started()) === cap - half && queued.filter(sweep => sweep.said().includes('waiting')).length === sweeps.length - (cap - half);
    await until(settled, 'the sweeps fill the merge trials\' half and the rest wait', 15_000, 50);
    assert.equal(await host.started(), cap - half, 'the sweeps hold only the merge trials\' half');
    assert.match(queued.map(sweep => sweep.said()).join('\n'), /waiting: the release check keeps 6 of the 12 trial containers \(held by sweep \d+/);

    const release = await load(false, 2, 'a'.repeat(40));
    assert.equal(release.cap, cap, 'the release check reads the machine\'s cap, not one shrunk to its half of the cores');
    const checks = Array.from({ length: half }, () => host.launch([host.base], release));
    const started = async () => (await host.started()) === cap || checks.some(check => check.said().includes('waiting'));
    await until(started, 'the release check fills its half, or says what it waits for', 15_000, 50);
    assert.doesNotMatch(checks.map(check => check.said()).join('\n'), /waiting/, 'each of its containers is admitted at once: it waits for no sweep, so its first starts in the loop cycle that launched it');
    assert.equal(await host.started(), cap, 'with the sweeps running, every container slot the release check needs is free for it');
    assert.equal(queued.some(sweep => sweep.said().includes('starting')), false, 'the queued sweeps still wait');
    // The half is the release check's own: a seventh of its containers waits at it, on no sweep.
    const seventh = host.launch([host.base], release);
    await until(() => seventh.said().includes('waiting'), 'a seventh release-check container waits at the gate half', 15_000, 50);
    assert.equal(seventh.said().trim(), 'mainworks trial container: waiting: the gate half of the 12 trial containers is reached (held by release check aaaaaaaaaaaa; release check aaaaaaaaaaaa; release check aaaaaaaaaaaa; release check aaaaaaaaaaaa, and 2 more)');
  } finally { await host.close(); }
});

test(`${proof} — a release check queued behind a running sweep starts ahead of the queued sweep and its wait names the real holder`, { timeout: 120_000 }, async () => {
  const host = await trialDockerHost('gy-5810-sweep-priority');
  try {
    const running = host.launch(host.load(trialStartOrder[trialStartWho(gateTrialKey, true)], { cap: 1, holder: 'sweep 7', sweep: true, pollSeconds: 0.05 }));
    await until(async () => await host.started() === 1, 'the sweep holds the only slot', 15_000, 50);
    const release = host.launch(host.load(trialStartOrder[trialStartWho(gateTrialKey, false)], { cap: 1, holder: 'release check 42', pollSeconds: 0.05 }));
    await until(() => release.said().includes('waiting: the machine-wide cap of 1 trial containers is reached (held by sweep 7)'), 'the release check names the sweep it waits for', 15_000, 50);
    const queued = host.launch(host.load(trialStartOrder[trialStartWho(gateTrialKey, true)], { cap: 1, holder: 'sweep 8', sweep: true, pollSeconds: 0.05 }));
    await until(() => queued.said().includes('waiting'), 'the second sweep queues behind', 15_000, 50);
    await host.end(running.child);
    await until(() => release.said().includes('starting'), 'the freed slot goes to the release check', 15_000, 50);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(queued.said().includes('starting'), false, 'the queued sweep starts only after the release check');
  } finally { await host.close(); }
});

test('unit:tests/gate-cases-prefer-compute-hosts.test.ts — only the release check is gate class; a sweep is a merge-class start', () => {
  assert.equal(trialStartWho(gateTrialKey, false), 'gate');
  assert.equal(trialStartWho(gateTrialKey, true), 'merge');
  assert.equal(trialStartWho('GY-1', false), 'merge');
  assert.ok(trialStartOrder.gate < trialStartOrder.merge);
});

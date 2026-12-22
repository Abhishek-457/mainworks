import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { fleetCommand } from '../src/cli/master/fleet.js';
import { batchGateFlights } from '../src/daemon/trial-slots.js';
import { loadStoredMasterConfig } from '../src/master/config.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { apiOk } from './helpers/api.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { coordinatorToken, pipelineLoop, pipelineWorld, repository, type World } from './helpers/pipeline-world.js';
import { workerProfiles } from './helpers/planner-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5165: a frozen install's Lead pauses its own scheduled full run and planner with
// `lead config schedules=paused [until=TIME]`; everything else, and every other install, keeps running.

const operator = 'schedules-operator';
const hourMs = 3_600_000;

/** One install on this host: its lead checkout and master.json, the real loop with a fake clock, and its planner runs. */
async function install(label: string) {
  const world: World = await pipelineWorld(label);
  const credentials = await temporaryDirectory(`${label}-credentials`);
  const token = (name: string, value: string) => { const file = join(credentials, name); writeFileSync(file, value, { mode: 0o600 }); chmodSync(file, 0o600); return file; };
  const coordinatorFile = token('coordinator.token', coordinatorToken), operatorFile = token('operator-agent.token', `${label}-operator-${'z'.repeat(32)}`);
  mkdirSync(join(world.checkout, '.mainworks'), { recursive: true });
  const file = join(world.checkout, '.mainworks', 'master.json');
  // One worker slot, so a board with no ready work makes the planner due.
  writeFileSync(file, JSON.stringify(loopConfig({ ...world.config, credentialFile: coordinatorFile, cliPath: resolve('bin/mainworks.mjs'), workers: workerProfiles(1), operatorAgent: { id: operator, credentialFile: operatorFile } }), null, 2), { mode: 0o600 });
  let config: MasterConfig = await loadStoredMasterConfig(world.checkout);
  let offset = 0;
  const now = () => Date.now() + offset;
  const plannerRuns: number[] = [];
  const loop = pipelineLoop({ ...world, get config() { return config; }, snapshot: world.work }, {
    gate: true, now, planner: async () => { plannerRuns.push(now()); return { filed: [], result: 'Filed no drafts' }; },
  });
  const gateFile = gateRecordPath(world.checkout);
  const gate = () => readGateRecord(gateFile)!;
  /** The real `mainworks lead config`, then the loop reads the config as it reloads it. */
  const leadConfig = async (args: string[]) => {
    await fleetCommand({ id: 'config', args, root: world.checkout, master: config, print: (value: unknown) => value, coordinator: { actor: { id: 'mainworks-master-app' } } } as never);
    config = await loadStoredMasterConfig(world.checkout);
  };
  const status = async () => await masterStatusReport(world.checkout, config, path => apiOk(world.url, coordinatorToken, path), async (command: string, args: string[]) =>
    isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : command === 'git' ? execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) : '') as unknown as { schedules?: string };
  /** Both gate flights settled: no run of the gate or its diagnostics is in flight. */
  const settle = async () => { const flights = batchGateFlights.get(loop.state); await Promise.all([flights?.gate, flights?.diagnostics]); };
  /** One cycle, then its flights settled and the planner's launch given a moment to start. */
  const cycle = async () => { await loop.cycle(); await settle(); await sleep(50); };
  /** The daily full run is due: a day has passed since the last one. */
  const due = async () => { await settle(); await writeGateRecord(gateFile, { ...gate(), diagnosticsAt: null, diagnosticsRun: undefined }); };
  await writeGateRecord(gateFile, { ...bootstrapGate(repository, world.base), diagnosticsAt: null });
  return { world, loop, gate, leadConfig, status, cycle, settle, due, plannerRuns, setClock: (ms: number) => { offset = ms; }, close: async () => { await settle(); await world.close(); } };
}

async function until(what: string, run: () => Promise<void>, done: () => boolean | Promise<boolean>) {
  for (const deadline = Date.now() + 150_000; ;) {
    await run();
    if (await done()) return;
    if (Date.now() > deadline) assert.fail(what);
  }
}

test('e2e:install-schedules-paused — schedules=paused holds the due full run and planner; on or past until starts them; the other install is unaffected', { timeout: 400_000 }, async () => {
  const frozen = await install('schedules-frozen'), other = await install('schedules-other');
  try {
    // The frozen install's Lead pauses its schedules; lead status shows who and when.
    assert.equal((await frozen.status()).schedules, undefined, 'no paused line before the pause');
    await frozen.leadConfig(['schedules=paused']);
    const paused = (await loadStoredMasterConfig(frozen.world.checkout)).run.schedules!;
    assert.equal(paused.by, operator);
    assert.match((await frozen.status()).schedules ?? '', new RegExp(`^Full runs and planner paused by ${operator} since ${paused.at}\\.`), 'lead status shows the paused line with who and when');

    // A due full run and a due planner run do not start on the frozen install, cycle after cycle, an hour on.
    for (const at of [0, hourMs / 2, hourMs]) { frozen.setClock(at); await frozen.cycle(); }
    assert.equal(frozen.gate().diagnosticsAt, null, 'the due full run did not start');
    assert.equal(frozen.gate().diagnosticsRun, undefined, 'and recorded no run');
    assert.deepEqual(frozen.plannerRuns, [], 'the due planner run did not start');

    // The other install on this host runs its due full run and planner as before.
    await until('the other install runs its full run and planner', other.cycle, () => other.gate().diagnosticsAt !== null && other.plannerRuns.length > 0);
    assert.equal((await other.status()).schedules, undefined, 'the other install shows no paused line');

    // A merged item is still batch-gated on the frozen install.
    frozen.setClock(0);
    const change = await frozen.world.submit('A change while frozen', { 'frozen.txt': 'frozen\n' });
    await until('the change lands and the gate verifies it', frozen.cycle, async () =>
      (await frozen.world.work()).find(item => item.id === change.id)!.stage === 'done' && frozen.gate().lastOutcome?.outcome === 'verified' && frozen.gate().verified === frozen.world.main());
    await frozen.cycle();
    assert.equal(frozen.gate().diagnosticsAt, null, 'the full run is still held');
    assert.deepEqual(frozen.plannerRuns, [], 'the planner is still held');

    // schedules=on starts the due full run and the planner on the next cycle.
    await frozen.leadConfig(['schedules=on']);
    assert.equal((await frozen.status()).schedules, undefined, 'the paused line is gone');
    await frozen.cycle();
    assert.notEqual(frozen.gate().diagnosticsAt, null, 'the due full run started on the next cycle');
    assert.equal(frozen.plannerRuns.length, 1, 'the planner ran on the next cycle');

    // schedules=paused until=TIME holds them until the clock passes TIME, then the next cycle starts them.
    await frozen.due();
    const untilAt = new Date(Date.now() + hourMs).toISOString();
    await frozen.leadConfig(['schedules=paused', `until=${untilAt}`]);
    assert.match((await frozen.status()).schedules ?? '', new RegExp(` until ${untilAt}\\.`), 'the paused line names until when');
    frozen.setClock(hourMs * 0.9);
    await frozen.cycle();
    assert.equal(frozen.gate().diagnosticsAt, null, 'before until, the due full run does not start');
    assert.equal(frozen.plannerRuns.length, 1, 'nor the due planner');
    frozen.setClock(hourMs + 60_000);
    await frozen.cycle();
    assert.notEqual(frozen.gate().diagnosticsAt, null, 'past until, the due full run starts on the next cycle');
    assert.equal(frozen.plannerRuns.length, 2, 'and the planner runs');
  } finally {
    await frozen.close();
    await other.close();
  }
});

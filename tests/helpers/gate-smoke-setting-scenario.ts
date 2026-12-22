import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord } from '../../src/batch-gate.js';
import { masterStatusReport } from '../../src/cli/master-status.js';
import { fleetCommand } from '../../src/cli/master/fleet.js';
import type { MergeWriterReads } from '../../src/daemon/cycle-merge-writer.js';
import { batchGateFlights } from '../../src/daemon/trial-slots.js';
import { loadStoredMasterConfig, masterSettingsFromArgs, saveMasterSettings } from '../../src/master/config.js';
import { herdrSubcommand, isHerdrCommand } from '../../src/master/herdr.js';
import { smokeProof } from '../../src/model/proof.js';
import { apiOk } from './api.js';
import { loopConfig } from './loop-fixture.js';
import { coordinatorToken, loopReads, pipelineLoop, pipelineWorld, repository, type World } from './pipeline-world.js';
import { temporaryDirectory } from './temp-dirs.js';

// The GY-4960 gate-smoke-setting scenario, shared by its integration test and the GY-5005 teardown pin.

export const proof = 'integration:gate-smoke-setting';
const smoke = smokeProof.slice(4);
/** What a batch's outcome says when the setting left its smoke out. */
const skipped = `${smokeProof} skipped by the owner setting (mainworks lead config gateSmoke=off)`;
const operator = 'gate-smoke-operator';
/** The fixture's smoke with two named steps, the first failing once a commit holds `broken`. */
const smokeCase = JSON.stringify({ id: smoke, title: 'The deploy smoke', target: 'any', required: false, steps: [
  { kind: 'command', name: 'smoke-health', run: 'test ! -e broken' },
  { kind: 'command', name: 'smoke-second', run: 'true' },
] });
const stepFile = (name: string, run: string) => JSON.stringify({ kind: 'command', name, run });

export type Loop = ReturnType<typeof pipelineLoop>;
type Gate = () => NonNullable<ReturnType<typeof readGateRecord>>;
/** One trial the loop ran: its item key (the gate's and the diagnostics' are `batch-gate`), its commit and the e2e cases it was asked for. */
/** `verdict`: a check of the gate's verdict, which runs under the gate's signal; the post-verify sweep's trials run without one. */
interface Trial { key: string; commit: string; proofs: string[]; verdict: boolean }

/** The loop's cycles until `done`, failing naming the journal; a head the merge writer refused is an outcome here, not an error. */
export async function cycles(loop: Loop, what: string, done: () => boolean | Promise<boolean>) {
  for (const deadline = Date.now() + 90_000; ;) {
    await loop.cycle();
    if (await done()) return;
    if (Date.now() > deadline) assert.fail(`${what}: ${loop.lines.slice(-12).join('\n')}`);
    await sleep(20);
  }
}

/** The gate's trials since `mark` on `commit`: the e2e cases each was asked for. */
const gateTrials = (trials: readonly Trial[], mark: number, commit: string) => trials.slice(mark).filter(run => run.key === 'batch-gate' && run.verdict && run.commit === commit);

/**
 * This install's lead checkout: the world's checkout holding the lead's own `.mainworks/master.json`,
 * with its coordinator and operator-agent credentials beside it. `write` is the file a fresh install
 * holds, with or without an operator-agent identity; `config` runs the real `mainworks lead config`.
 */
async function leadInstall(world: World) {
  const credentials = await temporaryDirectory('gate-smoke-setting-credentials');
  const token = (name: string, value: string) => { const file = join(credentials, name); writeFileSync(file, value, { mode: 0o600 }); chmodSync(file, 0o600); return file; };
  const coordinatorFile = token('coordinator.token', coordinatorToken), operatorFile = token('operator-agent.token', `gate-smoke-setting-operator-${'z'.repeat(32)}`);
  mkdirSync(join(world.checkout, '.mainworks'), { recursive: true });
  const file = join(world.checkout, '.mainworks', 'master.json');
  const write = (identity: boolean) => {
    const config = loopConfig({ ...world.config, credentialFile: coordinatorFile, cliPath: resolve('bin/mainworks.mjs'), ...(identity ? { operatorAgent: { id: operator, credentialFile: operatorFile } } : {}) });
    writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 }); chmodSync(file, 0o600);
  };
  const stored = () => loadStoredMasterConfig(world.checkout);
  /** The real `mainworks lead config FIELD=VALUE`, as the lead session runs it; what it printed. */
  const config = async (args: string[]) => {
    const printed = await fleetCommand({ id: 'config', args, root: world.checkout, master: await stored(), print: (value: unknown) => value, coordinator: { actor: { id: 'mainworks-master-app' } } } as never);
    return printed as { changed?: string[] };
  };
  /** The real `mainworks lead status`, with real git over the checkout and the plane a request away. */
  const status = async () => await masterStatusReport(world.checkout, await stored(), path => apiOk(world.url, coordinatorToken, path), async (command: string, args: string[]) =>
    isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : command === 'git' ? execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) : '') as unknown as { batchGate: { smoke: Record<string, unknown> } | null };

  return { write, stored, config, status };
}

export interface ScenarioSeam {
  finalDiagnostics?(run: () => ReturnType<MergeWriterReads['trial']>): ReturnType<MergeWriterReads['trial']>;
  beforeClose?(loop: Loop): void | Promise<void>;
  close?(loop: Loop, close: () => Promise<void>): Promise<void>;
}

export async function gateSmokeSettingScenario(seam: ScenarioSeam = {}) {
  // The base commit already fails smoke's first step, as main does while the owner waits for a fix.
  const world = await pipelineWorld('gate-smoke-setting', { [`e2e/cases/${smoke}.json`]: smokeCase, broken: 'yes\n' });
  const gateFile = gateRecordPath(world.checkout), gate: Gate = () => readGateRecord(gateFile)!;
  const filed = (key: string) => world.filings.filter(entry => entry.key === key);
  const item = async (id: string) => (await world.work()).find(entry => entry.id === id)!;
  let loop!: Loop;
  let finalPhase = false;
  try {
    // The rollout serves the base, and the daily diagnostics have already run.
    await writeGateRecord(gateFile, { ...bootstrapGate(repository, world.base), diagnosticsAt: new Date().toISOString() });
    const lead = await leadInstall(world);

    // AC-2: the setting takes on or off only, and changes only through an operator identity.
    assert.throws(() => masterSettingsFromArgs(['gateSmoke=maybe']), /gateSmoke takes on or off/);
    lead.write(false);
    await assert.rejects(lead.config(['gateSmoke=off']), /operator-agent identity/, 'an install with no operator-agent identity cannot turn smoke off');
    await assert.rejects(saveMasterSettings(world.checkout, masterSettingsFromArgs(['gateSmoke=off'])), /requires the master operator-agent identity/, 'a write that skips lead config is refused too');
    assert.equal((await lead.stored()).run.gateSmoke, undefined, 'a refused change writes nothing');
    lead.write(true);
    let config = await lead.stored();
    assert.deepEqual((await lead.status()).batchGate?.smoke, { on: true }, 'lead status shows smoke on while the setting is unset');

    // One loop over the install. Each cycle reads the config as the loop reloaded it, so a change applies without a restart; every trial is recorded with the cases it was asked for.
    const trials: Trial[] = [];
    const watch = (reads: MergeWriterReads): MergeWriterReads => ({
      ...reads, trial: async (mergeSha, files, asked, ...rest) => {
        trials.push({ key: asked.key, commit: mergeSha, proofs: asked.criteria.flatMap(criterion => criterion.proofs).filter(name => name.startsWith('e2e:')), verdict: !!rest[5] });
        const run = () => reads.trial(mergeSha, files, asked, ...rest);
        return finalPhase && !rest[5] && seam.finalDiagnostics ? seam.finalDiagnostics(run) : run();
      },
    });
    const startLoop = () => pipelineLoop({ ...world, get config() { return config; }, snapshot: world.work }, { gate: true, wrapMergeWriter: watch });
    loop = startLoop();
    /** One clean change that binds smoke, landed and gated: the item, the record and the loop's outcome line once the gate verified a commit holding its merge, and where the trials of that gate begin. */
    const gated = async (title: string, file: string) => {
      const mark = trials.length, change = await world.submit(title, { [file]: 'clean\n' }, { proofs: [smokeProof] });
      await cycles(loop, `${title} lands and the gate verifies it`, async () => (await item(change.id)).stage === 'done' && gate().lastOutcome?.outcome === 'verified' && gate().verified === world.main());
      const tip = world.main();
      // The flight journals its outcome line once the record is written; the cycles go on until it has.
      await cycles(loop, 'the gate journals its outcome line', () => loop.lines.some(line => line.includes(`Batch gate on ${tip.slice(0, 12)}: verified`)));
      return { item: await item(change.id), record: gate(), tip, mark, line: loop.lines.find(line => line.includes(`Batch gate on ${tip.slice(0, 12)}: verified`))! };
    };
    const casesOf = (record: ReturnType<Gate>) => record.lastOutcome!.cases!;

    // AC-1 (unset): the gate runs smoke as today. It fails on the batch and on the verified commit at the same step, so the batch verifies on a known red.
    const unset = await gated('A clean change under the unset setting', 'unset.txt');
    assert.equal(unset.record.lastOutcome!.reason, null);
    assert.ok(unset.line.endsWith(`: Batch gate on ${unset.tip.slice(0, 12)}: verified`), `the outcome line of a batch that ran smoke says nothing about skipping: ${unset.line}`);
    // GY-5600: a failing case records its failing step and output rather than a bare 'fail'.
    const judged = casesOf(unset.record)[smoke];
    assert.equal(typeof judged === 'object' ? judged.step?.name : judged, 'smoke-health', 'the gate judged smoke at its failing step');
    assert.ok(gateTrials(trials, unset.mark, unset.tip).some(run => run.proofs.includes(smokeProof)), 'the gate asked for smoke on the batch');
    assert.ok(gateTrials(trials, unset.mark, world.base).some(run => run.proofs.includes(smokeProof)), 'and on the verified commit');
    assert.equal(filed(`known-red:${smokeProof}`).length, 1, 'the step is filed once');
    const otherCases = Object.fromEntries(Object.entries(casesOf(unset.record)).filter(([id]) => id !== smoke));
    assert.ok(Object.keys(otherCases).length > 0, `the gate's other cases: ${Object.keys(otherCases).join(', ')}`);

    // AC-2: the operator-agent identity turns it off; the change is recorded with who and when, and lead status shows it in the gate section.
    assert.deepEqual((await lead.config(['gateSmoke=off'])).changed, ['gateSmoke']);
    config = await lead.stored();
    const turnedOff = config.run.gateSmoke!;
    assert.deepEqual({ enabled: turnedOff.enabled, by: turnedOff.by }, { enabled: false, by: operator }, 'the change is recorded with who');
    assert.ok(Math.abs(Date.now() - Date.parse(turnedOff.at)) < 60_000, 'and with when');
    assert.deepEqual((await lead.status()).batchGate?.smoke, { on: false, by: operator, at: turnedOff.at }, 'lead status shows smoke off, with who set it and when');

    // AC-1 (off): the gate leaves e2e:smoke out of its case list, runs every other case as before, and its outcome says so.
    const off = await gated('A clean change under gateSmoke=off', 'off.txt');
    assert.equal(off.item.mergeLedger!.trial, undefined, "approved heads now land without an automatic per-item trial");
    assert.deepEqual(gateTrials(trials, off.mark, off.tip).map(run => run.proofs), [Object.keys(otherCases).map(id => `e2e:${id}`)], "the gate's case list is every other case, without e2e:smoke");
    assert.ok(trials.slice(off.mark).filter(run => run.key === 'batch-gate' && run.verdict).every(run => !run.proofs.includes(smokeProof)), 'no gate trial asked for smoke: not on the batch, the verified commit or a prefix');
    assert.deepEqual(casesOf(off.record), otherCases, 'every other case ran as before');
    assert.equal(off.record.lastOutcome!.reason, skipped, 'the recorded outcome reads that smoke was skipped by the owner setting');
    assert.ok(off.line.endsWith(`: Batch gate on ${off.tip.slice(0, 12)}: verified: ${skipped}`), `the loop's outcome line says so too: ${off.line}`);

    // AC-3 (off): the daily diagnostics still run smoke and still file its failing step. A day later the run is due again, and a restarted loop reads that; the old loop's flights settle first, so none writes the record over the change.
    await Promise.all([batchGateFlights.get(loop.state)?.gate, batchGateFlights.get(loop.state)?.diagnostics]);
    await writeGateRecord(gateFile, { ...gate(), diagnosticsAt: null });
    loop = startLoop();
    const dayMark = trials.length;
    await cycles(loop, 'the daily diagnostics run under gateSmoke=off', () => gate().diagnosticsAt !== null);
    const day = gate();
    assert.equal(day.diagnosticsRun?.outcome, 'failed');
    assert.match(day.diagnosticsRun?.reason ?? '', new RegExp(smokeProof));
    assert.ok(trials.slice(dayMark).filter(run => run.key === 'batch-gate' && run.commit === day.verified).some(run => run.proofs.includes(smokeProof)), 'the daily run asked for smoke');
    assert.match(day.diagnosticFailures?.[smokeProof]?.detail ?? '', /step 1 smoke-health/, 'the failing step is kept');
    assert.equal(filed(`diagnostic:${smokeProof}`).length, 1, 'the step is filed');
    assert.match((await world.work()).find(entry => entry.faultKey === `diagnostic:${smokeProof}`)!.description!, /step 1 smoke-health/, 'the filing names the failing step');

    // AC-3 (off): main no longer schedules per-item trials. Exercise the retained production
    // merge/trial entrypoint explicitly: changing a smoke step still selects and executes smoke.
    const trialOf = async (change: Awaited<ReturnType<World['submit']>>) => {
      const reads = loopReads({ ...world, config, snapshot: world.work }, { gate: false });
      const baseTip = await reads.fetch();
      const merged = await reads.merge(change.candidate!.sha, baseTip, change);
      assert.ok('mergeSha' in merged, 'the submitted smoke-step change merges onto the real base');
      return reads.trial(merged.mergeSha, merged.files, change, baseTip);
    };
    const failing = await world.submit('A change that adds a failing smoke step', { [`e2e/cases/${smoke}.d/GY-1.json`]: stepFile('added-step', 'exit 1'), broken: null }, { proofs: [smokeProof] });
    const refused = await trialOf(failing);
    const failedSmoke = refused.e2e!.find(result => result.proof === smokeProof)!;
    assert.match(failedSmoke.failingStep!, /^step 3 added-step: the command exited 1/);
    assert.deepEqual(refused.proofs[smokeProof], { executed: 1, failed: 1 }, "smoke ran in the item's own trial");
    await world.engine.execute({ id: operator, role: 'admin' }, 'rework', failing.id, { reason: failedSmoke.failingStep!, previousWorkerStopped: true }, randomUUID());
    const passing = await world.submit('A change that adds a passing smoke step', { [`e2e/cases/${smoke}.d/GY-2.json`]: stepFile('added-passing-step', 'true'), broken: null }, { proofs: [smokeProof] });
    const passed = await trialOf(passing);
    assert.deepEqual(passed.proofs[smokeProof], { executed: 1, failed: 0 }, "smoke ran in the item's own trial");
    assert.deepEqual(passed.tests.failed, [], 'the passing smoke-step trial succeeds');
    await cycles(loop, 'the head whose added smoke step passes lands and the gate verifies it without smoke', async () => (await item(passing.id)).stage === 'done' && gate().lastOutcome?.outcome === 'verified' && gate().verified === world.main());
    assert.equal(gate().lastOutcome!.reason, skipped, 'the gate still leaves smoke out');

    // AC-2: the same identity turns it back on, recorded the same way; the change that stood before it stays in history.
    await lead.config(['gateSmoke=on']);
    config = await lead.stored();
    const turnedOn = config.run.gateSmoke!;
    assert.deepEqual({ enabled: turnedOn.enabled, by: turnedOn.by }, { enabled: true, by: operator });
    assert.deepEqual(turnedOn.history, [{ enabled: false, by: operator, at: turnedOff.at }], 'history keeps the earlier change with who and when');
    assert.deepEqual((await lead.status()).batchGate?.smoke, { on: true, by: operator, at: turnedOn.at, history: [{ enabled: false, by: operator, at: turnedOff.at }] }, 'lead status shows smoke on again, with who set it, when, and the history');

    // AC-1 (on): the gate runs smoke again, as before the setting existed.
    finalPhase = true;
    const on = await gated('A clean change under gateSmoke=on', 'on.txt');
    assert.equal(on.record.lastOutcome!.reason, null);
    assert.deepEqual(gateTrials(trials, on.mark, on.tip).map(run => run.proofs), [Object.keys(casesOf(unset.record)).map(id => `e2e:${id}`)], 'the case list is the unset one again, smoke included');
    assert.deepEqual(casesOf(on.record), { ...otherCases, [smoke]: 'pass' }, 'the gate judged smoke: it passes now that main is fixed');

    // AC-4: the README names the setting in one paragraph: what it skips, that the daily run still covers smoke, and how to turn it back on.
    const reference = readFileSync(join(import.meta.dirname, '..', '..', 'README.md'), 'utf8').split('## Release check without smoke\n')[1]?.split('\n## ')[0] ?? '';
    assert.ok(!reference.includes('\n- '), reference);
    assert.match(reference, /lead config gateSmoke=off` leaves the shared smoke case out of each release check/);
    assert.match(reference, /The daily run still covers smoke/);
    assert.match(reference, /lead config gateSmoke=on` runs smoke in the release check again/);
  } finally {
    if (loop) await seam.beforeClose?.(loop);
    // Verification can finish before its post-verify sweep. Keep the plane alive until both
    // flights finish their trials and writes, just as we do before restarting the loop above.
    const flights = loop && batchGateFlights.get(loop.state);
    await Promise.all([flights?.gate, flights?.diagnostics]);
    if (loop && seam.close) await seam.close(loop, () => world.close());
    else await world.close();
  }
}

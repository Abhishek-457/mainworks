import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateOutcomeReason, gateRecordPath, readGateRecord, runGate, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import type { Work } from '../src/model.js';
import { gatePortsFixture, gateRecord, gateWorld, passingTrial } from './helpers/gate-world.js';
import { git } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5592: a case whose probe already failed on the current verified commit is known red at
// once. It used to be re-run on each new tip before its cached probe excused it, so a re-run that
// ran past its bound never reached the rule that lets the batch verify.

const start = Date.parse('2030-01-01T00:00:00Z');
const [verified, prefix, tip, revertTip] = ['a', 'b', 'c', 'd'].map(letter => letter.repeat(40)) as [string, string, string, string];
const [smoke, journey] = ['e2e:smoke', 'e2e:journey'];
const checks = ['build', smoke, journey];
const landing = (sha: string, before: string, key: string): ServeLanding => ({ sha, before, subject: `Merge ${key}`, item: workFixture({ id: key, key, title: key }) });
/** A trial run red on exactly `proofs`, failing at step `step`. */
const red = (proofs: readonly string[], step = 1): MergeTrialRun => ({ ...passingTrial, e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 1, failingStep: `step ${step} ${proof.slice(4)}: exit 1` })) } as MergeTrialRun);

test('unit:gate-known-red-skips-rerun — a case whose probe failed on the verified commit is known red at once on the next tip: it is not re-run, probed or bisected, and the batch verifies', async () => {
  const file = gateRecordPath(await temporaryDirectory('gate-known-red-skips-rerun'));
  const calls: { commit: string; run: readonly string[] }[] = [], filed: string[] = [], reverted: string[] = [];
  let main = tip;
  // GY-2's merge breaks smoke on the tip; journey is red on the verified commit and everywhere past it.
  const ports = gatePortsFixture({
    now: () => start, fetch: async () => main, files: async () => ['src/a.ts'], catalog: async () => ['smoke', 'journey'], core: async () => ['smoke', 'journey'],
    landings: async () => [landing(prefix, verified, 'GY-1'), landing(tip, prefix, 'GY-2')],
    run: async (commit, run) => {
      calls.push({ commit, run: [...run] });
      if (commit === tip) return run.filter(check => check === smoke || check === journey);
      if (commit === verified || commit === revertTip) return run.filter(check => check === journey);
      return [];
    },
    revert: async target => { reverted.push(target.item.key); return { revertSha: revertTip }; },
    file: async input => { filed.push(input.key); return { item: null }; },
  });
  const gate = async (standing: GateRecord = readGateRecord(file)!) => { const outcome = await runGate(ports, standing); await writeGateRecord(file, standing); return outcome; };
  await writeGateRecord(file, gateRecord(verified));

  // The first check confirms smoke on the tip, probes it and journey on the verified commit, and reverts GY-2.
  const first = await gate();
  assert.deepEqual([first.outcome, gateOutcomeReason(first)], ['reverted', `reverted GY-2 for failing ${smoke}; ${journey} fails on the verified commit too`], 'smoke broke on the tip alone and its culprit is reverted');
  assert.deepEqual(calls.map(call => [call.commit, call.run]), [[tip, checks], [tip, [smoke]], [tip, [journey]], [verified, [smoke]], [verified, [journey]], [prefix, [smoke]]],
    'nothing was cached yet: each case was re-run alone on the tip (GY-5699) and probed on the verified commit before smoke was bisected');
  assert.deepEqual([readGateRecord(file)?.results[verified], reverted, filed], [{ [smoke]: false, [journey]: true }, ['GY-2'], [`known-red:${journey}`]], 'the probe recorded journey red on the verified commit and filed it once');

  // The revert is main's new tip: journey fails there again and is known red at once.
  main = revertTip;
  calls.length = 0;
  const second = await gate();
  assert.deepEqual(calls.map(call => [call.commit, call.run]), [[revertTip, checks]], 'the batch ran once on the new tip: journey was not re-run there, probed again or bisected');
  assert.deepEqual([second.outcome, second.resumed, (second as { knownRed: string[] }).knownRed], ['verified', undefined, [journey]], 'the batch verifies with journey known red');
  assert.deepEqual([filed, readGateRecord(file)?.lastOutcome?.cases, readGateRecord(file)?.verified], [[`known-red:${journey}`], { journey: 'fail', smoke: 'pass' }, revertTip], 'the known red is filed no second time, and the outcome shows the cases as they came out');
});

test('e2e:pipeline-gate-known-red — through the loop the same way: a case already red on the verified commit is not re-run on the next tip, and that batch verifies', { timeout: 60_000 }, async () => {
  const yard = await gateWorld('gate-known-red-skips-rerun-loop', {
    files: { 'mainworks.json': '{"gate":{"core":["smoke","journey"]}}', 'e2e/cases/smoke.json': '{"id":"smoke","title":"Smoke","steps":[]}', 'e2e/cases/journey.json': '{"id":"journey","title":"Journey","steps":[]}' },
    change: async land => { await land.merge('gy-1', 'one.ts', 'one\n', 'GY-1: change', 'Merge GY-1: change'); return land.merge('gy-2', 'two.ts', 'two\n', 'GY-2: change', 'Merge GY-2: change'); },
  });
  const item = (key: string): Work => workFixture({ key, title: `${key} change`, description: `${key} change`, criteria: [{ id: 'AC-1', text: 'works', proofs: ['unit:works'] }], mergeLedger: null });
  const calls: { sha: string; proofs: readonly string[] }[] = [], pushes: string[] = [];
  let revertTip = '';
  const reads = yard.reads({
    trial: async (sha, _files, trialled, _base, onStep) => {
      onStep?.('install');
      if (trialled.key !== gateTrialKey) return passingTrial; // the revert's own trial
      const proofs = trialled.criteria.flatMap(criterion => criterion.proofs);
      calls.push({ sha, proofs });
      // Each run on the tip fails at another step, so no case repeats its step and the round re-runs every case (GY-5699 ends it early on a repeat).
      if (sha === yard.tip) return red(proofs, calls.length);
      if (sha === yard.verified || sha === revertTip) return red(proofs.filter(proof => proof === journey));
      return passingTrial;
    },
    push: async (sha, baseTip) => {
      try { git(yard.coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${sha}:refs/heads/main`); pushes.push(sha); return 'pushed' as const; }
      catch { return 'rejected' as const; }
    },
    createWork: async () => ({ key: 'GY-9' }),
  });
  const cycle = yard.cycle(reads);
  cycle.snapshot.work = [item('GY-1'), item('GY-2')];
  const gate = async () => { const flight = (await batchGateStep(cycle))!; await flight.gate; await flight.diagnostics; };

  await gate();
  const first = git(yard.coordinator, 'rev-parse', `${yard.tip}^1`);
  assert.deepEqual(calls, [
    { sha: yard.tip, proofs: [smoke, journey] }, { sha: yard.tip, proofs: [smoke] }, { sha: yard.tip, proofs: [journey] }, { sha: yard.verified, proofs: [smoke] }, { sha: yard.verified, proofs: [journey] }, { sha: first, proofs: [smoke] },
  ], 'the first check re-ran each case alone, probed them on the verified commit and bisected smoke to GY-2');
  let record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.reason, pushes.length], ['reverted', `reverted GY-2 for failing ${smoke}; ${journey} fails on the verified commit too`, 1]);
  assert.deepEqual(record.results[yard.verified], { [smoke]: false, [journey]: true }, 'the probe left journey red on the verified commit');
  revertTip = git(yard.origin, 'rev-parse', 'main');

  calls.length = 0;
  await gate();
  record = readGateRecord(yard.file)!;
  assert.deepEqual(calls, [{ sha: revertTip, proofs: [smoke, journey] }], 'the next check ran its batch on the revert alone: journey was not re-run, probed or bisected');
  // GY-5600: a failing case carries its failing step and output rather than a bare 'fail'; compare each case's verdict kind.
  const verdicts = Object.fromEntries(Object.entries(record.lastOutcome?.cases ?? {}).map(([id, verdict]) => [id, verdict === 'pass' ? 'pass' : 'fail']));
  assert.deepEqual([record.verified, record.lastOutcome?.outcome, verdicts, record.kept], [revertTip, 'verified', { journey: 'fail', smoke: 'pass' }, undefined], 'the batch verifies with journey known red');
  assert.equal(git(yard.origin, 'log', '-1', '--format=%s', 'main'), 'Revert "Merge GY-2: change"');
});

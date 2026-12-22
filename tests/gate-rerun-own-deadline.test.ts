import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateLimitMs, readGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { tipRevertsMerge } from '../src/merge-writer/serve-revert.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import type { Work } from '../src/model.js';
import { gateWorld, passingTrial } from './helpers/gate-world.js';
import { git } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5546: a slow first run used up the gate's one shared deadline, so the re-run of its failing
// check was cancelled for outrunning it; the gate restarted on a bigger tip and never confirmed or
// reverted the break. The re-run and each bisect probe now get the full bound from their own launch.

const minute = 60_000;
const item = (key: string): Work => workFixture({ key, title: `${key} change`, description: `${key} change`, criteria: [{ id: 'AC-1', text: 'works', proofs: ['unit:works'] }], mergeLedger: null });

test('unit:gate-rerun-own-deadline — a first run that fails a check a minute before the deadline is followed by a re-run and bisect probes that each take 30 minutes, and the gate reverts the culprit', { timeout: 60_000 }, async () => {
  const yard = await gateWorld('gate-rerun-own-deadline', { change: async land => {
    await land.merge('gy-1', 'one.ts', 'one\n', 'GY-1: change', 'Merge GY-1: change');
    await land.merge('gy-2', 'two.ts', 'two\n', 'GY-2: change', 'Merge GY-2: change');
    return land.merge('gy-3', 'three.ts', 'three\n', 'GY-3: change', 'Merge GY-3: change');
  } });
  const culprit = git(yard.coordinator, 'rev-parse', `${yard.tip}^1`);
  const checks: { commit: string; timeoutMs: number | undefined }[] = [], pushes: string[] = [];
  const broken = async (commit: string) => await yard.git(['merge-base', '--is-ancestor', culprit, commit]).then(() => true, () => false) && !await tipRevertsMerge(yard.git, commit, culprit);
  const reads = yard.reads({
    trial: async (sha, _files, trialled, _base, onStep, _timing, _heads, _share, _signal, timeout) => {
      onStep?.('install');
      if (trialled.key !== gateTrialKey) return passingTrial; // the revert's own trial
      checks.push({ commit: sha, timeoutMs: timeout });
      if (checks.length > 12) throw new Error(`the gate restarted instead of confirming the break: ${checks.length} checks ran`);
      // The first run ends a minute short of the deadline; every later run takes 30 minutes of the gate's own work.
      yard.advance(checks.length === 1 ? gateLimitMs - minute : 30 * minute);
      return await broken(sha) ? { ...passingTrial, build: 'fail' } as MergeTrialRun : passingTrial;
    },
    push: async (sha, baseTip) => {
      try { git(yard.coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${sha}:refs/heads/main`); pushes.push(sha); return 'pushed' as const; }
      catch { return 'rejected' as const; }
    },
    createWork: async () => ({ key: 'GY-9' }),
  });
  const cycle = yard.cycle(reads);
  cycle.snapshot.work = [item('GY-1'), item('GY-2'), item('GY-3')];

  const flight = (await batchGateStep(cycle))!;
  await flight.gate; await flight.diagnostics;

  const record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.reason], ['reverted', 'reverted GY-2 for failing build'], `the gate confirmed and reverted the break instead of timing out: ${JSON.stringify(record.lastOutcome)}`);
  assert.equal(checks[1]?.commit, yard.tip, 'the second check was the re-run on the tip');
  assert.ok(checks.length >= 3, `the re-run, the verified-commit probe and the bisect probes all ran: ${JSON.stringify(checks)}`);
  for (const later of checks.slice(1)) assert.ok((later.timeoutMs ?? 0) >= gateLimitMs, `each later run gets the full ${gateLimitMs / minute}-minute bound from its own launch: ${JSON.stringify(checks)}`);
  assert.equal(pushes.length, 1, 'the gate pushed its revert');
  assert.equal(git(yard.origin, 'log', '-1', '--format=%s', 'main'), 'Revert "Merge GY-2: change"');
});

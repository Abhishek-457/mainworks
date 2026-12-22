import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapGate, gateCauses, gateRecordPath, readGateRecord, runDiagnostics, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const repository = 'owner/project';

test('unit:gate-sweep-files-not-reverts — a batch whose build and smoke pass is verified at once; a test its post-verify sweep finds failing is filed, never reverted', async () => {
  const { root: checkout, head: before } = await gitRepo({ label: 'gate-sweep-files-not-reverts', origin: true, files: {
    'mainworks.json': JSON.stringify({ gate: { core: ['smoke'] } }), 'e2e/cases/smoke.json': JSON.stringify({ id: 'smoke', steps: [] }) } });
  await writeFile(join(checkout, 'app.ts'), 'export const broken = true;\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'break a test'); git(checkout, 'push', '-q', 'origin', 'HEAD:main');
  const head = git(checkout, 'rev-parse', 'HEAD'), file = gateRecordPath(checkout), now = Date.now();
  await writeGateRecord(file, { ...bootstrapGate(repository, before), diagnosticsAt: new Date(now).toISOString() });
  const trials: { files: string[]; proofs: string[] }[] = [], filed: string[] = [];
  const reads = mergeWriterReadsFixture({
    now: () => now, fetch: async () => head, holds: async () => true, gate: { root: checkout, repository },
    git: async (args, extra) => execFileSync('git', ['-C', checkout, ...args], { env: { ...env, ...extra }, encoding: 'utf8' }),
    trial: async (_commit, files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      trials.push({ files: [...files], proofs });
      return mergeTrialRunFixture({ tests: { passed: 0, failed: files.length ? ['tests/app.test.ts'] : [], files: files.length },
        e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as Partial<MergeTrialRun>);
    },
    push: async () => { throw new Error('the sweep never reverts'); },
    createWork: async (_input, key) => { filed.push(key); return { key: 'GY-90' }; },
  });
  const cycle = { state: emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as never), effects: { mergeWriter: reads } as never,
    snapshot: { work: [], now: new Date(now).toISOString() } as never, performed: [], now: () => now, log: () => {} };

  const first = await batchGateStep(cycle);
  await first!.gate; await first!.diagnostics;
  assert.deepEqual(trials, [{ files: [], proofs: ['e2e:smoke'] }], 'the verdict ran the build and smoke, no test file');
  assert.equal(readGateRecord(file)!.verified, head, 'verified, so the deploy unit serves it');

  const second = await batchGateStep(cycle);
  await second!.gate; await second!.diagnostics;
  assert.deepEqual(trials.slice(1).map(trial => trial.files), [['app.ts'], [], ['tests/app.test.ts']], 'the sweep runs the tests the change affects, then the catalog, then reruns the failing test');
  assert.deepEqual(filed, ['diagnostic:test:tests/app.test.ts'], 'the test failing twice is filed once');
  const record = readGateRecord(file)!;
  assert.equal(record.verified, head);
  assert.equal(record.swept, head);
  assert.equal(record.diagnosticFailures?.['test:tests/app.test.ts']?.commit, head);
  assert.ok(!record.merges.some(merge => merge.reverted), 'nothing is reverted');
});

test('unit:gate-sweep-wakes-lead-on-journey — a diagnostics E2E case that fails again on its rerun wakes the Lead naming the case and the verified commit; a unit test failing twice only files, and a case that passes its rerun files nothing', async () => {
  const verified = 'c'.repeat(40), filed: string[] = [], reruns: string[][] = [];
  const record = bootstrapGate(repository, verified);
  const ports = (again: string[]) => ({ now: () => Date.now(), file: async (input: { key: string }) => { filed.push(input.key); return { item: null }; },
    diagnose: async () => ({ failed: ['e2e:board', 'e2e:login', 'test:tests/unit.test.ts'], catalogMs: 1 }),
    run: async (_commit: string, checks: readonly string[]) => { reruns.push([...checks]); return again; } });
  await runDiagnostics(ports(['e2e:board', 'test:tests/unit.test.ts']), record);
  assert.deepEqual(reruns, [['e2e:board', 'e2e:login', 'test:tests/unit.test.ts']], 'every failure reruns once');
  assert.deepEqual(filed.sort(), ['diagnostic:e2e:board', 'diagnostic:test:tests/unit.test.ts'], 'only the failures that failed again are filed');
  const wakes = gateCauses(record);
  assert.deepEqual(wakes.map(cause => cause.key), ['journey:e2e:board'], 'only the case that failed again wakes the Lead');
  assert.match(wakes[0]!.detail, /e2e:board.*cccccccccccc/, 'naming the case and the verified commit');
  // The next run, where every case passes its rerun, wakes nobody.
  record.diagnosticsAt = null;
  await runDiagnostics(ports([]), record);
  assert.deepEqual(gateCauses(record), []);
});

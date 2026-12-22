// GY-4751: the daily full-suite diagnostic at 1aaa54bf86e6 ran past its 2700 s limit. Its remote shards were done in
// 90 s; the 583 files that may only run on the Lead machine got 2 lanes there, because the diagnostic's cores were cut by
// the 12 trials in flight (max(2, 24 / 12)) while its 2700 s limit stayed fixed. The diagnostic keeps the machine's cores.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { bootstrapGate, gateLimitMs, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { TrialRunRequest } from '../src/merge-writer/trial-run.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { until } from './helpers/until.js';

const repository = 'owner/project';

test('unit:full-suite-pinned — with 12 merge trials in flight on a 24-core Lead machine, the daily full-suite diagnostic launches with the whole machine under its 2700 s limit, not 2 cores', async () => {
  const { root: checkout, head } = await gitRepo({ label: 'full-suite-pinned', origin: true, files: { 'e2e/cases/smoke.json': '{}' } });
  await writeGateRecord(gateRecordPath(checkout), { ...bootstrapGate(repository, head), diagnosticsAt: '2026-12-04T14:00:00.000Z' });
  const launched: TrialRunRequest[] = [];
  const reads = mergeWriterReadsFixture({
    cores: 24,
    fetch: async () => { git(checkout, 'fetch', '-q', 'origin', 'main'); return git(checkout, 'rev-parse', 'origin/main'); },
    git: async args => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }),
    trial: async () => { throw new Error('diagnostics run detached'); },
    launchTrialRun: request => {
      launched.push(request);
      const run = mergeTrialRunFixture({ e2e: request.proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) }) as unknown as MergeTrialRun;
      return { directory: `/runs/${launched.length}`, mergeSha: request.mergeSha, trial: async () => run, detach: () => {}, cancel: () => {} };
    },
    adoptTrialRun: async () => null,
    holds: async () => true, createWork: async () => ({ key: 'GY-900' }),
    gate: { root: checkout, repository },
  });
  const state = emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as never);
  state.mergeWriter.inFlights = Array.from({ length: 12 }, (_, index) => ({ key: `GY-${index + 1}` })) as never;

  const step = await batchGateStep({ state, effects: { mergeWriter: reads } as never, snapshot: { work: [], now: new Date().toISOString() } as never, performed: [], now: Date.now, log: () => {} } as never);
  await step!.gate;
  await step!.diagnostics;
  await until(() => launched.some(request => request.changedFiles.includes('package.json')), 'the full-suite diagnostic launches');

  const suite = launched.find(request => request.changedFiles.includes('package.json'))!;
  assert.equal(suite.timeoutMs, gateLimitMs, 'the full suite keeps the fixed 2700 s limit');
  assert.equal(suite.cores ?? null, null, `the full suite runs on the whole machine, not ${suite.cores} cores of it`);
  const catalog = launched.filter(request => !request.changedFiles.length);
  assert.ok(catalog.length > 0, `the catalog lanes launched: ${JSON.stringify(launched.map(request => request.changedFiles))}`);
  assert.ok(catalog.every(request => request.cores === 2), `catalog lanes still share the machine: ${catalog.map(request => request.cores).join(', ')}`);
});

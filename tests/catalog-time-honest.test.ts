import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapGate, gateLimitMs, gateRecordPath, readGateRecord, runDiagnostics, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { TrialTimeoutError } from '../src/merge-writer/trial-log.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';

const start = Date.parse('2030-01-01T00:00:00Z'), elapsed = 90 * 60_000, short = 464_165;
const repository = 'owner/project', verified = 'a'.repeat(40);

for (const failure of ['e2e-catalog', 'e2e:broken']) test(`integration:catalog-time-honest — diagnostics ${failure} cannot replace a slow measurement with a partial time`, async () => {
  let clock = start;
  const record = { ...bootstrapGate(repository, verified), catalogMs: elapsed };
  await runDiagnostics({ now: () => clock, file: async () => ({ item: null }), diagnose: async () => {
    clock += elapsed;
    return { failed: [failure], catalogMs: short };
  } }, record);
  assert.ok(record.catalogMs >= elapsed, 'a failed or timed-out diagnostic keeps its prior measurement or records at least elapsed time');
});

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

test('e2e:catalog-time-honest — a test install persists a release check timeout and verifies its next release check with the same blocking checks', async () => {
  const base = await temporaryDirectory('catalog-time-honest');
  const { root: checkout, head: before } = await gitRepo({ root: join(base, 'install'), origin: true, files: { 'mainworks.json': '{"featureMap":[]}',
    ...Object.fromEntries(['smoke', 'unrelated'].map(id => [`e2e/cases/${id}.json`, JSON.stringify({ id, steps: [] })])) } });
  await writeFile(join(checkout, 'app.ts'), 'export const works = true;\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'change'); git(checkout, 'push', '-q', 'origin', 'HEAD:main');
  const head = git(checkout, 'rev-parse', 'HEAD'), file = gateRecordPath(checkout);
  await writeGateRecord(file, { ...bootstrapGate(repository, before), catalogMs: short, diagnosticsAt: new Date(start).toISOString() });
  let clock = start;
  const selections: string[][] = [];
  const reads = mergeWriterReadsFixture({
    now: () => clock, fetch: async () => head,
    git: async (args, extra) => execFileSync('git', ['-C', checkout, ...args], { env: { ...env, ...extra }, encoding: 'utf8' }),
    trial: async (_commit, files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      selections.push(proofs);
      assert.deepEqual(files, [], 'no test file blocks the release check');
      if (selections.length === 1) { clock += gateLimitMs; throw new TrialTimeoutError('tests', gateLimitMs, 'release check timed out'); }
      assert.equal(readGateRecord(file)!.attempt.timeouts, 1, 'the timeout is persisted before retrying');
      return mergeTrialRunFixture({ e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as MergeTrialRun);
    },
    holds: async () => true, gate: { root: checkout, repository },
  });
  const cycle = { state: emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as never), effects: { mergeWriter: reads } as never,
    snapshot: { work: [], now: new Date(clock).toISOString() } as never, performed: [], now: () => clock, log: () => {} };
  const step = await batchGateStep(cycle);
  await step!.gate; await step!.diagnostics;
  assert.deepEqual(selections, [['e2e:mainworks-feature-map'], ['e2e:mainworks-feature-map']], 'the unrelated catalog case never blocks the release check');
  const record = readGateRecord(file)!;
  assert.equal(record.verified, head);
  assert.equal(record.lastOutcome?.outcome, 'verified');
  assert.equal(record.attempt.timeouts, 0);
});

import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapGate, gateRecordPath, readGateRecord, runGate, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { TrialTimeoutError } from '../src/merge-writer/trial-log.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { gatePortsFixture, gateWorld, passingTrial } from './helpers/gate-world.js';
import type { Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';

const start = Date.parse('2030-01-01T00:00:00Z'), short = 464_165;
const repository = 'owner/project', verified = 'a'.repeat(40), tip = 'b'.repeat(40);

test('integration:release-check-timeout-recovers — after a prior timeout the next attempt runs only the build and the core cases and verifies', async () => {
  const priorTimeout = { tip, outcome: 'timeout' as const, reason: 'past 45 minutes', finishedAt: new Date(start - 60_000).toISOString() };
  for (const seeded of [
    { ...bootstrapGate(repository, verified), catalogMs: short, attempt: { recuts: 0, timeouts: 1 }, lastOutcome: priorTimeout },
    { ...bootstrapGate(repository, verified), catalogMs: short, attempt: { recuts: 0, timeouts: 1 } },
    { ...bootstrapGate(repository, verified), catalogMs: short, lastOutcome: priorTimeout },
  ]) {
    const selections: string[][] = [];
    const ports = gatePortsFixture({ now: () => start, fetch: async () => tip, files: async () => ['app.ts'], catalog: async () => ['smoke', 'unrelated'],
      run: async (_commit, checks) => { selections.push([...checks]); return []; } });
    assert.equal((await runGate(ports, seeded)).outcome, 'verified');
    assert.deepEqual(selections, [['build']], 'the next attempt runs no affected tests and no unrelated catalog case');
    assert.equal(seeded.verified, tip);
    assert.equal(seeded.attempt.timeouts, 0);
  }
});

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

test('e2e:release-check-timeout-recovers — on a running test install a release check that timed out runs only its blocking checks next and verifies a commit', async () => {
  const { root: checkout, head: before } = await gitRepo({ label: 'release-check-timeout-recovers', origin: true,
    files: { 'mainworks.json': '{"featureMap":[]}', ...Object.fromEntries(['smoke', 'unrelated'].map(id => [`e2e/cases/${id}.json`, JSON.stringify({ id, steps: [] })])) } });
  await writeFile(join(checkout, 'app.ts'), 'export const recovered = true;\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'fix release check'); git(checkout, 'push', '-q', 'origin', 'HEAD:main');
  const head = git(checkout, 'rev-parse', 'HEAD'), file = gateRecordPath(checkout);
  await writeGateRecord(file, {
    ...bootstrapGate(repository, before),
    catalogMs: short,
    diagnosticsAt: new Date(start).toISOString(),
    attempt: { recuts: 0, timeouts: 1 },
    lastOutcome: { tip: head, outcome: 'timeout', reason: 'past 45 minutes', finishedAt: new Date(start - 60_000).toISOString() },
  });
  const selections: string[][] = [];
  const reads = mergeWriterReadsFixture({ now: () => start, fetch: async () => head,
    git: async (args, extra) => execFileSync('git', ['-C', checkout, ...args], { env: { ...env, ...extra }, encoding: 'utf8' }),
    trial: async (_commit, files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      selections.push(proofs);
      assert.deepEqual(files, [], 'no test file blocks the release check');
      return mergeTrialRunFixture({ e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as MergeTrialRun);
    },
    merge: async () => { throw new Error('unused'); }, holds: async () => true,
    gate: { root: checkout, repository },
  });
  const cycle = { state: emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as never), effects: { mergeWriter: reads } as never,
    snapshot: { work: [], now: new Date(start).toISOString() } as never, performed: [], now: () => start, log: () => {} };
  const step = await batchGateStep(cycle);
  await step!.gate; await step!.diagnostics;
  assert.deepEqual(selections, [['e2e:mainworks-feature-map']], 'the retry runs only the blocking cases, not unrelated catalog cases');
  const record = readGateRecord(file)!;
  assert.equal(record.verified, head);
  assert.equal(record.lastOutcome?.outcome, 'verified');
  assert.equal(record.attempt.timeouts, 0);
});

// GY-5592: from 10:25Z on 12-09 every release check finished its batch run and re-run, ran past its
// bound at a later step and lost both, and the next check ran them again until main went 11 hours
// without a release. A run that settles no verdict now keeps its finished steps on the gate record,
// keyed by tip and verified commit; the next check on that tip starts at the first unfinished step.
test('e2e:release-check-timeout-recovers — a release check that times out after its batch run and re-run finished keeps both on the record: the next check on the same tip starts at the probe and verifies, naming what it reused', { timeout: 60_000 }, async () => {
  const journey = 'e2e:journey';
  const yard = await gateWorld('release-check-timeout-recovers', {
    files: { 'mainworks.json': '{"gate":{"core":["journey"]}}', 'e2e/cases/journey.json': '{"id":"journey","title":"Journey","steps":[]}' },
    change: async land => { await land.merge('gy-1', 'one.ts', 'one\n', 'GY-1: change', 'Merge GY-1: change'); return land.merge('gy-2', 'two.ts', 'two\n', 'GY-2: change', 'Merge GY-2: change'); },
  });
  const item = (key: string): Work => workFixture({ key, title: `${key} change`, description: `${key} change`, criteria: [{ id: 'AC-1', text: 'works', proofs: ['unit:works'] }], mergeLedger: null });
  const calls: { sha: string; proofs: readonly string[] }[] = [];
  /** The record on disk when the retry's probe began. */
  let keptBeforeRetry: unknown;
  let probes = 0;
  const reads = yard.reads({
    trial: async (sha, _files, trialled, _base, onStep) => {
      onStep?.('install');
      if (trialled.key !== gateTrialKey) throw new Error('no revert is expected');
      const proofs = trialled.criteria.flatMap(criterion => criterion.proofs);
      calls.push({ sha, proofs });
      // journey is red on the tip; the first probe on the verified commit outruns the bound, and each later one finds it red there.
      if (sha !== yard.verified) return { ...passingTrial, e2e: [{ proof: journey, case: 'journey', executed: 1, failed: 1, failingStep: 'step 1 journey: exit 1' }] } as MergeTrialRun;
      if (++probes === 1) throw new TrialTimeoutError('tests', 45 * 60_000, '');
      keptBeforeRetry = readGateRecord(yard.file)?.kept;
      return { ...passingTrial, e2e: [{ proof: journey, case: 'journey', executed: 1, failed: 1, failingStep: 'step 1 journey: exit 1' }] } as MergeTrialRun;
    },
  });
  const cycle = yard.cycle(reads);
  cycle.snapshot.work = [item('GY-1'), item('GY-2')];
  const flight = (await batchGateStep(cycle))!;
  await flight.gate; await flight.diagnostics;

  assert.deepEqual(calls, [[yard.tip], [yard.tip], [yard.verified], [yard.verified]].map(([sha]) => ({ sha, proofs: [journey] })),
    'the batch run and the re-run finished on the tip, the probe ran past the bound, and the retry ran the probe alone');
  assert.deepEqual(keptBeforeRetry, { tip: yard.tip, verified: yard.verified, results: { [`${yard.tip} build ${journey}`]: [journey], [`${yard.tip} ${journey}`]: [journey] },
    failures: { journey: { step: null, reason: 'step 1 journey: exit 1', output: [] } } },
    'the record on disk held the finished steps, keyed by tip and verified commit, and the failing case\'s detail (GY-5600), when the retry began');
  const record = readGateRecord(yard.file)!;
  const reused = 'reused the batch run and the re-run from the previous check';
  assert.deepEqual([record.verified, record.lastOutcome?.outcome, record.lastOutcome?.reason, record.kept, record.inFlight], [yard.tip, 'verified', reused, undefined, null], 'the retry verified the tip, named what it reused, and ended the kept steps');
  assert.deepEqual(Object.values(cycle.state.actions).map(action => action.detail), [`Batch gate on ${yard.tip.slice(0, 12)}: verified: ${reused}`], 'the loop said what the check came to');
});

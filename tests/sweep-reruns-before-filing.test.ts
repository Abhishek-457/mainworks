import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapGate, gateRecordPath, readGateRecord, runDiagnostics, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep, batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { flowNumbers } from '../src/flow-numbers.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { TrialRunHandle, TrialRunRequest } from '../src/merge-writer/trial-run.js';
import type { FlakeBurstMachine } from '../src/model/flake-burst.js';
import { gateCells } from '../src/test-matrix.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5101: the post-verify sweep reruns a failing case once before filing; a pass on the rerun is a flake that files nothing
// and persists in main-gate.json for flowNumbers; a second failure files one item naming the host that ran the case and its
// load during both runs; two cases failing on one assertion share one item; and detached reruns never adopt the first run's lane.

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const repository = 'owner/project';
const verified = 'b'.repeat(40), swept = 'a'.repeat(40);
const cases = ['flaky', 'broken', 'login', 'board'];
const failures: Record<string, string> = { broken: 'step 1 open the page: expected 200, received 500', login: 'step 2 sign in: locator.click: Timeout 30000ms exceeded', board: 'step 2 sign in: locator.click: Timeout 30000ms exceeded' };

test('unit:sweep-reruns-before-filing — a sweep case that passes its rerun files nothing and counts as a flake; one failing twice files once naming the host and its load in both runs; two failing on one assertion share one item', async () => {
  const filed: { key: string; title: string; description: string }[] = [], ran: string[][] = [];
  let machineReading: FlakeBurstMachine[] = [{ host: 'builder-7', local: true, away: false, cores: 24, busy: 88.4 }];
  const reads = mergeWriterReadsFixture({
    now: () => Date.parse('2026-12-06T13:40:00Z'), fetch: async () => verified, // main has not moved, so a pass on the rerun is a flake (GY-5325)
    machines: () => machineReading,
    git: async args => args[0] === 'ls-tree' ? cases.map(id => `${id}.json`).join('\n') : '',
    trial: async (_commit, _files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (!proofs.length) return mergeTrialRunFixture(); // the sweep's affected tests pass
      ran.push(proofs);
      if (ran.length === 2) machineReading = [{ host: 'builder-7', local: true, away: false, cores: 24, busy: 61.2 }];
      // The first run fails every case; the rerun fails all but `flaky`.
      const failing = (id: string) => id in failures || (id === 'flaky' && ran.length === 1);
      return mergeTrialRunFixture({ e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: failing(proof.slice(4)) ? 1 : 0,
        ...(failing(proof.slice(4)) ? { failingStep: failures[proof.slice(4)] ?? 'step 1 load: net::ERR_TIMED_OUT' } : {}) })) } as unknown as Partial<MergeTrialRun>);
    },
    createWork: async (input, key) => { filed.push({ key, title: input.title, description: input.description }); return { key: `GY-${filed.length}` }; },
  });
  const record = { ...bootstrapGate(repository, verified), swept, diagnosticsAt: new Date(reads.now()).toISOString() };

  const failed = await runDiagnostics(batchGatePorts({ ...reads, git: reads.git! }, []), record);

  assert.deepEqual(ran.map(proofs => proofs.length), [4, 4], 'the catalog ran, then its four failing cases reran once');
  assert.deepEqual(failed?.sort(), ['e2e:board', 'e2e:broken', 'e2e:login'], 'only the cases that failed twice are failures');
  assert.ok(!filed.some(entry => entry.description.includes('e2e:flaky')), 'the case that passed its rerun files nothing');
  assert.deepEqual(record.flakes?.map(flake => flake.file), ['e2e:flaky'], 'it is recorded as a flake');
  assert.deepEqual(flowNumbers([], 6, reads.now() + 1, record.flakes).flakyChecks.map(check => check.check), ['e2e:flaky'], 'and counted as one in the flow numbers');

  assert.equal(filed.length, 2, 'one item for the case failing twice, one for the two sharing an assertion');
  const broken = filed.find(entry => entry.key === 'diagnostic:e2e:broken');
  assert.ok(broken, 'the case failing twice files its own item');
  assert.match(broken.description, /builder-7/, 'naming the host');
  assert.match(broken.description, /88\.4 on 24 cores during the first run and 61\.2 during the rerun/, 'and its load average during both runs');
  const shared = filed.find(entry => entry !== broken)!;
  assert.match(shared.description, /e2e:login/);
  assert.match(shared.description, /e2e:board/);
  assert.match(shared.description, /locator\.click: Timeout 30000ms exceeded/, 'naming the assertion they share');
  assert.match(shared.description, /builder-7.*88\.4.*61\.2/s, 'and the host load');
  // The Tests page matrix links both shared-assertion cases to the shared item.
  const matrix = gateCells(record, 'login', true, new Map([['GY-2', 'id-2']]));
  assert.deepEqual(matrix.nightly?.link, { item: 'id-2', key: 'GY-2' }, 'Nightly cell links to the shared-assertion item');
});

test('unit:sweep-reruns-before-filing — production batchGateStep persists sweep flakes to main-gate.json across gate checkpoints, and detached reruns never adopt the first run lane', async () => {
  const { root: checkout, head: before } = await gitRepo({ label: 'sweep-detached-rerun', origin: true, files: {
    'mainworks.json': JSON.stringify({ gate: { core: [] } }),
    'e2e/cases/flaky.json': JSON.stringify({ id: 'flaky', steps: [] }),
    'tests/flaky.test.ts': 'export const ok = true;\n',
  } });
  // Diff is ONLY tests/flaky.test.ts, so the suite lane's input equals the rerun's input; catalog has ONLY e2e:flaky, so the catalog lane's input equals the rerun's input.
  await writeFile(join(checkout, 'tests/flaky.test.ts'), 'export const ok = false;\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'touch flaky test'); git(checkout, 'push', '-q', 'origin', 'HEAD:main');
  const head = git(checkout, 'rev-parse', 'HEAD'), file = gateRecordPath(checkout), now = Date.parse('2026-12-06T13:40:00Z');
  await writeGateRecord(file, { ...bootstrapGate(repository, head), swept: before, diagnosticsAt: new Date(now).toISOString() });

  const launches: TrialRunRequest[] = [], finished = new Map<string, MergeTrialRun>(), filed: string[] = [];
  let dirIndex = 0, phase: 'suite-only' | 'catalog-only' = 'suite-only';
  const runFor = (request: TrialRunRequest): MergeTrialRun => {
    if (phase === 'suite-only') {
      // Suite lane (changedFiles=['tests/flaky.test.ts'], e2eProofs=[]) fails first; rerun has the EXACT same input and passes.
      if (request.changedFiles.length && !request.e2eProofs.length) {
        const firstSuite = launches.filter(entry => entry.changedFiles.length > 0 && !entry.e2eProofs.length).length === 1;
        return mergeTrialRunFixture({ tests: { passed: firstSuite ? 0 : 1, failed: firstSuite ? ['tests/flaky.test.ts'] : [], files: 1 } });
      }
      return mergeTrialRunFixture({ e2e: request.e2eProofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as Partial<MergeTrialRun>);
    }
    // phase === 'catalog-only': suite passes; catalog lane (changedFiles=[], e2eProofs=['e2e:flaky']) fails first; rerun has the EXACT same input and passes.
    if (request.e2eProofs.length && !request.changedFiles.length) {
      const firstCatalog = launches.filter(entry => entry.e2eProofs.length > 0 && !entry.changedFiles.length && entry.head === request.head).length === 1;
      return mergeTrialRunFixture({ e2e: [{ proof: 'e2e:flaky', case: 'flaky', executed: 1, failed: firstCatalog ? 1 : 0, ...(firstCatalog ? { failingStep: 'step 1: timeout' } : {}) }] } as unknown as Partial<MergeTrialRun>);
    }
    return mergeTrialRunFixture();
  };
  const makeHandle = (directory: string, mergeSha: string, result: MergeTrialRun): TrialRunHandle => ({
    directory, mergeSha, trial: async () => result, detach: () => {}, cancel: () => {},
  });
  const reads = mergeWriterReadsFixture({
    now: () => now, fetch: async () => head, holds: async () => true, gate: { root: checkout, repository },
    git: async (args, extra) => execFileSync('git', ['-C', checkout, ...args], { env: { ...env, ...extra }, encoding: 'utf8' }),
    launchTrialRun: request => {
      const index = ++dirIndex, directory = join(checkout, '.mainworks', 'trial-runs', `run-${index}`);
      launches.push(request);
      const result = runFor(request);
      finished.set(directory, result);
      void mkdir(directory, { recursive: true });
      return makeHandle(directory, request.mergeSha, result);
    },
    adoptTrialRun: async ref => {
      // Mirrors src/merge-writer/trial-run.ts:177-184: a recorded finished run answers its verdict immediately.
      const result = finished.get(ref.directory);
      return result ? makeHandle(ref.directory, ref.mergeSha, result) : null;
    },
    createWork: async (_input, key) => { filed.push(key); return { key: `GY-${filed.length}` }; },
  });
  const cycle = { state: emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as never), effects: { mergeWriter: reads } as never,
    snapshot: { work: [], now: new Date(now).toISOString() } as never, performed: [], now: () => now, log: () => {} };

  const step = await batchGateStep(cycle);
  await step!.gate; await step!.diagnostics;

  // Suite lane failed, catalog passed, then a NEW detached trial ran the suite rerun despite identical [proofs, files, e2e].
  assert.equal(launches.length, 3, 'suite lane, catalog lane, and a fresh detached suite rerun all launched');
  assert.deepEqual(filed, [], 'the flaky test passed on its rerun and filed nothing');
  const persisted = readGateRecord(file)!;
  assert.deepEqual(persisted.flakes?.map(flake => flake.file), ['tests/flaky.test.ts'], 'suite flake is persisted to main-gate.json');
  assert.deepEqual(flowNumbers([], 6, now + 1, persisted.flakes).flakyChecks.map(check => check.check), ['tests/flaky.test.ts'], 'flowNumbers counts persisted sweep flakes');

  // Verify a new commit (gate checkpoint must keep the persisted sweep flake), then sweep it with a catalog-only collision.
  await writeFile(join(checkout, 'app.ts'), 'export const next = 1;\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'next commit'); git(checkout, 'push', '-q', 'origin', 'HEAD:main');
  const head2 = git(checkout, 'rev-parse', 'HEAD');
  reads.fetch = async () => head2;
  phase = 'catalog-only';
  const beforeSecond = launches.length;
  const second = await batchGateStep(cycle);
  await second!.gate; await second!.diagnostics;
  assert.deepEqual(readGateRecord(file)!.flakes?.map(flake => flake.file), ['tests/flaky.test.ts'], 'gate checkpoint preserves persisted sweep flakes');

  const third = await batchGateStep(cycle);
  await third!.gate; await third!.diagnostics;
  assert.equal(launches.length - beforeSecond, 4, 'gate check, suite lane, catalog lane, and a fresh detached catalog rerun all launched');
  assert.deepEqual(filed, [], 'the flaky catalog case passed on its rerun and filed nothing');
  const afterBoth = readGateRecord(file)!;
  assert.deepEqual(afterBoth.journeysRed, [], 'the flaky E2E case did not wake the Lead');
  assert.deepEqual(afterBoth.flakes?.map(flake => flake.file).sort(), ['e2e:flaky', 'tests/flaky.test.ts'], 'both sweep flakes are persisted to main-gate.json');
  assert.deepEqual(flowNumbers([], 6, now + 1, afterBoth.flakes).flakyChecks.map(check => check.check).sort(), ['e2e:flaky', 'tests/flaky.test.ts'], 'flowNumbers counts both persisted sweep flakes');
});

test('unit:sweep-reruns-before-filing — remote test machine cases name the machine that ran each run and its load, and an aborted rerun says so', async () => {
  const filed: { key: string; description: string }[] = [];
  let readings: FlakeBurstMachine[] = [
    { host: 'coordinator', local: true, away: false, cores: 24, busy: 2.1 },
    { host: 'gy-compute@test-box-1:2222', away: false, cores: 16, busy: 42.0 },
    { host: 'gy-compute@test-box-2:2222', away: false, cores: 32, busy: 18.5 },
  ];
  const reads = mergeWriterReadsFixture({
    now: () => Date.parse('2026-12-06T13:40:00Z'),
    machines: () => readings,
    git: async args => {
      if (args[0] === 'ls-tree' && args[1] === '--name-only') return 'same-remote.json\nmigrated.json\n';
      if (args[0] === 'show' && args[1]?.endsWith('.json')) return JSON.stringify({ id: 'x', steps: [] });
      return '';
    },
    gate: {
      root: '/tmp/unused', repository,
      catalogHosts: async () => ({
        hosts: [{ name: 'gy-compute@test-box-1:2222', away: false, cores: 16, busy: 42.0, steal: 0, celsius: 60, limit: 85 }],
        run: async (_host, _index, group) => group.map(proof => ({
          proof, case: proof.slice(4), executed: 1, failed: 1, host: 'test-box-1',
          failingStep: `step 1 on ${proof}: timeout`,
        })),
        close: async () => {},
      }),
    },
    trial: async (_commit, _files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (!proofs.length) return mergeTrialRunFixture();
      // Rerun: test-box-1 load dropped to 31.0; migrated ran on test-box-2 at load 18.5.
      readings = [
        { host: 'coordinator', local: true, away: false, cores: 24, busy: 1.5 },
        { host: 'gy-compute@test-box-1:2222', away: false, cores: 16, busy: 31.0 },
        { host: 'gy-compute@test-box-2:2222', away: false, cores: 32, busy: 18.5 },
      ];
      return mergeTrialRunFixture({ e2e: proofs.map(proof => ({
        proof, case: proof.slice(4), executed: 1, failed: 1,
        host: proof === 'e2e:migrated' ? 'test-box-2' : 'test-box-1',
        failingStep: `step 1 on ${proof}: timeout`,
      })) } as unknown as Partial<MergeTrialRun>);
    },
    createWork: async (input, key) => { filed.push({ key, description: input.description }); return { key: `GY-${filed.length}` }; },
  });
  const record = { ...bootstrapGate(repository, verified), swept, diagnosticsAt: new Date(reads.now()).toISOString() };
  await runDiagnostics(batchGatePorts({ ...reads, git: reads.git! }, []), record);

  const same = filed.find(entry => entry.key === 'diagnostic:e2e:same-remote');
  assert.ok(same);
  assert.match(same.description, /test-box-1 at load 42\.0 on 16 cores during the first run and 31\.0 during the rerun/, 'same remote host names its load in both runs');
  assert.doesNotMatch(same.description, /coordinator/, 'never blames the coordinator');

  const migrated = filed.find(entry => entry.key === 'diagnostic:e2e:migrated');
  assert.ok(migrated);
  assert.match(migrated.description, /test-box-1 at load 42\.0 on 16 cores during the first run and on test-box-2 at load 18\.5 on 32 cores during the rerun/, 'different rerun host names both hosts and their loads');

  // When the rerun throws, the filing says the rerun did not complete instead of claiming a rerun load.
  const thrownFiled: { key: string; description: string }[] = [];
  const thrownRecord = { ...bootstrapGate(repository, verified), swept, diagnosticsAt: new Date(reads.now()).toISOString() };
  await runDiagnostics({
    now: () => reads.now(),
    machines: () => [{ host: 'gy-compute@test-box-1:2222', away: false, cores: 16, busy: 42.0 }],
    file: async input => { thrownFiled.push({ key: input.key, description: input.description }); return { item: 'GY-99' }; },
    diagnose: async () => ({ failed: ['e2e:broken'], catalogMs: 1, loads: { 'e2e:broken': { host: 'test-box-1', cores: 16, load: 42.0 } } }),
    run: async () => { throw new Error('container vanished'); },
  }, thrownRecord);
  assert.match(thrownFiled[0]!.description, /test-box-1 at load 42\.0 on 16 cores during the first run; the rerun did not complete/);
});

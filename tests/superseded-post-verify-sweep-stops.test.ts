// GY-5448: a post-verify sweep whose commit is no longer the newest verified commit stops within one loop cycle; the next
// sweep covers the change since the last fully swept commit, a failure the stopped sweep already confirmed is still filed,
// and the daily full run is never stopped by a newer verification.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { TrialCancelledError } from '../src/merge-writer/trial-log.js';
import type { TrialRunHandle, TrialRunRequest } from '../src/merge-writer/trial-run.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { until } from './helpers/until.js';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const repository = 'owner/project';
const now = Date.parse('2026-12-08T16:19:00Z');

/** A commit on origin/main touching `files`. */
async function commit(checkout: string, files: Record<string, string>, subject: string) {
  for (const [path, body] of Object.entries(files)) await writeFile(join(checkout, path), body);
  git(checkout, 'add', ...Object.keys(files)); git(checkout, 'commit', '-qm', subject); git(checkout, 'push', '-q', 'origin', 'HEAD:main');
  return git(checkout, 'rev-parse', 'HEAD');
}

/** The loop's world: detached trial runs that answer at once, or stay running until they are finished or cancelled (as trial-run.ts's watcher does on abort). */
function world(checkout: string, answer: (request: TrialRunRequest) => MergeTrialRun | null) {
  const launches: { request: TrialRunRequest; directory: string; cancelled: boolean; finish?: (run: MergeTrialRun) => void }[] = [];
  const results = new Map<string, MergeTrialRun>(), filed: { key: string; description: string }[] = [];
  const reads = mergeWriterReadsFixture({
    now: () => now, holds: async () => true, gate: { root: checkout, repository },
    fetch: async () => { git(checkout, 'fetch', '-q', 'origin', 'main'); return git(checkout, 'rev-parse', 'origin/main'); },
    git: async (args, extra) => execFileSync('git', ['-C', checkout, ...args], { env: { ...env, ...extra }, encoding: 'utf8' }),
    launchTrialRun: request => {
      const launch: (typeof launches)[number] = { request, directory: join(checkout, '.mainworks', 'trial-runs', `run-${launches.length + 1}`), cancelled: false };
      launches.push(launch);
      const answered = answer(request);
      if (answered) results.set(launch.directory, answered);
      const handle: TrialRunHandle = {
        directory: launch.directory, mergeSha: request.mergeSha, detach: () => {}, cancel: () => { launch.cancelled = true; },
        trial: (_onStep, _onTiming, signal) => answered ? Promise.resolve(answered) : new Promise<MergeTrialRun>((resolve, reject) => {
          launch.finish = resolve;
          const abort = () => { launch.cancelled = true; reject(new TrialCancelledError(String(signal!.reason))); };
          if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
        }),
      };
      return handle;
    },
    adoptTrialRun: async ref => {
      const result = results.get(ref.directory);
      return result ? { directory: ref.directory, mergeSha: ref.mergeSha, trial: async () => result, detach: () => {}, cancel: () => {} } : null;
    },
    createWork: async (input, key) => { filed.push({ key, description: input.description }); return { key: `GY-${filed.length}` }; },
  });
  const cycle = { state: emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as never), effects: { mergeWriter: reads } as never,
    snapshot: { work: [], now: new Date(now).toISOString() } as never, performed: [], now: () => now, log: () => {} };
  return { launches, filed, step: () => batchGateStep(cycle) };
}

async function repo(label: string) {
  const { root: checkout, head: swept } = await gitRepo({ label, origin: true, files: {
    'mainworks.json': JSON.stringify({ gate: { core: [] } }),
    'e2e/cases/smoke.json': JSON.stringify({ id: 'smoke', steps: [] }),
    'tests/a.test.ts': 'export const ok = true;\n',
  } });
  return { checkout, swept, file: gateRecordPath(checkout) };
}

/** What the gate's checkpoint writes when it verifies `tip`, once the loop has recorded the running lane (its own write). */
async function verify(file: string, tip: string, running: string) {
  await until(() => readGateRecord(file)?.diagnosticsTrials?.some(lane => lane.directory === running), 'the loop records the running lane');
  await writeGateRecord(file, { ...readGateRecord(file)!, verified: tip, verifiedAt: new Date(now).toISOString() });
}

const catalogLane = (request: TrialRunRequest) => request.e2eProofs.length > 0 && !request.changedFiles.length;
const passing = (request: TrialRunRequest) => mergeTrialRunFixture({ e2e: request.e2eProofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as Partial<MergeTrialRun>);

test('unit:superseded-post-verify-sweep-stops — a newer verified commit stops the sweep of an older one within one loop cycle; the next sweep covers both changes and the failure the stopped sweep confirmed is filed', async () => {
  const { checkout, swept, file } = await repo('superseded-sweep');
  const a = await commit(checkout, { 'a.ts': 'export const a = 1;\n', 'tests/a.test.ts': 'export const ok = false;\n' }, 'A');
  await writeGateRecord(file, { ...bootstrapGate(repository, a), swept, diagnosticsAt: new Date(now).toISOString() });
  let b = '';
  // A's suite lane fails tests/a.test.ts, which fails again on its rerun; A's catalog lane keeps running; everything on B passes.
  const line = world(checkout, request => {
    if (request.head === a && catalogLane(request)) return null;
    if (request.changedFiles.includes('tests/a.test.ts') && !request.changedFiles.includes('b.ts'))
      return mergeTrialRunFixture({ tests: { passed: 0, failed: ['tests/a.test.ts'], files: 1 } } as unknown as Partial<MergeTrialRun>);
    return passing(request);
  });

  const first = await line.step();
  await first!.gate;
  const sweepA = await until(() => line.launches.find(launch => launch.request.head === a && catalogLane(launch.request)), "A's sweep reaches its catalog lane");

  b = await commit(checkout, { 'b.ts': 'export const b = 1;\n' }, 'B');
  await verify(file, b, sweepA.directory);
  const second = await line.step();
  await second!.gate;
  await until(() => sweepA.cancelled, "the next loop cycle stops A's sweep run", 2_000);
  await first!.diagnostics;

  assert.ok(line.filed.some(entry => entry.key === 'diagnostic:test:tests/a.test.ts'), 'the failure A\'s sweep confirmed before it stopped is still filed');
  const stopped = readGateRecord(file)!;
  assert.equal(stopped.swept, swept, 'a stopped sweep leaves the last fully swept commit');
  assert.equal(stopped.diagnosticFailures?.['test:tests/a.test.ts']?.commit, a);

  const third = await line.step();
  await third!.gate; await third!.diagnostics;
  const suiteB = line.launches.find(launch => launch.request.head === b && launch.request.changedFiles.includes('b.ts'));
  assert.ok(suiteB, 'B is swept');
  assert.deepEqual(suiteB.request.changedFiles.sort(), ['a.ts', 'b.ts', 'tests/a.test.ts'], "B's sweep covers the change since the last fully swept commit, A's included");
  assert.equal(readGateRecord(file)!.swept, b, 'B is the last swept commit');
  assert.ok(!line.launches.some(launch => launch.request.head === b && launch.cancelled), "B's sweep ran to the end");
});

test('unit:superseded-post-verify-sweep-stops — the daily full run is never stopped by a newer verification', async () => {
  const { checkout, file } = await repo('superseded-daily');
  const a = await commit(checkout, { 'a.ts': 'export const a = 1;\n' }, 'A');
  await writeGateRecord(file, { ...bootstrapGate(repository, a), diagnosticsAt: '2026-12-07T00:00:00.000Z' });
  const line = world(checkout, request => request.head === a && request.changedFiles.includes('package.json') ? null : passing(request));

  const first = await line.step();
  await first!.gate;
  const daily = await until(() => line.launches.find(launch => launch.request.head === a && launch.request.changedFiles.includes('package.json')), 'the daily full run starts');

  await verify(file, await commit(checkout, { 'b.ts': 'export const b = 1;\n' }, 'B'), daily.directory);
  const second = await line.step();
  await second!.gate;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(daily.cancelled, false, 'a newer verification leaves the daily full run running');

  daily.finish!(mergeTrialRunFixture());
  await first!.diagnostics;
  const record = readGateRecord(file)!;
  assert.equal(record.diagnosticsRun?.outcome, 'passed', 'the daily full run ran to the end');
  assert.equal(record.swept, a);
});

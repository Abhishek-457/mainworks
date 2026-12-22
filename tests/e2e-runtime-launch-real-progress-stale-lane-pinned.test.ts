import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { adoptTrialRun as recorded, trialRunFiles, trialRunsDirectory, type TrialRunHandle, type TrialRunRequest, type TrialRunSpec } from '../src/merge-writer/trial-run.js';
import { runFiles } from '../src/runner/pi.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { until } from './helpers/until.js';

// GY-5099: the post-verify sweep of e430ebf filed e2e:runtime-launch-real-progress with the output of a
// lane run cut from 849e326, a commit that predates GY-5064's fix (its stack trace names line 173 of
// tests/runtime-screens.test.ts, where that commit held the assertion), although the case passed on
// e430ebf's own rerun. A sweep adopts each catalog lane's recorded run across verified commits
// (GY-3811, GY-3974), and adoptDiagnosticsTrial took the recorded run whatever its verdict: one that
// had already failed on an earlier commit answered at once from its recorded verdict, so a failure the
// newer commit never had was filed against it, under a fix that had already landed. A recorded run of
// another commit now stands in only while it is still going or when it passed; one that failed here
// runs afresh on the commit it diagnoses.

const repository = 'owner/project';
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } as NodeJS.ProcessEnv;
/** The catalog lane's own run at `head`: its one case, and no affected test files. */
const laneAt = (run: Pick<TrialRunRequest, 'head' | 'changedFiles' | 'e2eProofs'>, head: string) => run.head === head && !run.changedFiles.length && JSON.stringify(run.e2eProofs) === '["e2e:smoke"]';
const affectedAt = (run: Pick<TrialRunRequest, 'head' | 'changedFiles'>, head: string) => run.head === head && run.changedFiles.length > 0;
/** How long each wait on the loops may take: a loaded trial container starts its git processes slowly. */
const waitMs = 60_000;
const passing = () => mergeTrialRunFixture() as unknown as MergeTrialRun;
/** The catalog lane's verdict on the earlier commit: its one case failed there. */
const failing = () => mergeTrialRunFixture({ e2e: [{ proof: 'e2e:smoke', case: 'smoke', executed: 1, failed: 1, failingStep: 'step 1 smoke: the case failed on the earlier commit' }] }) as unknown as MergeTrialRun;

/** A checkout whose catalog holds one case, verified one commit past the commit its last sweep covered; its diagnostics ran an hour ago, so what is due is a sweep. */
async function fixture(label: string) {
  const { root: checkout, head: swept } = await gitRepo({ label, origin: true, files: { 'README.md': 'base\n', '.gitignore': '.mainworks\n' } });
  mkdirSync(join(checkout, 'e2e', 'cases'), { recursive: true });
  writeFileSync(join(checkout, 'e2e', 'cases', 'smoke.json'), '{}\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-q', '-m', 'the earlier verified commit'); git(checkout, 'push', '-q', 'origin', 'main');
  const earlier = git(checkout, 'rev-parse', 'HEAD');
  await writeGateRecord(gateRecordPath(checkout), { ...bootstrapGate(repository, earlier), diagnosticsAt: new Date(Date.now() - 3_600_000).toISOString(), swept });
  return { checkout, earlier };
}

type Watcher = { loop: number; resolve: (run: MergeTrialRun) => void };
type Run = { request: TrialRunRequest; verdict: MergeTrialRun | null; waiting: Watcher[] };

/**
 * Detached trial runs as the loops see them. A launch writes a real run directory under the
 * checkout's trial runs; a run reaches its verdict when the test ends it, which writes the verdict
 * and exit files a later loop's adoption reads. A loop that restarted never hears a verdict, as a
 * deploy's restart leaves its flight uncollected.
 */
function world(checkout: string) {
  const runs = new Map<string, Run>();
  const launched: TrialRunRequest[] = [], adopted: string[] = [], filed: string[] = [];
  let live = 0;
  const silent = () => new Promise<MergeTrialRun>(() => {});
  /** What loop `id` sees of `run`: its verdict once it ended, a wait for it, or nothing once that loop restarted. */
  const watch = (id: number, run: Run): Promise<MergeTrialRun> => live !== id ? silent() : run.verdict ? Promise.resolve(run.verdict) : new Promise<MergeTrialRun>(resolve => run.waiting.push({ loop: id, resolve }));
  const reads = (id: number) => mergeWriterReadsFixture({
    fetch: async () => { git(checkout, 'fetch', '-q', 'origin', 'main'); return git(checkout, 'rev-parse', 'origin/main'); },
    git: async (args, extra) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', env: { ...env, ...extra } }),
    launchTrialRun: request => {
      const directory = join(trialRunsDirectory(checkout), `diagnostics-${runs.size + 1}`);
      const spec: TrialRunSpec = { version: 1, ...request, root: checkout, base: checkout, hidden: [], startedAt: new Date().toISOString() };
      mkdirSync(directory, { recursive: true });
      writeFileSync(trialRunFiles(directory).spec, `${JSON.stringify(spec)}\n`);
      const run: Run = { request, verdict: null, waiting: [] };
      runs.set(directory, run);
      launched.push(request);
      const handle: TrialRunHandle = { directory, mergeSha: request.mergeSha, trial: () => watch(id, run), detach: () => {}, cancel: () => {} };
      return handle;
    },
    // The real adoption over the real run directories; a loop that restarted stops watching what it adopted.
    adoptTrialRun: async ref => {
      const handle = await recorded(ref);
      if (!handle) return null;
      adopted.push(ref.directory);
      return live === id ? handle : { ...handle, trial: silent };
    },
    holds: async () => true, createWork: async item => { filed.push(item.title); return { key: 'GY-900' }; },
    gate: { root: checkout, repository },
  });
  const loop = () => {
    const id = ++live;
    return { state: emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as never), effects: { mergeWriter: reads(id) } as never, snapshot: { work: [], now: new Date().toISOString() } as never, performed: [], now: Date.now, log: () => {} };
  };
  /** The first run directory whose request `predicate` accepts. */
  const launchedRun = (predicate: (run: TrialRunRequest) => boolean, what: string) => until(() => [...runs].find(([, run]) => predicate(run.request))?.[0], what, waitMs);
  /** The run's own process ends with `verdict`: its verdict and exit are on disk for the next loop, and the loop still watching it collects it. */
  const end = (directory: string, verdict: MergeTrialRun) => {
    const run = runs.get(directory)!;
    writeFileSync(trialRunFiles(directory).result, JSON.stringify({ ok: true, run: verdict }));
    writeFileSync(runFiles(directory).exit, '0\n');
    run.verdict = verdict;
    for (const watcher of run.waiting.splice(0)) if (watcher.loop === live) watcher.resolve(verdict);
  };
  return { launched, adopted, filed, loop, launchedRun, end };
}

type Line = ReturnType<typeof world>;

/** The first loop's sweep of `earlier`, up to its catalog lane: the affected tests end passing, and the lane's run is launched and rides the record. */
async function sweepToLane(line: Line, checkout: string, earlier: string) {
  const first = await batchGateStep(line.loop());
  await first!.gate;
  line.end(await line.launchedRun(run => affectedAt(run, earlier), 'the sweep launches its affected tests'), passing());
  const laneDirectory = await line.launchedRun(run => laneAt(run, earlier), 'the sweep launches the catalog lane');
  await until(() => readGateRecord(gateRecordPath(checkout))!.diagnosticsTrials?.some(run => run.directory === laneDirectory), 'the lane rides the record', waitMs);
  return laneDirectory;
}

/** A newer commit lands on main and is verified, and the loop restarts, as a deploy does; the second sweep runs up to its catalog lane once `restart` ends the runs it waits for. */
async function restart(line: Line, checkout: string, restart: (newer: string) => Promise<void>) {
  writeFileSync(join(checkout, 'a merge lands.txt'), 'a merge lands\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-q', '-m', 'a merge lands'); git(checkout, 'push', '-q', 'origin', 'HEAD:main');
  const newer = git(checkout, 'rev-parse', 'HEAD');
  const record = readGateRecord(gateRecordPath(checkout))!;
  await writeGateRecord(gateRecordPath(checkout), { ...record, verified: newer, verifiedAt: new Date().toISOString() });
  const second = await batchGateStep(line.loop());
  await second!.gate;
  await restart(newer);
  line.end(await line.launchedRun(run => affectedAt(run, newer), 'the newer sweep launches its affected tests'), passing());
  return { newer, second };
}

test('unit:e2e-runtime-launch-real-progress-pinned — a sweep never adopts a catalog lane that already failed on an earlier verified commit: the lane runs afresh on the commit it diagnoses', async () => {
  const { checkout, earlier } = await fixture('runtime-launch-failed-lane');
  const line = world(checkout);
  const failed = await sweepToLane(line, checkout, earlier);

  // The lane's run finishes while the loop restarts, with the earlier commit's failure.
  const { newer, second } = await restart(line, checkout, async () => { line.end(failed, failing()); });

  // The lane's turn: it runs afresh on the newer commit; the run that failed on the earlier one is not adopted.
  await until(() => line.adopted.includes(failed) || line.launched.some(run => laneAt(run, newer)), 'the newer sweep takes the catalog lane', waitMs);
  assert.equal(line.adopted.includes(failed), false, `the lane's run failed on ${earlier.slice(0, 12)}: that verdict is that commit's, and adopting it files the earlier commit's failure against the newer one`);
  assert.ok(line.launched.some(run => laneAt(run, newer)), 'the catalog lane runs afresh on the commit the sweep diagnoses');
  line.end(await line.launchedRun(run => laneAt(run, newer), 'the fresh catalog lane is launched'), passing());
  await second!.diagnostics;

  const record = readGateRecord(gateRecordPath(checkout))!;
  assert.deepEqual(line.filed, [], 'nothing is filed against the newer commit for the earlier commit\'s failure');
  assert.equal(record.diagnosticFailures?.['e2e:smoke'], undefined, 'the newer commit carries no failure of the case it passed');
});

test('unit:e2e-runtime-launch-real-progress-pinned — a catalog lane that already passed on an earlier verified commit is still adopted for the newer one, and is not run again', async () => {
  const { checkout, earlier } = await fixture('runtime-launch-passed-lane');
  const line = world(checkout);
  const passed = await sweepToLane(line, checkout, earlier);

  // The same restart, with the lane's run finishing on a pass.
  const { newer, second } = await restart(line, checkout, async () => { line.end(passed, passing()); });
  await until(() => line.adopted.includes(passed) || line.launched.some(run => laneAt(run, newer)), 'the newer sweep takes the catalog lane', waitMs);
  // Should the sweep have run the lane again, let that run end, so the sweep finishes and the assertions alone decide.
  if (line.launched.some(run => laneAt(run, newer))) line.end((await line.launchedRun(run => laneAt(run, newer), 'the catalog lane run again')), passing());
  await second!.diagnostics;

  assert.deepEqual(line.adopted, [passed], 'the newer sweep adopts the lane\'s recorded run, as it does across verified commits');
  assert.equal(line.launched.some(run => laneAt(run, newer)), false, 'a lane that passed is not run again for the newer commit');
  assert.deepEqual(line.filed, []);
});

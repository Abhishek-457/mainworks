// GY-5750: trial checkouts under ~/.gy/trials do not pile up. A trial's own checkout goes when the trial
// ends — passing, failing or stopped by the loop — while its run's result.json and log stay readable; a kept
// built tree a day unused and held by no running trial goes on the loop's next pass, and master status's
// caretaker line reports the day's sweep count and bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { until } from './helpers/until.js';
import { loopConfigWithToken, loopEffects } from './helpers/loop-fixture.js';
import { keptPlaceAgeMs, keptPlaceEntry, trialCheckoutPrefix } from '../src/merge-writer/trial-checkouts.js';
import { keptBaseBuild, keptBaseBuildMarker, trialCheckoutRoots } from '../src/merge-writer/trial-environment.js';
import { runTrialAttempt } from '../src/merge-writer/trial.js';
import { TrialCancelledError } from '../src/merge-writer/trial-log.js';
import { stopTrialRun, trialRunFiles } from '../src/merge-writer/trial-run.js';
import { processIdentity, runFiles } from '../src/runner/pi.js';
import { sweepTrialCheckouts } from '../src/daemon/disk-headroom.js';
import { emptyDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { masterStatusReport } from '../src/cli/master-status.js';

const standIn = join(import.meta.dirname, 'fixtures', 'trial-stand-in.ts');
const files = {
  'package.json': `${JSON.stringify({ name: 'swept', version: '1.0.0', scripts: { build: 'node -e "process.exit(0)"', test: 'node test.js' } })}\n`,
  'package-lock.json': '{"name":"swept","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"swept","version":"1.0.0"}}}\n',
  'test.js': 'process.exit(0);\n',
  // As a repository ignores what its build writes, so a built tree stays clean and a later trial reuses it.
  '.gitignore': 'built.blob\n',
};
const probe = async (path: string) => ({ probed: path, volatile: null, freeBytes: 1e12 });

/** One real trial — the stand-in running the real runTrial as a detached run, as trial-main is launched — under its own trials folder, to its verdict or the loop's own stop. */
async function endedTrial(mode: 'pass' | 'fail' | 'abort') {
  const repo = await gitRepo({ label: `swept-${mode}`, files });
  const base = await temporaryDirectory(`swept-${mode}-base`, tmpdir()), temporary = await temporaryDirectory(`swept-${mode}-tmp`, tmpdir()), run = await temporaryDirectory(`swept-${mode}-run`, tmpdir());
  const [trials] = trialCheckoutRoots(await temporaryDirectory(`swept-${mode}-home`, homedir()));
  mkdirSync(trials!, { recursive: true });
  const ready = join(temporary, 'ready');
  const child = spawn(process.execPath, ['--import', 'tsx', standIn, repo.root, repo.head, base, trials!, temporary, mode === 'pass' ? 'complete' : mode === 'fail' ? 'fail' : 'wait', ready, run], { detached: true, stdio: ['ignore', 'ignore', 'inherit'] });
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  let held: string[] = [];
  if (mode === 'abort') {
    await until(() => existsSync(ready), 'the trial reached a step past its checkout', 60_000, 50);
    held = readdirSync(trials!);
    // The loop's own stop of a detached run, from the run's meta as launchTrialRun records it.
    writeFileSync(runFiles(run).meta, JSON.stringify({ version: 1, id: 'swept', command: 'trial', pid: child.pid, identity: processIdentity(child.pid!), containment: 'setsid', unit: null, startedAt: new Date().toISOString(), timeoutMs: 120_000, exitGraceMs: 0 }));
    await stopTrialRun({ directory: run }, [trials!]);
  }
  await exited;
  return { trials: trials!, run, held, left: readdirSync(trials!) };
}

test('e2e:trial-checkouts-swept — a passing, a failing and an aborted trial each leave no checkout under the trials folder, and each run\'s result.json and log stay readable', { timeout: 180_000 }, async () => {
  const ended = await Promise.all((['pass', 'fail', 'abort'] as const).map(async mode => ({ mode, ...await endedTrial(mode) })));
  for (const { mode, trials, run, held, left } of ended) {
    if (mode === 'abort') assert.ok(held.some(name => name.startsWith(trialCheckoutPrefix)) && held.some(name => name.endsWith('.owner')), `the running trial held its checkout under ${trials}: ${held.join(', ')}`);
    assert.deepEqual(left, [], `after the ${mode} trial ended the trials folder holds ${left.join(', ')}`);
    const steps = readFileSync(trialRunFiles(run).steps, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { step?: string });
    assert.equal(steps[0]?.step, 'checkout', `the ${mode} run's log is readable: ${steps.length} lines`);
    const result = JSON.parse(readFileSync(trialRunFiles(run).result, 'utf8')) as { ok: boolean; run?: { build: string; logTail: string }; error?: { name: string } };
    if (mode === 'pass') { assert.equal(result.run?.build, 'pass', JSON.stringify(result)); assert.match(result.run!.logTail, /\[step\] checkout took/); }
    if (mode === 'fail') { assert.equal(result.run?.build, 'fail', JSON.stringify(result)); assert.match(result.run!.logTail, /npm run build/); }
    if (mode === 'abort') { assert.equal(result.ok, false, JSON.stringify(result)); assert.ok(result.error?.name, JSON.stringify(result)); }
  }
});

test('e2e:trial-checkouts-swept — the loop\'s next pass removes a kept checkout older than a day that no running trial holds, keeps one a running trial holds and a newer one, and the caretaker line reports the day\'s sweep count and bytes', { timeout: 180_000 }, async t => {
  const { root, git } = await gitRepo({ label: 'swept-kept', files });
  const shas = [git('rev-parse', 'HEAD')];
  for (const message of ['second', 'third']) shas.push((git('commit', '-q', '--allow-empty', '-m', message), git('rev-parse', 'HEAD')));
  const base = await temporaryDirectory('swept-kept-base'), temporary = await temporaryDirectory('swept-kept-tmp', tmpdir());
  const [trials] = trialCheckoutRoots(await temporaryDirectory('swept-kept-home', homedir()));
  // The fixture's commands run for real outside the trial container (covered separately); its build writes 1 MiB into the tree it builds.
  // Once armed, the test step waits on a child that stops when the trial's signal aborts: a running trial.
  const hang = { armed: false, ready: join(temporary, 'running') };
  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm' && args.join(' ') === 'run build') { writeFileSync(join(options!.cwd!, 'built.blob'), Buffer.alloc(1 << 20)); return ''; }
    if (hang.armed && command === 'npm' && args.join(' ') === 'test') {
      writeFileSync(hang.ready, '');
      return defaultChildRun('sh', ['-c', 'exec sleep 600'], { group: true, timeoutMs: options?.timeoutMs, ...(options?.signal ? { signal: options.signal } : {}) });
    }
    return defaultChildRun(command, args, { ...options, wrapper: undefined });
  };
  const trial = (mergeSha: string, extra: Partial<Parameters<typeof runTrialAttempt>[0]> = {}) => runTrialAttempt({ root, base, mergeSha, changedFiles: [], caches: true, timeoutMs: 120_000, secretScan: false, environment: { PATH: process.env.PATH! },
    temporaryRoots: [temporary], checkoutRoots: [trials!], probe, run, ...extra });

  // Three caching merge trials, as the merge writer runs them: each builds its commit's kept tree under the trials folder.
  for (const sha of shas) assert.equal((await trial(sha)).build, 'pass');
  const place = (sha: string) => dirname(realpathSync(keptBaseBuild(base, sha)));
  const [stale, held, fresh] = shas.map(place);
  for (const sha of shas) assert.ok(existsSync(keptBaseBuildMarker(keptBaseBuild(base, sha))) && existsSync(keptPlaceEntry(place(sha))), `${sha.slice(0, 12)} is kept and linked`);
  assert.ok(existsSync(join(stale, 'checkout', 'built.blob')), 'the kept tree holds what its build wrote');

  // A running trial takes the second tree and waits in its tests; a day passes for it and the first.
  hang.armed = true;
  const stop = new AbortController();
  t.after(() => stop.abort(new TrialCancelledError('the proof ended')));
  const steps: string[] = [];
  const running = trial(shas[1], { signal: stop.signal, onStep: step => { steps.push(step); } }).then(() => null, (error: unknown) => error);
  await until(() => existsSync(hang.ready), 'the running trial reached its tests holding the kept tree', 60_000, 50);
  assert.ok(steps.includes('build: reused'), `the running trial took the kept tree it holds: ${steps.join(', ')}`);
  const aged = new Date(Date.now() - keptPlaceAgeMs - 3_600_000);
  for (const directory of [stale, held]) for (const path of [directory, keptPlaceEntry(directory)]) utimesSync(path, aged, aged);

  const { config } = await loopConfigWithToken('trial-checkouts-swept');
  const state = emptyDaemonState(config);
  const effects = loopEffects({ dispatchTick: async () => {}, sweepTrialCheckouts: () => sweepTrialCheckouts([trials!]) });
  effects.persist = current => writeDaemonState(config, current);
  await runCycle(config, state, effects, () => Date.now());

  assert.deepEqual([stale, held, fresh].map(existsSync), [false, true, true], 'the day-old checkout nobody holds goes; the one a running trial holds and the newer one stay');
  assert.deepEqual([keptBaseBuild(base, shas[0]), keptBaseBuildMarker(keptBaseBuild(base, shas[0]))].map(existsSync), [false, false], 'the swept kept build\'s entry and built marker go with it');
  for (const sha of shas.slice(1)) assert.ok(existsSync(keptBaseBuildMarker(keptBaseBuild(base, sha))), `${sha.slice(0, 12)} is still built`);
  assert.equal(state.leftovers.counts.trialCheckouts, 1, 'the day counts one swept checkout');
  assert.ok(state.leftovers.counts.trialCheckoutBytes >= 1 << 20, `${state.leftovers.counts.trialCheckoutBytes} bytes for a checkout holding 1 MiB`);
  const unreachable = async () => { throw new TypeError('fetch failed'); };
  assert.match((await masterStatusReport(root, config, unreachable, async () => '')).caretaker!, /^Not run yet\. Swept 1 trial checkout today \(\d+ MB\)$/);

  stop.abort(new TrialCancelledError('the proof ends the running trial'));
  assert.ok(await running, 'the running trial ended cancelled');
  assert.ok(existsSync(held), 'the held tree outlives the trial that held it');
});

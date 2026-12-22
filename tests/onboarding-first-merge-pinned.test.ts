// GY-5536: the daily onboarding run's scratch install lives under /var/tmp, so its trial's writable
// directories mount inside the container's private /var/tmp, itself a directory in the trial's session
// directory. Docker makes a missing mount point inside another bind mount as root, on the host, so the
// scratch install could not be removed (EACCES rmdir). The trial's own user now makes every such mount point first.
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapGate, runDiagnostics } from '../src/batch-gate.js';
import { spawnHeadless, workerRunsDirectory, workerStartupMs, type HeadlessExec } from '../src/headless-session.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { realBuilder } from '../src/onboarding-builder.js';
import { measureOnboarding } from '../src/onboarding-scratch.js';
import { onboardingFailure, type OnboardingRun } from '../src/onboarding-time.js';
import { trialContainerWords } from '../src/merge-writer/trial-container.js';
import { patchEnv } from './helpers/env.js';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('unit:onboarding-first-merge-pinned — a writable directory under /var/tmp gets its mount point inside the private /var/tmp made by the trial user, so the trial leaves nothing it cannot remove', async () => {
  const scratch = await temporaryDirectory('onboarding-first-merge');
  const session = join(scratch, 'trial', 'mainworks-trial-gy-1-aaaaaaa-bbbbbbbb');
  await mkdir(session, { recursive: true });
  const install = await mkdtemp('/var/tmp/mainworks-onboarding-');
  try {
    const temporary = await mkdtemp(join(install, 'gy-t')), kept = join(scratch, 'kept'), state = join(scratch, 'state');
    await mkdir(kept); await mkdir(state);
    trialContainerWords([session, temporary, kept], [], 'mainworks-trial:test', 'bridge', undefined, undefined, [[state, join(kept, 'deep', '.mainworks')]]);
    const [privateVarTmp] = (await readdir(session)).filter(name => name.startsWith('var-tmp-'));
    for (const point of [join(session, privateVarTmp!, temporary.slice('/var/tmp/'.length)), join(kept, 'deep', '.mainworks')]) {
      const info = await stat(point).catch(() => null);
      assert.ok(info?.isDirectory(), `${point} is made before Docker mounts onto it`);
      assert.equal(info!.uid, process.getuid!(), 'the mount point belongs to the trial\'s own user');
    }
  } finally {
    await rm(install, { recursive: true });
    await rm(scratch, { recursive: true });
  }
});

// GY-5806: the daily run's real Builder runs with no supervisor, so nothing writes its run log. When its
// provider refused (HTTP 429, code 1302) the cause was on the run's stderr alone, and the real
// Builder's first merge read "The Builder run failed: no output".
const commit = 'a'.repeat(40);
/** The onboarding Builder on one Claude account under `scratch`; `headless` is how its run is launched. */
const builderOn = (scratch: string, home: string, headless: HeadlessExec) => realBuilder(scratch,
  { url: 'http://127.0.0.1:5', repository: 'fixture/onboarding', credentialFile: join(scratch, 'coordinator.token'), cliPath: '/bin/true', hostId: 'test-host', baseBranch: 'main', workers: [], run: { intervalSeconds: 30 } } as unknown as MasterConfig,
  { select: async () => ({ account: { name: 'builder-1', kind: 'claude', home }, health: null, skipped: [], release: async () => true }), headless });

test('unit:onboarding-first-merge-pinned — a Builder run its provider refuses on stderr alone names that refusal, credentials masked, and still fails the real first merge', { timeout: 180_000 }, async t => {
  const scratch = await temporaryDirectory('onboarding-builder-refused'), bin = join(scratch, 'bin'), home = join(scratch, 'builder-home');
  await mkdir(bin); await mkdir(home);
  const refusal = 'Error: 429: {"code":"1302","message":"Rate limit reached for requests"}';
  // The incident's run: it starts, outlives the launch's startup watch, and exits on its provider's refusal alone.
  await writeFile(join(bin, 'claude'), `#!/bin/sh\nsleep ${workerStartupMs / 1000 + 1}\necho '${refusal}' >&2\necho 'for request with api_key=fixture-key-0123456789abcdef' >&2\nexit 1\n`, { mode: 0o755 });
  // The stand-in is the only claude on the run's PATH, so no real runtime is ever run.
  patchEnv({ PATH: `${bin}:/usr/bin:/bin` }, t);
  const builder = builderOn(scratch, home, spawnHeadless);

  // The daily record as src/onboarding-time.ts composes it: the stand-in's run, then the real Builder's.
  const store = await withDatabase('onboarding_builder_refused');
  await store.init();
  let standIn: OnboardingRun, real: OnboardingRun, started: number;
  try {
    standIn = await measureOnboarding(store, { scratch: join(scratch, 'stand-in'), commit });
    started = Date.now();
    real = await measureOnboarding(store, { scratch: join(scratch, 'real'), commit, builder });
  } finally { await store.close(); }
  const run: OnboardingRun = { ...standIn, realBuilder: real };
  assert.equal(standIn.result, 'passed', 'the scratch install itself connects, starts and merges');
  assert.ok(Date.now() - started > workerStartupMs, 'the Builder\'s run outlived its startup watch, so its end is the one its run settled on');

  // The incident's shape: its refusal on stderr, nothing on stdout and no run log.
  const [id] = await readdir(workerRunsDirectory(scratch)), directory = join(workerRunsDirectory(scratch), id!);
  assert.equal(await readFile(join(directory, 'stdout.jsonl'), 'utf8'), '', 'the runtime printed nothing on stdout');
  assert.ok(!((await readdir(directory)).includes('log.jsonl')), 'a run without a supervisor writes no run log');
  assert.match(await readFile(join(directory, 'stderr.log'), 'utf8'), /Rate limit reached for requests/, 'the refusal is on the run\'s stderr');

  // The failure its exit recorded, masked as a run log masks it.
  assert.equal(real.handFixes[0], `the Builder submits: The Builder run failed: claude exited with code 1: ${refusal} for request with api_key=[redacted]`);

  // A provider refusal is still a failed real first merge, filed on its cause.
  assert.equal(real.result, 'failed');
  assert.equal(execFileSync('git', ['-C', join(scratch, 'real', 'origin.git'), 'rev-list', '--count', 'main'], { encoding: 'utf8' }).trim(), '1', 'the refused Builder\'s change never merged');
  assert.match(onboardingFailure(run) ?? '', /the real Builder's first merge needed a hand fix: .*Rate limit reached for requests/);
  const filed: { key: string; description: string }[] = [];
  const failed = await runDiagnostics({ now: Date.now, file: async input => { filed.push(input as { key: string; description: string }); return { item: 'GY-9' }; },
    diagnose: async () => ({ failed: [], catalogMs: 1, onboarding: run }) }, bootstrapGate('fixture/onboarding', commit));
  assert.deepEqual(failed, ['onboarding:first-merge']);
  assert.match(filed[0]!.description, /the real Builder's first merge needed a hand fix: the Builder submits: The Builder run failed: .*Rate limit reached for requests/);
});

test('unit:onboarding-first-merge-pinned — a failed Builder run reports the last line of a run log it wrote, and "no output" only when it said nothing', async () => {
  const scratch = await temporaryDirectory('onboarding-builder-said'), home = join(scratch, 'builder-home');
  await mkdir(home);
  /** One failed run, ending within its startup watch, whose run log holds `lines` and whose exit recorded `failure`. */
  const failedRun = async (lines: string[], failure: string) => builderOn(scratch, home, async (_command, _args, options) => {
    for (const text of lines) appendFileSync(options.env.MAINWORKS_RUN_LOG!, `${JSON.stringify({ at: new Date().toISOString(), stream: 'stderr', text })}\n`);
    throw new Error(failure);
  })(scratch, 'the request').then(() => null, (error: Error) => error.message);
  assert.equal(await failedRun(['API Error: 429', 'Rate limit reached for requests'], 'claude exited with code 1'), 'The Builder run failed: Rate limit reached for requests');
  assert.equal(await failedRun([], 'claude ran past its 25-minute bound and was killed'), 'The Builder run failed: claude ran past its 25-minute bound and was killed');
  assert.equal(await failedRun([], ''), 'The Builder run failed: no output');
  // Its inverse: a run that ended well reports no failure.
  assert.equal(await builderOn(scratch, home, async () => '{"type":"result","result":"Done"}')(scratch, 'the request'), undefined);
});

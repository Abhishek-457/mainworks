import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { runMergeTrial } from '../src/merge-writer/executor.js';
import { TrialRunnerError, TrialTimeoutError } from '../src/merge-writer/trial-log.js';
import { trialMerge } from '../src/merge-writer/trial.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { trialHarness } from '../src/merge-writer/trial-container.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';

// GY-4723: a batch-gate trial whose local e2e runner starts and never writes output ends with a
// named cause instead of holding until the trial timeout; a live e2e runner that advances across
// steps emits progress and finishes normally even when total runtime exceeds the silence bound.

const repository = join(import.meta.dirname, '..');

async function fixtureRepo(label: string, steps: unknown[]) {
  const scratch = await temporaryDirectory(label, tmpdir());
  const port = 22000 + ((process.pid + Math.floor(Math.random() * 10_000)) % 20_000);
  const { root, head } = await gitRepo({
    root: join(scratch, 'repo'),
    files: {
      'package.json': JSON.stringify({ name: 'fixture', scripts: { test: 'node --eval 0' } }),
      'mainworks.json': JSON.stringify({
        e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'node serve.js', url: `http://127.0.0.1:${port}`, readySeconds: 10 } },
      }),
      'serve.js': `require('node:http').createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); }).listen(${port}, '127.0.0.1');\n`,
      'e2e/cases/home.json': JSON.stringify({ id: 'home', title: 'Home responds', target: 'any', required: false, steps }),
    },
  });
  const merged = await trialMerge(args => defaultChildRun('git', ['-C', root, ...args]), { head, baseTip: head });
  assert.ok('mergeSha' in merged);
  return { scratch, root, mergeSha: merged.mergeSha };
}

test('integration:release-check-e2e-silent-step-ends — a batch-gate trial whose e2e runner starts and never writes output ends with a named cause instead of holding until the trial timeout', async () => {
  const { scratch, root, mergeSha } = await fixtureRepo('release-check-e2e-silent', [
    { kind: 'http', method: 'GET', path: '/', status: 200 },
  ]);
  let runnerStarted = false;
  const silentE2eRunner: ChildRun = async (command, args, options) => {
    const script = args.at(-1) ?? '';
    if (command === 'node' && script.endsWith('run.mjs')) {
      runnerStarted = true;
      // Real child process that starts, never writes to stdout/stderr, and stays open until killed or timed out.
      return defaultChildRun(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { ...options, wrapper: undefined });
    }
    return defaultChildRun(command, args, { ...options, wrapper: undefined });
  };

  const trialTimeoutMs = 15_000;
  const silenceMs = 400;
  const startedAt = Date.now();
  const error = await runMergeTrial({
    root,
    base: join(scratch, 'managed'),
    mergeSha,
    changedFiles: ['e2e/cases/home.json'],
    proofs: [],
    e2eProofs: ['e2e:home'],
    proofFiles: [],
    run: silentE2eRunner,
    remote: { hosts: [] },
    timeoutMs: trialTimeoutMs,
    e2eSilenceMs: silenceMs,
    key: gateTrialKey,
    environment: { PATH: process.env.PATH!, HOME: process.env.HOME! },
    retries: 0,
    cpu: () => null,
  }).then(() => null, caught => caught);
  const elapsedMs = Date.now() - startedAt;

  assert.equal(runnerStarted, true, 'the e2e runner started');
  assert.ok(error, 'the silent e2e step must not pass');
  assert.equal(error instanceof TrialTimeoutError, false, `must end before trial timeout, got TrialTimeoutError after ${elapsedMs}ms`);
  assert.ok(error instanceof TrialRunnerError, `expected TrialRunnerError, got ${error instanceof Error ? error.stack : String(error)}`);
  assert.equal(error.phase, 'tests');
  assert.match(error.outputTail, /e2e case home:.*(?:silent|no output)/i, `expected named silence cause, got: ${error.outputTail}`);
  assert.ok(elapsedMs < trialTimeoutMs / 2, `ended in ${elapsedMs}ms instead of holding until the ${trialTimeoutMs}ms trial timeout`);
});

test('integration:release-check-e2e-silent-step-ends — a live batch-gate e2e runner that advances across steps resets the silence timer and passes', async () => {
  const { scratch, root, mergeSha } = await fixtureRepo('release-check-e2e-progress', [
    { kind: 'command', name: 'first pause', run: 'node -e "setTimeout(() => {}, 900)"', timeoutSeconds: 10 },
    { kind: 'command', name: 'second pause', run: 'node -e "setTimeout(() => {}, 900)"', timeoutSeconds: 10 },
    { kind: 'command', name: 'third pause', run: 'node -e "setTimeout(() => {}, 900)"', timeoutSeconds: 10 },
    { kind: 'command', name: 'fourth pause', run: 'node -e "setTimeout(() => {}, 900)"', timeoutSeconds: 10 },
  ]);
  const uncontained: ChildRun = async (command, args, options) => {
    const script = args.at(-1) ?? '';
    if (command === 'node' && script.endsWith('run.mjs')) {
      writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, repository));
      return defaultChildRun(command, ['--import', 'tsx', script], { ...options, cwd: repository, wrapper: undefined });
    }
    return defaultChildRun(command, args, { ...options, wrapper: undefined });
  };

  const run = await runMergeTrial({
    root,
    base: join(scratch, 'managed'),
    mergeSha,
    changedFiles: ['e2e/cases/home.json'],
    proofs: [],
    e2eProofs: ['e2e:home'],
    proofFiles: [],
    run: uncontained,
    remote: { hosts: [] },
    timeoutMs: 60_000,
    e2eSilenceMs: 2_500,
    key: gateTrialKey,
    environment: { PATH: process.env.PATH!, HOME: process.env.HOME! },
    retries: 0,
    cpu: () => null,
  });

  assert.equal(run.build, 'pass', run.logTail);
  assert.equal(run.e2e?.length, 1);
  assert.equal(run.e2e![0]!.executed, 1);
  assert.equal(run.e2e![0]!.failed, 0, run.e2e![0]!.failingStep ?? run.logTail);
});

test('integration:release-check-e2e-silent-step-ends — a command step running silently within its declared timeoutSeconds exceeds e2eSilenceMs without being aborted', async () => {
  const { scratch, root, mergeSha } = await fixtureRepo('release-check-e2e-step-budget', [
    { kind: 'command', name: 'silent step within declared timeout', run: 'node -e "setTimeout(() => {}, 3500)"', timeoutSeconds: 10 },
  ]);
  const uncontained: ChildRun = async (command, args, options) => {
    const script = args.at(-1) ?? '';
    if (command === 'node' && script.endsWith('run.mjs')) {
      writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, repository));
      return defaultChildRun(command, ['--import', 'tsx', script], { ...options, cwd: repository, wrapper: undefined });
    }
    return defaultChildRun(command, args, { ...options, wrapper: undefined });
  };

  const run = await runMergeTrial({
    root,
    base: join(scratch, 'managed'),
    mergeSha,
    changedFiles: ['e2e/cases/home.json'],
    proofs: [],
    e2eProofs: ['e2e:home'],
    proofFiles: [],
    run: uncontained,
    remote: { hosts: [] },
    timeoutMs: 60_000,
    e2eSilenceMs: 2_500,
    key: gateTrialKey,
    environment: { PATH: process.env.PATH!, HOME: process.env.HOME! },
    retries: 0,
    cpu: () => null,
  });

  assert.equal(run.build, 'pass', run.logTail);
  assert.equal(run.e2e?.length, 1);
  assert.equal(run.e2e![0]!.executed, 1);
  assert.equal(run.e2e![0]!.failed, 0, run.e2e![0]!.failingStep ?? run.logTail);
});

test('integration:release-check-e2e-silent-step-ends — a launcher admission wait past e2eSilenceMs is not killed, and the watchdog arms once starting is printed', async () => {
  const { scratch, root, mergeSha } = await fixtureRepo('release-check-e2e-admission-wait', [
    { kind: 'http', method: 'GET', path: '/', status: 200 },
  ]);
  const waitingLauncher = (waitMs: number, hangAfterStart: boolean): ChildRun => async (command, args, options) => {
    const script = args.at(-1) ?? '';
    if (command === 'node' && script.endsWith('run.mjs')) {
      writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, repository));
      const launcherScript = `
        const { spawn } = require('node:child_process');
        let stdin = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', chunk => { stdin += chunk; });
        process.stdin.on('end', () => {
          process.stderr.write('mainworks trial container: waiting: the machine-wide cap of 6 trial containers is reached\\n');
          setTimeout(() => {
            process.stderr.write('mainworks trial container: starting\\n');
            if (${JSON.stringify(hangAfterStart)}) { setInterval(() => {}, 60_000); return; }
            const child = spawn(process.execPath, ['--import', 'tsx', ${JSON.stringify(script)}], { cwd: ${JSON.stringify(repository)}, stdio: ['pipe', 'inherit', 'inherit'] });
            child.stdin.end(stdin);
            child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
          }, ${waitMs});
        });
      `;
      return defaultChildRun(process.execPath, ['-e', launcherScript], { ...options, cwd: repository, wrapper: undefined });
    }
    return defaultChildRun(command, args, { ...options, wrapper: undefined });
  };

  // Part 1: launcher waits silently past e2eSilenceMs, then starts and runs the case normally.
  const run = await runMergeTrial({
    root,
    base: join(scratch, 'managed-pass'),
    mergeSha,
    changedFiles: ['e2e/cases/home.json'],
    proofs: [],
    e2eProofs: ['e2e:home'],
    proofFiles: [],
    run: waitingLauncher(3_200, false),
    remote: { hosts: [] },
    timeoutMs: 60_000,
    e2eSilenceMs: 2_500,
    key: gateTrialKey,
    environment: { PATH: process.env.PATH!, HOME: process.env.HOME! },
    retries: 0,
    cpu: () => null,
  });

  assert.equal(run.build, 'pass', run.logTail);
  assert.equal(run.e2e?.length, 1);
  assert.equal(run.e2e![0]!.executed, 1);
  assert.equal(run.e2e![0]!.failed, 0, run.e2e![0]!.failingStep ?? run.logTail);

  // Part 2: launcher waits silently past e2eSilenceMs, prints starting, then hangs silently -> watchdog arms after starting and aborts.
  const hangWaitMs = 1_200, hangSilenceMs = 500;
  const startedAt = Date.now();
  const error = await runMergeTrial({
    root,
    base: join(scratch, 'managed-hang'),
    mergeSha,
    changedFiles: ['e2e/cases/home.json'],
    proofs: [],
    e2eProofs: ['e2e:home'],
    proofFiles: [],
    run: waitingLauncher(hangWaitMs, true),
    remote: { hosts: [] },
    timeoutMs: 15_000,
    e2eSilenceMs: hangSilenceMs,
    key: gateTrialKey,
    environment: { PATH: process.env.PATH!, HOME: process.env.HOME! },
    retries: 0,
    cpu: () => null,
  }).then(() => null, caught => caught);
  const elapsedMs = Date.now() - startedAt;

  assert.ok(error instanceof TrialRunnerError, `expected TrialRunnerError, got ${error instanceof Error ? error.stack : String(error)}`);
  assert.match(error.outputTail, /e2e case home:.*no output.*starting/i, `expected silence cause after starting, got: ${error.outputTail}`);
  assert.ok(elapsedMs >= hangWaitMs + hangSilenceMs - 100, `ended too early (${elapsedMs}ms) during admission wait`);
  assert.ok(elapsedMs < 10_000, `held too long (${elapsedMs}ms) instead of ending after starting`);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runTrial, trialMerge } from '../src/merge-writer/trial.js';
import { trialAttempts, TrialRunnerError } from '../src/merge-writer/trial-log.js';
import { serializeTrialError } from '../src/merge-writer/trial-run.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const identity = {
  GIT_AUTHOR_NAME: 'Someone',
  GIT_AUTHOR_EMAIL: 'someone@example.com',
  GIT_COMMITTER_NAME: 'Someone',
  GIT_COMMITTER_EMAIL: 'someone@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

const gitFor = (root: string) => async (args: string[], env: Record<string, string> = {}) =>
  String(await defaultChildRun('git', ['-C', root, ...args], { env: { ...process.env, ...identity, ...env } }));

const installedModules = resolve(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), '..');

async function trialFixture(runnerScript: string) {
  const root = await temporaryDirectory('runner-exit-reason-repo', tmpdir());
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const files: Record<string, string> = {
    '.gitignore': 'node_modules\n',
    'mainworks.json': readFileSync(new URL('../mainworks.json', import.meta.url), 'utf8'),
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'node -e ""' } }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'scripts/ci-tests.mjs': "const [, ...files] = process.argv.slice(2); console.log('affected: selected'); for (const file of files) if (file.startsWith('tests/')) console.log(file);\n",
    'tests/helpers/run-tests.ts': runnerScript,
    'tests/a.test.ts': 'export {};\n',
    'tests/b.test.ts': 'export {};\n',
  };
  const git = gitFor(root);
  await git(['init', '-q', '-b', 'main']);
  for (const [path, content] of Object.entries(files)) write(path, content);
  await git(['add', '-A']);
  await git(['commit', '-q', '--allow-empty', '-m', 'base']);
  const base = (await git(['rev-parse', 'HEAD'])).trim();
  symlinkSync(installedModules, join(root, 'node_modules'));
  const merged = await trialMerge(git, { head: base, baseTip: base });
  assert.ok('mergeSha' in merged);
  return { root, mergeSha: merged.mergeSha };
}

test('integration:runner-exit-reason-names-error — when a trial tests runner exits before any file finishes, the attempt reason ends with the first Error or errno line from its output tail, while other runner-exit reasons stay unchanged', async () => {
  const exdevLine = "Error: EXDEV: cross-device link not permitted, rename '/tmp/src' -> '/var/tmp/dst'";
  const bareExdevLine = "EXDEV: cross-device link not permitted, rename '/tmp/a' -> '/var/tmp/b'";

  const [zeroFinishedRepo, bareErrnoRepo, oneFinishedRepo] = await Promise.all([
    // 0 of 2 files finished, Node Error: EXDEV line in stderr.
    trialFixture(
      `console.error('node:fs:1012');\n`
      + `console.error('  return binding.rename(');\n`
      + `console.error('                 ^');\n`
      + `console.error('');\n`
      + `console.error(${JSON.stringify(exdevLine)});\n`
      + `console.error('    at Object.renameSync (node:fs:1012:18)');\n`
      + `console.error('Error: secondary error that must not replace the first');\n`
      + `process.exit(1);\n`,
    ),
    // 0 of 2 files finished, bare errno line (with ANSI color) in stderr.
    trialFixture(
      `console.error('starting runner...');\n`
      + `console.error('\\u001b[31m' + ${JSON.stringify(bareExdevLine)} + '\\u001b[0m');\n`
      + `process.exit(1);\n`,
    ),
    // 1 of 2 files finished before runner exits 1 with EXDEV in stderr: reason must stay unchanged.
    trialFixture(
      `import { readFileSync, writeFileSync } from 'node:fs';\n`
      + `const files = readFileSync(process.argv[process.argv.indexOf('--files-from') + 1], 'utf8').split('\\n').filter(Boolean);\n`
      + `const durations = process.argv[process.argv.indexOf('--durations') + 1];\n`
      + `writeFileSync(durations, JSON.stringify({ file: files[0], durationMs: 1, passed: true }) + '\\n');\n`
      + `console.error(${JSON.stringify(exdevLine)});\n`
      + `process.exit(1);\n`,
    ),
  ]);

  const changedFiles = ['tests/a.test.ts', 'tests/b.test.ts'];
  const env = { PATH: process.env.PATH! };
  const directRun: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, options ? { ...options, wrapper: undefined } : undefined);

  // 1. 0 finished files with Error: EXDEV in output -> appended to reason, preserved across serialization.
  let zeroError: unknown;
  await assert.rejects(
    runTrial({
      root: zeroFinishedRepo.root,
      base: await temporaryDirectory('runner-exit-reason-zero', tmpdir()),
      mergeSha: zeroFinishedRepo.mergeSha,
      changedFiles,
      timeoutMs: 60_000,
      retries: 0,
      key: 'GY-4704',
      cores: 2,
      groupSize: 2,
      environment: env,
      run: directRun,
    }),
    (error: unknown) => { zeroError = error; return error instanceof TrialRunnerError; },
  );
  assert.ok(zeroError instanceof TrialRunnerError);
  assert.equal(zeroError.phase, 'tests');
  assert.equal(zeroError.finished, 0);
  assert.equal(zeroError.files.length, 2);
  const zeroAttempts = trialAttempts(zeroError);
  assert.equal(zeroAttempts.length, 1);
  assert.ok(
    zeroAttempts[0]!.reason.startsWith("The trial's tests runner exited (status 1) naming no failing test; 0 of its 2 file(s) finished"),
    `expected existing wording prefix, got: ${zeroAttempts[0]!.reason}`,
  );
  assert.ok(
    zeroAttempts[0]!.reason.endsWith(exdevLine),
    `expected reason to end with EXDEV line, got: ${zeroAttempts[0]!.reason}`,
  );
  const serialized = serializeTrialError(zeroError, zeroAttempts);
  assert.equal(serialized.message, zeroError.message);
  assert.equal(serialized.attempts[0]!.reason, zeroAttempts[0]!.reason);
  const rebuilt = new TrialRunnerError(serialized.phase as 'tests', serialized.status ?? null, serialized.signal ?? null, serialized.files ?? [], serialized.finished ?? 0, serialized.outputTail ?? '', serialized.mergeSha ?? '', serialized.durationMs ?? 0);
  assert.equal(rebuilt.message, zeroError.message);

  // 2. 0 finished files with bare errno line (ANSI-colored) -> ANSI stripped and line appended.
  let bareError: unknown;
  await assert.rejects(
    runTrial({
      root: bareErrnoRepo.root,
      base: await temporaryDirectory('runner-exit-reason-bare', tmpdir()),
      mergeSha: bareErrnoRepo.mergeSha,
      changedFiles,
      timeoutMs: 60_000,
      retries: 0,
      key: 'GY-4704',
      cores: 2,
      groupSize: 2,
      environment: env,
      run: directRun,
    }),
    (error: unknown) => { bareError = error; return error instanceof TrialRunnerError; },
  );
  assert.ok(bareError instanceof TrialRunnerError);
  const bareReason = trialAttempts(bareError)[0]!.reason;
  assert.ok(
    bareReason.endsWith(bareExdevLine),
    `expected bare errno reason to end with ${bareExdevLine}, got: ${bareReason}`,
  );
  assert.ok(!bareReason.includes('\u001b['), `expected ANSI escapes stripped, got: ${bareReason}`);

  // 3. 1 of 2 files finished -> reason is unchanged (no appended error line).
  let oneError: unknown;
  await assert.rejects(
    runTrial({
      root: oneFinishedRepo.root,
      base: await temporaryDirectory('runner-exit-reason-one', tmpdir()),
      mergeSha: oneFinishedRepo.mergeSha,
      changedFiles,
      timeoutMs: 60_000,
      retries: 0,
      key: 'GY-4704',
      cores: 2,
      groupSize: 2,
      environment: env,
      run: directRun,
    }),
    (error: unknown) => { oneError = error; return error instanceof TrialRunnerError; },
  );
  assert.ok(oneError instanceof TrialRunnerError);
  assert.equal(oneError.finished, 1);
  assert.equal(
    trialAttempts(oneError)[0]!.reason,
    "The trial's tests runner exited (status 1) naming no failing test; 1 of its 2 file(s) finished",
  );

  // 4. Non-tests phase or output with no Error/errno line -> reason is unchanged.
  const buildErr = new TrialRunnerError('build', 1, null, [], 0, exdevLine, zeroFinishedRepo.mergeSha, 10);
  assert.equal(buildErr.message, "The trial's build runner exited (status 1) naming no failing test");
  const noErrorLine = new TrialRunnerError('tests', null, 'SIGKILL', changedFiles, 0, 'killed silently\n[exit signal SIGKILL]', zeroFinishedRepo.mergeSha, 10);
  assert.equal(noErrorLine.message, "The trial's tests runner exited (signal SIGKILL) naming no failing test; 0 of its 2 file(s) finished");
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readWorktreeState } from '../src/daemon/effects-session-endings.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

// GY-5573: a Builder runs its affected tests before it submits, often one test file straight
// through node (`node --import tsx tests/x.test.ts`). That run changes no file, and the loop read
// it as idle, so the 20-minute no-file-change stop ended the attempt mid-run. Every way a Builder
// starts a test run — a node:test file run directly or with --test, vitest, playwright and
// `npm run test:affected` — is a live test run in its worktree, read by the loop's own reading.

const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8' });

/** A process the Builder starts in `cwd` that waits until `go` exists; its `closed` is its exit code. */
function start(t: TestContext, cwd: string, command: string, args: string[], go: string) {
  // The run starts as a Builder's would, outside this test's own runner.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const child = spawn(command, args, { cwd, detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...env, GO: go } });
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } } });
  return { stderr: () => stderr, closed: once(child, 'close').then(([code]) => code as number | null) };
}

const wait = [
  "import { existsSync, writeFileSync } from 'node:fs';",
  "writeFileSync(`${process.env.GO}.started`, '');",
  'for (const deadline = Date.now() + 120_000; !existsSync(process.env.GO) && Date.now() < deadline;) await new Promise(done => setTimeout(done, 20));',
  '',
].join('\n');

test('unit:running-tests-count-as-attempt-progress — a node:test file, node --test, vitest, playwright and npm run test:affected live in the worktree read as a test run, and stop reading so once they end', async t => {
  const { root } = await gitRepo({ label: 'running-tests', files: {
    'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', type: 'module', scripts: { 'test:affected': 'node wait.mjs', build: 'node wait.mjs' } }, null, 2),
    'wait.mjs': wait,
    'tests/slow.test.mjs': `import { test } from 'node:test';\ntest('slow', async () => { await import('../wait.mjs'); });\n`,
    'node_modules/vitest/vitest.mjs': "import '../../wait.mjs';\n",
    'node_modules/@playwright/test/cli.js': "import '../../../wait.mjs';\n",
  } });
  const scratch = await temporaryDirectory('running-tests-go');
  const runs = {
    'a node:test file run directly': ['node', ['tests/slow.test.mjs']],
    'node --test': ['node', ['--test', 'tests/slow.test.mjs']],
    vitest: ['node', ['node_modules/vitest/vitest.mjs', 'run']],
    playwright: ['node', ['node_modules/@playwright/test/cli.js', 'test']],
    'npm run test:affected': ['npm', ['run', 'test:affected']],
  } as const;

  // The checkout at rest, and while a build and a session whose request names a test script run in it: no test run.
  assert.equal((await readWorktreeState(root, run))?.testing, undefined, 'a checkout with nothing running is no test run');
  const build = start(t, root, 'npm', ['run', 'build'], join(scratch, 'build'));
  const request = `Implement GY-1. Run node --import tsx tests/x.test.ts and npm run test:affected. ${'Stay inside why and simplest. '.repeat(10)}`;
  const agent = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600_000)', request], { cwd: root, stdio: 'ignore' });
  t.after(() => agent.kill('SIGKILL'));
  await until(() => existsSync(join(scratch, 'build.started')), 'the build started');
  assert.equal((await readWorktreeState(root, run))?.testing, undefined, 'a build and a session\'s request are no test run');

  for (const [name, [command, args]] of Object.entries(runs)) {
    const go = join(scratch, name.replace(/\W+/g, '-'));
    const started = start(t, root, command, [...args], go);
    await until(() => existsSync(`${go}.started`), `${name} started`);
    assert.equal((await readWorktreeState(root, run))?.testing, true, `${name} live in the worktree is a test run`);
    await writeFile(go, '');
    assert.equal(await started.closed, 0, started.stderr());
    assert.equal((await readWorktreeState(root, run))?.testing, undefined, `${name} ended reads as no test run`);
  }
  await writeFile(join(scratch, 'build'), '');
  assert.equal(await build.closed, 0, build.stderr());
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultChildRun } from '../src/child-runner.js';
import { runTrial, trialMerge } from '../src/merge-writer/trial.js';
import { trialFailureReason } from '../src/merge-writer/executor.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-2092: GitHub CI no longer runs the Playwright suite, so the merge writer's trial runs it when a change touches the dashboard.

const identity = { GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 'someone@example.com', GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: 'someone@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

test('unit:trial-runs-browser-suite — a trial of a change touching web/ runs npm run test:browser and a failing browser test refuses the merge; a change touching only src/daemon/ never runs it', async () => {
  const policy = JSON.parse(readFileSync(new URL('../mainworks.json', import.meta.url), 'utf8')).delivery;
  policy.mergeGate.preMerge = policy.mergeGate.preMerge.filter((check: { paths?: string[] }) => check.paths);
  const { root, head: base } = await gitRepo({ root: await temporaryDirectory('trial-browser-repo', tmpdir()), files: { 'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', 'test:browser': 'playwright test' } }),
    'mainworks.json': JSON.stringify({ delivery: policy }), 'web/app.tsx': 'one\n', 'src/daemon/cycle.ts': 'one\n' } });
  const trialOf = async (path: string, browserFails: boolean, chromiumFails = false) => {
    git(root, 'checkout', '-q', '--detach', base); writeFileSync(join(root, path), 'two\n'); git(root, 'commit', '-q', '-am', `edit ${path}`);
    const head = git(root, 'rev-parse', 'HEAD'); git(root, 'checkout', '-q', 'main');
    const merged = await trialMerge(async args => String(await defaultChildRun('git', ['-C', root, ...args], { env: { ...process.env, ...identity } })), { head, baseTip: base });
    assert.ok('mergeSha' in merged);
    // The recording runner: git runs for real, every npm script is recorded and answered.
    const npm: string[] = [];
    const run = (async (command: string, args: string[], options: never) => {
      if (command !== 'npm' && command !== 'npx') return defaultChildRun(command, args, options);
      npm.push(`${command} ${args.join(' ')}`);
      if (command === 'npx' && chromiumFails) throw Object.assign(new Error('Command failed: npx playwright install chromium'), { status: 1, signal: null, stdout: 'Failed to download Chromium\n', stderr: '' });
      if (args[1] === 'test:browser' && browserFails) throw Object.assign(new Error('Command failed: npm run test:browser'), { status: 1, signal: null, stdout: '1 failed\n  dashboard.spec.ts:12 board shows the lanes\n', stderr: '' });
      return '';
    }) as never;
    const verdict = await runTrial({ root, base: await temporaryDirectory('trial-browser-root', tmpdir()), mergeSha: merged.mergeSha, changedFiles: [path], timeoutMs: 120_000, key: 'GY-9', environment: { PATH: process.env.PATH! }, run, retries: 0 });
    return { verdict, npm };
  };
  const ran = ['npm run build', 'npm run test:browser'];

  const dashboard = await trialOf('web/app.tsx', true);
  assert.deepEqual(dashboard.npm, ran, 'a change to web/ uses installed Chromium and runs the browser suite after the build');
  assert.deepEqual(dashboard.verdict.tests.failed, ['browser-tests/']);
  assert.match(trialFailureReason({ run: dashboard.verdict })!, /tests browser-tests\//, 'a failing browser test refuses the merge');
  assert.match(dashboard.verdict.logTail, /dashboard\.spec\.ts:12/, 'the failing browser test is in the log');

  const passing = await trialOf('web/app.tsx', false);
  assert.deepEqual(passing.npm, ran);
  assert.equal(trialFailureReason({ run: passing.verdict }), null, 'a passing browser suite lets the merge through');

  const offline = await trialOf('web/app.tsx', false, true);
  assert.deepEqual(offline.npm, ran, 'installed image browsers require no download or write to the read-only asset path');

  const daemon = await trialOf('src/daemon/cycle.ts', true);
  assert.deepEqual(daemon.npm, ['npm run build'], 'a change touching only src/daemon/ never runs the browser suite');
  assert.equal(trialFailureReason({ run: daemon.verdict }), null);
});

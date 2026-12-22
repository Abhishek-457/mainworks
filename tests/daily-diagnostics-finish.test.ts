import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import type { HostReading } from '../src/merge-writer/remote-shards.js';
import { remoteCleanMs } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { withEnv } from './helpers/env.js';
import { trialOptionsFixture } from './helpers/merge-writer-cycle.js';

// GY-4835: the daily diagnostics at 4a77bf08e500 never recorded a verdict. The full-suite trial's 1515 files
// were done at 10:52:41Z, yet it sat to its 2700 s deadline; every e2e-catalog shard run from this machine
// sat to 2701 s too. Every trial on 12-03 that placed a shard on worker-west-compute stalled the same way after its
// last shard; those on worker-east-compute alone closed in seconds. The stall is the remote session's close, which
// waited for the host's `clean` with only the trial deadline as its bound. Here the host runs the real helper,
// and its `clean` never answers.

test('integration:daily-diagnostics-finish — a trial whose compute host never answers its clean still reaches its verdict well inside its deadline', { timeout: 240_000 }, async () => {
  const image = 'mainworks-trial:daily-diagnostics-finish';
  const hosts = await shardHosts('daily-diagnostics-finish', ['box'], { [image]: `sha256:${'4835'.repeat(16)}` });
  const files = ['tests/a.test.ts', 'tests/fails.test.ts'];
  const { root, sha } = await shardRepository('daily-diagnostics-finish-repo', files);
  const cleans: string[] = [];
  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
    if (command === 'ssh' && args.at(-1)?.startsWith('clean ')) { cleans.push(args.at(-1)!); return defaultChildRun('sleep', ['3600'], options); }
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };
  const reading = (name: string, cores: number): HostReading => ({ name, cores, busy: 0, steal: 0, celsius: 60, limit: 92, away: false });
  const timings: string[] = [], timeoutMs = remoteCleanMs + 120_000;
  await withEnv({ MAINWORKS_TRIAL_IMAGE: image }, async () => {
    const started = Date.now();
    const result = await runTrial(trialOptionsFixture({
      root, base: await temporaryDirectory('daily-diagnostics-finish-base'), mergeSha: sha, changedFiles: files, timeoutMs, cores: 1, run,
      onTiming: step => timings.push(step),
      remote: { hosts: ['gy-compute@box'], read: async () => [reading('this-machine', 1), reading('gy-compute@box', 8)] },
    }));
    const elapsed = Date.now() - started;
    assert.ok(timings.some(step => /^tests: shard \d+ on gy-compute@box$/.test(step)), `a shard ran on the host: ${timings.join(', ')}`);
    assert.equal(cleans.length, 1, 'the trial asked the host to clean its run');
    assert.equal(result.build, 'pass', result.logTail);
    assert.deepEqual(result.tests.failed, ['tests/fails.test.ts'], result.logTail);
    assert.ok(elapsed < remoteCleanMs + 45_000, `the verdict came ${Math.round(elapsed / 1000)} s in, against a ${timeoutMs / 1000} s deadline: the host's clean held the trial`);
  });
});

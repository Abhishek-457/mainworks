import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { TrialTimeoutError } from '../src/merge-writer/trial-log.js';
import { directTrialRunner, timingsFixtureRepo } from './helpers/merge-writer-cycle.js';

for (const stop of ['timeout', 'abort'] as const) test(`integration:trial-shard-grandchild-cannot-hang — ${stop} closes a shard whose exited parent left stdout open`, { timeout: 30_000 }, async () => {
  const files = ['tests/alpha.test.ts'];
  const fixture = await timingsFixtureRepo('shard-grandchild', files);
  await writeFile(join(fixture.root, 'scripts/run-tests.mjs'), `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[process.argv.indexOf('--durations') + 1], JSON.stringify({ file: 'tests/alpha.test.ts', passed: true, durationMs: 1 }) + '\\n');
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
console.log('grandchild=' + child.pid);
child.unref();
process.exit(0);
`);
  execFileSync('git', ['add', '.'], { cwd: fixture.root });
  execFileSync('git', ['commit', '-qm', 'shard leaves its stdout open'], { cwd: fixture.root });
  const mergeSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.root, encoding: 'utf8' }).trim();
  const controller = new AbortController(), direct = directTrialRunner();
  let pid = 0, watchdog: NodeJS.Timeout | undefined, abortTimer: NodeJS.Timeout | undefined, exceeded = false, started = 0;
  const run: ChildRun = (command, args, options) => {
    if (command !== 'node' || args[0] !== 'scripts/run-tests.mjs') return direct(command, args, options);
    started++;
    // The bound is on the tests step closing, not on the trial's cleanup after it (GY-5397).
    return Promise.resolve(defaultChildRun(command, args, { ...options, wrapper: undefined, timeoutMs: stop === 'timeout' ? 500 : 15_000,
      onStdout: chunk => {
        const match = /grandchild=(\d+)/.exec(chunk);
        if (!match) return;
        pid = Number(match[1]);
        if (stop === 'abort') abortTimer = setTimeout(() => controller.abort(new Error('trial cancelled')), 200);
        // Clean up even on the unfixed base, then fail rather than hanging this test process.
        watchdog = setTimeout(() => { exceeded = true; try { process.kill(pid, 'SIGKILL'); } catch {} }, 3_000);
      },
    })).finally(() => clearTimeout(watchdog));
  };
  try {
    const result = await runTrial({ ...fixture, mergeSha, changedFiles: files, timeoutMs: 20_000, run, retries: 0,
      cores: 1, cpu: () => null, remote: { hosts: [] }, signal: controller.signal }).then(value => value, error => error);
    assert.equal(started, 1, 'the real trial tests step launched its shard');
    assert.ok(pid > 0, 'the shard started a real grandchild');
    assert.equal(exceeded, false, 'tests step must close before the 3 second cleanup bound');
    if (stop === 'timeout') assert.ok(result instanceof TrialTimeoutError && result.phase === 'tests', String(result));
  } finally {
    clearTimeout(watchdog); clearTimeout(abortTimer);
    if (pid) try { process.kill(pid, 'SIGKILL'); } catch {}
  }
});

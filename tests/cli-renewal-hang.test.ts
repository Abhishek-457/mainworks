import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

/** The supervisor test of tests/cli.test.ts this pin runs. */
const renewalHang = 'supervisor stops a worker when renewal hangs beyond the granted lease';

// GY-3828: that test ran a 200 ms lease against real wall-clock timers while spawning a real Node subprocess, leaving only
// ~75 ms of slack before the retry window closed. Any spawn or timer delay past that slack skipped the retry window and failed
// its count. This seam injects a 130 ms idle sleep on the worker spawn (no CPU load, no lengthened timeout), the delay a loaded
// host adds, so the test still runs where it was weakest.
const slowWorkerSpawn = `
const cp = require('node:child_process');
const spawn = cp.spawn;
cp.spawn = (command, args, ...rest) => {
  if (Array.isArray(args) && args.some(arg => typeof arg === 'string' && arg.includes("process.on('SIGTERM'"))) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 130);
  }
  return spawn.call(cp, command, args, ...rest);
};
require('node:module').syncBuiltinESMExports();
`;

// GY-5152: the test asserts the GY-5083 contract, that a renewal left unanswered past its attempt bound is the control plane
// being unreachable. The base tip's test still expects the 3 requests that fit before the 200 ms lease expires, so this pin
// fails there with 34 !== 3 and passes with the fix.
test('unit:cli-renewal-hang-pinned — the renewal-hang supervisor test passes with the worker spawn delayed, and its case runs once', async () => {
  const preload = join(await temporaryDirectory('cli-renewal-hang'), 'preload.cjs');
  await writeFile(preload, slowWorkerSpawn);
  const finished = await runTests({
    args: ['--test-reporter=tap', `--test-name-pattern=${renewalHang}`, 'tests/cli.test.ts'],
    stdio: 'pipe',
    environment: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require=${preload}`.trim() },
  });
  const output = `tests/cli.test.ts with a delayed worker spawn:\n${finished.stdout.slice(-8_000)}\n${finished.stderr.slice(-2_000)}`;
  assert.equal(finished.code, 0, output);
  // A name pattern that matches no test exits 0, so the case's own passing line is required too.
  assert.ok(finished.stdout.split('\n').includes(`ok 1 - ${renewalHang}`), `the supervisor test did not run.\n${output}`);
});

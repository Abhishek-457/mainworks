import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const lockedReadTest = fileURLToPath(new URL('./locked-read.test.ts', import.meta.url));

/**
 * GY-4824: a full run of tests/locked-read.test.ts started the two locked-read:core child processes
 * (each its own Postgres cluster, seeding 1000 documents and timing its own passes) in the outer
 * suite's `before`, so they ran on the same CPUs while unit:locked-read-relative-bound timed its 401
 * locked batches. On a loaded trial host two batches went past 500 ms ('the second-longest locked
 * batch held the lock 605 ms', trial 92296dd7, 2026-12-05). The seam makes the race certain: when a
 * core child has been started by the time the bench takes its 5th and 6th row locks, it jumps the
 * clock 600 ms on each, the children's work stretching two locked batches. With the children started
 * only once the bench is done, nothing is jumped and the whole file passes.
 */
const seam = (pgUrl: string) => `
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import pg from ${JSON.stringify(pgUrl)};
const require = createRequire(import.meta.url);
const childProcess = require('node:child_process');
let coreChildren = 0, benchRowLocks = 0, stalls = 0, offsetMs = 0;
const originalNow = performance.now.bind(performance);
performance.now = () => originalNow() + offsetMs;
const originalExecFile = childProcess.execFile;
const counted = options => { if (options?.env?.MAINWORKS_LOCKED_READ_CORE_CHILD) coreChildren++; };
const patched = function (file, args, options, ...rest) { counted(options); return originalExecFile.call(this, file, args, options, ...rest); };
patched[promisify.custom] = (file, args, options) => { counted(options); return originalExecFile[promisify.custom](file, args, options); };
childProcess.execFile = patched;
syncBuiltinESMExports();
const rowLockSql = 'SELECT xmin::text AS version FROM work_items WHERE id = $1 FOR NO KEY UPDATE';
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  const result = originalQuery.apply(this, args);
  if (sql !== rowLockSql || !/^locked_read_relative/.test(this.database ?? '')) return result;
  const count = ++benchRowLocks;
  return Promise.resolve(result).then(value => {
    if ((count === 5 || count === 6) && coreChildren > 0) { offsetMs += 600; stalls++; }
    return value;
  });
};
process.on('exit', () => console.log(\`[locked-read-children-seam] benchRowLocks=\${benchRowLocks} stalls=\${stalls} coreChildren=\${coreChildren}\`));
`;

test('unit:locked-read-pinned-children — the locked-read:core children start only after unit:locked-read-relative-bound has timed its locked batches', { timeout: 300_000 }, async () => {
  const dir = await temporaryDirectory('locked-read-children-pinned');
  const seamPath = join(dir, 'seam.mjs');
  await writeFile(seamPath, seam(pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href), 'utf8');
  const { NODE_TEST_CONTEXT: _context, MAINWORKS_LOCKED_READ_CORE_CHILD: _child, ...env } = process.env;
  let output: string;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['--import', pathToFileURL(seamPath).href, '--import', 'tsx', '--test', lockedReadTest], { cwd: repoRoot, env, maxBuffer: 16 * 1024 * 1024 });
    output = stdout + stderr;
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    output = `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`;
  }
  const marker = /\[locked-read-children-seam\] benchRowLocks=(\d+) stalls=(\d+) coreChildren=(\d+)/.exec(output);
  assert.ok(marker, `the seamed run reported nothing:\n${output}`);
  const [, rowLocks, stalls, children] = marker.map(Number);
  assert.ok(rowLocks > 6, `the bench took ${rowLocks} row locks; the seam needs its 5th and 6th:\n${output}`);
  assert.equal(children, 2, `both locked-read:core children still run:\n${output}`);
  assert.match(output, /\bfail 0\b/, output);
  assert.equal(stalls, 0, `a locked-read:core child was already started while the bench timed its locked batches:\n${output}`);
});

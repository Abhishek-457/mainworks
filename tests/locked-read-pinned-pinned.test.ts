import { test } from 'node:test';
import { runRelativeBound } from './helpers/locked-read-stall.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

/**
 * GY-4266: the race, made certain. When another test runs in the child beside the bench, the seam
 * holds the bench's 6th commit transaction, with the coordination lock taken, until that test issues
 * its next query, then jumps the clock 600 ms: the sibling's synchronous seeding blocking the event
 * loop during one more locked batch. With no sibling test in the child nothing is held or jumped. On
 * the base tip the child named both core cases, so this failed on every run; it passes once the
 * child runs the bench's case alone.
 */
test('unit:locked-read-pinned-pinned — no sibling test runs beside the stalled pass, so its work cannot stretch a second locked batch', { timeout: 120_000 }, async () => {
  await runRelativeBound('locked-read-pinned-pinned', `
const bench = name => /^locked_read_relative/.test(name ?? '');
let siblingDatabases = 0, nextSiblingQuery = () => {};
hooks.query = (client, sql) => {
  const created = /^CREATE DATABASE "([^"]+)"/.exec(sql ?? '');
  if (created && !bench(created[1])) siblingDatabases++;
  if (client.database && client.database !== 'postgres' && !bench(client.database)) nextSiblingQuery();
};
hooks.commitLock = (count, value) => {
  if (count !== 6 || siblingDatabases === 0) return value;
  return new Promise(resolve => { nextSiblingQuery = () => { nextSiblingQuery = () => {}; offsetMs += 600; resolve(value); }; });
};
`);
});

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const flakyFile = fileURLToPath(new URL('./locked-read-pinned.test.ts', import.meta.url));
const innerTest = fileURLToPath(new URL('./locked-read.test.ts', import.meta.url));
const PAUSE_MS = 520;

/**
 * GY-4804: `tests/locked-read-pinned.test.ts` failed in GY-4744's merge trial on b599d84ae00f (12-03;
 * the first reconcile tick took 7.4 s on a build machine at load 46) and passed on its rerun. Under
 * that file's own seam a real pause of the host on one locked hold of `unit:locked-read-relative-bound`
 * reached the 500 ms bounds: the opening read was never taken off the clock, and only one other
 * commit ever was.
 *
 * This preload reaches the real `tests/locked-read.test.ts` process through the file it tests: the
 * file hands its environment down, so `NODE_OPTIONS` loads this seam in every process it starts,
 * beneath the stall seam the file installs. It acts only in the process a test runner spawned for
 * that file (`NODE_TEST_CONTEXT` is set there, and the outer file strips it from the runner it
 * starts itself), so only that process writes the report. With zero host load it blocks there for
 * `PAUSE_MS` on the pass's first opening read and on its 7th and 9th commits, beside the 5th the
 * file's own seam stalls, and records what it paused. The file passes only when its verdict
 * follows the stalls its seam injects alone.
 */
const hostPauseSeam = (pgUrl: string, report: string) => `
import pg from ${JSON.stringify(pgUrl)};
import { writeFileSync } from 'node:fs';
if (process.env.NODE_TEST_CONTEXT && process.argv[1] === ${JSON.stringify(innerTest)}) {
  const rowLockSql = 'SELECT xmin::text AS version FROM work_items WHERE id = $1 FOR NO KEY UPDATE';
  const openingSql = 'SELECT w.id, w.number, w.xmin::text AS version, COALESCE(i.settled AND i.summary IS NOT NULL, false) AS settled';
  const pausedCommits = new Set([7, 9]);
  const pauses = { openingReads: 0, commits: 0 };
  let rowLocks = 0;
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${PAUSE_MS});
  const originalQuery = pg.Client.prototype.query;
  pg.Client.prototype.query = function (...args) {
    const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    const result = originalQuery.apply(this, args);
    if (sql === rowLockSql) {
      if (!pausedCommits.has(++rowLocks)) return result;
      return Promise.resolve(result).then(value => { pauses.commits++; pause(); return value; });
    }
    if (sql?.startsWith(openingSql) && pauses.openingReads === 0) {
      pauses.openingReads++;
      return Promise.resolve(result).then(value => { pause(); return value; });
    }
    return result;
  };
  process.on('exit', () => { writeFileSync(${JSON.stringify(report)}, JSON.stringify(pauses)); });
}
`;

test('unit:locked-read-pinned-pinned — a host pause on the opening read or on two commits beside the stalled one never fails tests/locked-read-pinned.test.ts', async () => {
  const dir = await temporaryDirectory('locked-read-pinned-pinned-pause');
  const report = join(dir, 'pauses.json');
  const seamPath = join(dir, 'host-pause.mjs');
  await writeFile(seamPath, hostPauseSeam(pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href, report), 'utf8');
  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  let output = '';
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', 'tsx', '--test', flakyFile],
      { cwd: repoRoot, env: { ...childEnv, NODE_OPTIONS: `${childEnv.NODE_OPTIONS ?? ''} --import=${pathToFileURL(seamPath).href}`.trim() }, maxBuffer: 10 * 1024 * 1024 },
    );
    output = stdout + stderr;
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    assert.fail(`tests/locked-read-pinned.test.ts failed while the host paused a locked hold:\n${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`);
  }
  assert.match(output, /\bpass 2\b/, output);
  assert.match(output, /\bfail 0\b/, output);
  assert.deepEqual(JSON.parse(await readFile(report, 'utf8')), { openingReads: 1, commits: 2 }, `the pauses reached unit:locked-read-relative-bound:\n${output}`);
});

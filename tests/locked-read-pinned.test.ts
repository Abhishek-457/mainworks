import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { startPostgres } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const lockedReadTest = fileURLToPath(new URL('./locked-read.test.ts', import.meta.url));
const RELATIVE_BOUND_ONLY = '--test-name-pattern=^unit:locked-read-relative-bound';

/**
 * GY-4181, GY-4527, GY-4759 & GY-4804:
 * - GY-4181: `unit:locked-read-relative-bound` failed in GY-4138's merge trial on 2cb4cc88fa31 with
 *   `the longest batch held the lock 958 ms against a 250 ms budget` and passed on rerun. It now
 *   bounds the opening read on its own and every locked batch beyond a single transient outlier.
 * - GY-4527: `unit:locked-read-relative-bound` failed in GY-4524's merge trial on e8b9b2e88aa5 with
 *   `the second-longest locked batch held the lock 752 ms against a 250 ms budget (longest 959 ms
 *   over 401 locked batches)` and passed on rerun. While `locked-read:core`'s children stripped
 *   `MAINWORKS_TEST_DATABASE_URL`, `unit:locked-read-relative-bound` still ran on the shard's
 *   shared Postgres cluster, where concurrent trial test files contending on shared_buffers, WAL,
 *   and connections can stall two of its 401 commit transactions past 500 ms.
 * - GY-4759, GY-4804: `unit:locked-read-pinned` failed in GY-4727's and GY-4744's merge trials on
 *   12-03 (539 ms as the second-longest batch; a 7.4 s first tick on a build machine at load 46) and
 *   passed on each rerun. The host's own pause on one locked hold reached those 500 ms bounds through
 *   this seam, so the seamed run judged the host, not the test. GY-4759 took one paused commit off
 *   the clock; the opening read and a second paused commit still failed it.
 *
 * This preload seam on `pg.Client.prototype.query` reproduces both conditions with zero host load
 * and zero sleep, and keeps the verdict to the stalls it injects:
 * 1. If `unit:locked-read-relative-bound` queries the shared `MAINWORKS_TEST_DATABASE_URL` port,
 *   the seam shifts `performance.now()` by 959 ms on the 5th commit lock and 752 ms on the 6th
 *   commit lock (after `started` is recorded, before `finally` reads elapsed time), reproducing
 *   GY-4524's exact failure on the base tip on every run.
 * 2. On its own dedicated cluster (port !== sharedPort), zero queries hit the shared cluster and
 *   the seam still injects GY-4181's single 958 ms stall on the 5th commit transaction, verifying
 *   both shared-cluster isolation and single-outlier tolerance.
 * 3. Every hold of an advisory transaction lock on that cluster — the opening read, and each commit
 *   from the try-lock that admitted it or its wait for the lock to its COMMIT or ROLLBACK — reads as
 *   the test's clock saw it run up to 490 ms. Whatever the host paused past that comes off the clock
 *   (`performance.now()` stays monotonic), on as many holds as the host pauses. A commit carrying an
 *   injected stall and every query on the shared cluster are never adjusted.
 */
const lockedReadSeam = (pgUrl: string, sharedPort: number) => `
import pg from ${JSON.stringify(pgUrl)};
const sharedPort = ${sharedPort};
const rowLockSql = 'SELECT xmin::text AS version FROM work_items WHERE id = $1 FOR NO KEY UPDATE';
const tryLockSql = 'SELECT pg_try_advisory_xact_lock($1) AS ok';
const waitLockSql = 'SELECT pg_advisory_xact_lock($1)';
const PAUSE_THRESHOLD_MS = 490;
const ABSORBED_FLOOR_MS = 50;
let offsetMs = 0;
const originalNow = performance.now.bind(performance);
let lastReportedNow = originalNow();
let activeHold = null;
let hostPausesAbsorbed = 0;
const beginHold = () => { activeHold = { startReported: null, isInjected: false, absorbed: false }; };
performance.now = () => {
  const realNow = originalNow();
  let candidate = realNow + offsetMs;
  if (activeHold) {
    if (activeHold.startReported === null) {
      activeHold.startReported = Math.max(lastReportedNow, candidate);
    } else if (!activeHold.isInjected) {
      const elapsed = candidate - activeHold.startReported;
      if (elapsed >= PAUSE_THRESHOLD_MS) {
        if (!activeHold.absorbed) {
          activeHold.absorbed = true;
          hostPausesAbsorbed++;
        }
        const target = Math.max(lastReportedNow, activeHold.startReported + ABSORBED_FLOOR_MS);
        offsetMs -= candidate - target;
        candidate = target;
      }
    }
  }
  const reported = Math.max(lastReportedNow, candidate);
  lastReportedNow = reported;
  return reported;
};

let sharedQueries = 0;
let sharedCommits = 0;
let isolatedCommits = 0;
let stalled = false;
let singleStallInjected = false;
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const port = Number(this.port ?? this.connectionParameters?.port);
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  const result = originalQuery.apply(this, args);
  if (port === sharedPort) {
    sharedQueries++;
    if (sql === rowLockSql) {
      const count = ++sharedCommits;
      return Promise.resolve(result).then(value => {
        if (count === 5) { offsetMs += 959; stalled = true; }
        else if (count === 6) { offsetMs += 752; stalled = true; }
        return value;
      });
    }
  } else {
    if (sql === tryLockSql) {
      return Promise.resolve(result).then(value => {
        if (value?.rows?.[0]?.ok) beginHold();
        return value;
      });
    }
    if (sql === waitLockSql) return Promise.resolve(result).then(value => { beginHold(); return value; });
    if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      activeHold = null;
    } else if (sql === rowLockSql) {
      const count = ++isolatedCommits;
      return Promise.resolve(result).then(value => {
        if (count === 5) {
          offsetMs += 958;
          singleStallInjected = true;
          if (activeHold) activeHold.isInjected = true;
        }
        return value;
      });
    }
  }
  return result;
};
process.on('exit', () => {
  console.log(\`[locked-read-seam] sharedQueries=\${sharedQueries} stalled=\${stalled} singleStallInjected=\${singleStallInjected} hostPausesAbsorbed=\${hostPausesAbsorbed}\`);
});
`;

test('unit:locked-read-pinned — unit:locked-read-relative-bound isolates itself from shared-cluster stalls and still tolerates a single 958 ms transient stall', { timeout: 120_000 }, async () => {
  const shared = await startPostgres();
  try {
    const sharedPort = Number(new URL(shared.url).port);
    const dir = await temporaryDirectory('locked-read-pinned');
    const seamPath = join(dir, 'inject-stall.mjs');
    const pgUrl = pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href;
    await writeFile(seamPath, lockedReadSeam(pgUrl, sharedPort), 'utf8');
    const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
    let output = '';
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ['--import', pathToFileURL(seamPath).href, '--import', 'tsx', '--test', RELATIVE_BOUND_ONLY, lockedReadTest],
        { cwd: repoRoot, env: { ...childEnv, MAINWORKS_TEST_DATABASE_URL: shared.url }, maxBuffer: 10 * 1024 * 1024 },
      );
      output = stdout + stderr;
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string };
      assert.fail(`unit:locked-read-relative-bound failed under shared-cluster/single-stall seam:\n${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`);
    }
    assert.match(output, /\bpass 1\b/, output);
    assert.match(output, /\bfail 0\b/, output);
    assert.match(
      output,
      /\[locked-read-seam\] sharedQueries=0 stalled=false singleStallInjected=true/,
      `unit:locked-read-relative-bound must not share MAINWORKS_TEST_DATABASE_URL and must survive a single 958 ms stall:\n${output}`,
    );
  } finally {
    await shared.stop();
  }

  // Keep the opening-read and second-longest locked-batch bounds intact in tests/locked-read.test.ts.
  const source = readFileSync(lockedReadTest, 'utf8');
  assert.match(source, /assert\.ok\(batches\[0\]\.ms < engine\.reconcileBatchMs \+ 250\b/, 'locked-read keeps the opening-read bound');
  assert.match(source, /assert\.ok\(secondWorst < engine\.reconcileBatchMs \+ 250\b/, 'locked-read keeps the second-longest locked-batch bound');
});

test('unit:locked-read-pinned-host-pause — the seam takes every real host pause off a locked hold\'s clock on the test\'s own cluster, and only the injected 958 ms stall stays', async () => {
  const dir = await temporaryDirectory('locked-read-pinned-host-pause');
  const sharedPort = 54399;
  const isolatedPort = 54400;
  const fakePgPath = join(dir, 'fake-pg.mjs');
  const seamPath = join(dir, 'seam.mjs');
  const harnessPath = join(dir, 'harness.mjs');
  // The try-lock of each hold REFUSED_COMMITS names is refused, as a held coordination lock refuses a write's.
  await writeFile(fakePgPath, `
const refused = new Set((process.env.REFUSED_COMMITS ?? '').split(',').filter(Boolean).map(Number));
let tryLocks = 0;
export class Client {
  constructor(port) { this.port = port; }
  async query(sql) {
    if (sql === 'SELECT pg_try_advisory_xact_lock($1) AS ok') return { rows: [{ ok: !refused.has(++tryLocks) }] };
    return { rows: [{ version: '1' }] };
  }
}
export default { Client };
`, 'utf8');
  await writeFile(seamPath, lockedReadSeam(pathToFileURL(fakePgPath).href, sharedPort), 'utf8');
  await writeFile(harnessPath, `
import assert from 'node:assert/strict';
import pg from ${JSON.stringify(pathToFileURL(fakePgPath).href)};

const rowLockSql = 'SELECT xmin::text AS version FROM work_items WHERE id = $1 FOR NO KEY UPDATE';
const tryLockSql = 'SELECT pg_try_advisory_xact_lock($1) AS ok';
const waitLockSql = 'SELECT pg_advisory_xact_lock($1)';
const scenario = process.env.SCENARIO;
const numbers = name => new Set((process.env[name] ?? '').split(',').filter(Boolean).map(Number));
const pauseCommits = numbers('PAUSE_COMMITS'), refusedCommits = numbers('REFUSED_COMMITS'), waitingCommits = numbers('WAITING_COMMITS');

// Advance real wall clock via a short busy-wait helper when simulating a real host pause.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const port = scenario === 'shared' ? ${sharedPort} : ${isolatedPort};
const client = new pg.Client(port);
const holds = [];
let prevNow = performance.now();
for (let commit = 1; commit <= 10; commit++) {
  // Each hold takes the coordination lock as the store does: the opening read waits for it right after BEGIN,
  // and a write tries it first, waiting only when a holder refuses it.
  if (waitingCommits.has(commit)) await client.query(waitLockSql, [1]);
  else if (!(await client.query(tryLockSql, [1])).rows[0].ok) await client.query(waitLockSql, [1]);
  const started = performance.now();
  assert.ok(started >= prevNow, 'clock stays monotonic at commit start');
  prevNow = started;
  await client.query(rowLockSql, ['id']);
  if (pauseCommits.has(commit)) sleepSync(520);
  const ended = performance.now();
  assert.ok(ended >= prevNow, 'clock stays monotonic at commit end');
  prevNow = ended;
  holds.push(ended - started);
  await client.query('COMMIT');
}
const sorted = [...holds].sort((a, b) => b - a);
console.log(JSON.stringify({ holds, longest: sorted[0], secondWorst: sorted[1] }));
`, 'utf8');

  const runScenario = async (scenario: string, variables: Record<string, number[]>) => {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', pathToFileURL(seamPath).href, harnessPath],
      { cwd: repoRoot, env: { ...process.env, SCENARIO: scenario, ...Object.fromEntries(Object.entries(variables).map(([name, commits]) => [name, commits.join(',')])) } },
    );
    const out = stdout + stderr;
    const jsonLine = out.split('\n').find(line => line.startsWith('{'));
    assert.ok(jsonLine, `missing harness JSON output:\n${out}`);
    return { data: JSON.parse(jsonLine) as { holds: number[]; longest: number; secondWorst: number }, out };
  };

  // 1. One real host pause after the injected 958 ms stall (commit 8) comes off the clock; commit 5 stays >= 958 ms.
  const oneAfter = await runScenario('isolated', { PAUSE_COMMITS: [8] });
  assert.ok(oneAfter.data.holds[4] >= 958, `commit 5 must keep its 958 ms injected stall: ${oneAfter.data.holds[4]}`);
  assert.ok(oneAfter.data.secondWorst < 500, `one real host pause besides the injected stall must stay under 500 ms: ${oneAfter.data.secondWorst}`);
  assert.match(oneAfter.out, /\[locked-read-seam\] sharedQueries=0 stalled=false singleStallInjected=true hostPausesAbsorbed=1/);

  // 2. One real host pause before the injected 958 ms stall (commit 2) comes off the clock; commit 5 stays >= 958 ms.
  const oneBefore = await runScenario('isolated', { PAUSE_COMMITS: [2] });
  assert.ok(oneBefore.data.holds[4] >= 958, `commit 5 must keep its 958 ms injected stall: ${oneBefore.data.holds[4]}`);
  assert.ok(oneBefore.data.secondWorst < 500, `one real host pause before commit 5 must stay under 500 ms: ${oneBefore.data.secondWorst}`);
  assert.match(oneBefore.out, /\[locked-read-seam\] sharedQueries=0 stalled=false singleStallInjected=true hostPausesAbsorbed=1/);

  // 3. A second real host pause besides the injected stall (commits 7 and 8) comes off the clock like the first:
  //    the host's pauses never decide the run, and commit 5 still carries the one stall that does.
  const twoPauses = await runScenario('isolated', { PAUSE_COMMITS: [7, 8] });
  assert.ok(twoPauses.data.holds[4] >= 958, `commit 5 must keep its 958 ms injected stall: ${twoPauses.data.holds[4]}`);
  assert.ok(twoPauses.data.secondWorst < 500, `every real host pause besides the injected stall must stay under 500 ms: ${twoPauses.data.secondWorst}`);
  assert.match(twoPauses.out, /\[locked-read-seam\] sharedQueries=0 stalled=false singleStallInjected=true hostPausesAbsorbed=2/);

  // 4. A real pause on a hold that waits for the lock, as the opening read does (commit 3), comes off the clock.
  const openingRead = await runScenario('isolated', { WAITING_COMMITS: [3], PAUSE_COMMITS: [3] });
  assert.ok(openingRead.data.holds[4] >= 958, `commit 5 must keep its 958 ms injected stall: ${openingRead.data.holds[4]}`);
  assert.ok(openingRead.data.holds[2] < 500, `a real host pause on a hold that waits for the lock must come off the clock: ${openingRead.data.holds[2]}`);
  assert.match(openingRead.out, /\[locked-read-seam\] sharedQueries=0 stalled=false singleStallInjected=true hostPausesAbsorbed=1/);

  // 5. A write whose try-lock is refused and that then waits (commit 4) is one hold: its real pause comes off the clock.
  const contended = await runScenario('isolated', { REFUSED_COMMITS: [4], PAUSE_COMMITS: [4] });
  assert.ok(contended.data.holds[4] >= 958, `commit 5 must keep its 958 ms injected stall: ${contended.data.holds[4]}`);
  assert.ok(contended.data.holds[3] < 500, `a real host pause on a write that waited for the lock must come off the clock: ${contended.data.holds[3]}`);
  assert.match(contended.out, /\[locked-read-seam\] sharedQueries=0 stalled=false singleStallInjected=true hostPausesAbsorbed=1/);

  // 6. Inverse: shared-cluster holds are never adjusted: commits 5 and 6 still trigger the GY-4527 failure.
  const shared = await runScenario('shared', {});
  assert.ok(shared.data.longest >= 959, `shared commit 5 must stall >= 959 ms: ${shared.data.longest}`);
  assert.ok(shared.data.secondWorst >= 752, `shared commit 6 must stall >= 752 ms: ${shared.data.secondWorst}`);
  assert.match(shared.out, /\[locked-read-seam\] sharedQueries=\d+ stalled=true singleStallInjected=false hostPausesAbsorbed=0/);
});

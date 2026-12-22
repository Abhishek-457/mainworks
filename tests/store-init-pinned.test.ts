import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const storeInitTest = fileURLToPath(new URL('./store-init.test.ts', import.meta.url));

/**
 * GY-4743: preload seam reproducing the watchdog-cut race in `tests/store-init.test.ts`.
 *
 * The watchdog subtest used a blind one-shot `setTimeout(..., 300)` to terminate the backend with
 * `application_name = 'mainworks migration watchdog'`. When the watchdog's `SET application_name`
 * takes longer than 300 ms to register, that one-shot query terminates zero backends, the watchdog
 * survives to the 1,500 ms deadline, and the migration fails with `gave up after 1500 ms waiting
 * for a lock` instead of `lost the connection its lock-wait watchdog needs`.
 *
 * This seam delays only `SET application_name = 'mainworks migration watchdog'` on the `watchdog`
 * database by 400 ms. On the unfixed base tip the subtest fails on every run; once the test waits
 * on the observable watchdog/lock-wait state in `pg_stat_activity` instead of a blind 300 ms timer,
 * it terminates the watchdog after registration and passes within the existing 2,300 ms bound.
 */
const watchdogRegistrationDelaySeam = (pgUrl: string, delayMs: number) => `
import pg from ${JSON.stringify(pgUrl)};
const delayMs = ${delayMs};
const watchdogDb = /^store_init_watchdog_/;
let delayed = 0;
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const database = String(this.database ?? this.connectionParameters?.database ?? '');
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  if (watchdogDb.test(database) && typeof sql === 'string' && sql.includes("SET application_name = 'mainworks migration watchdog'")) {
    delayed++;
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        Promise.resolve(originalQuery.apply(this, args)).then(resolve, reject);
      }, delayMs);
    });
  }
  return originalQuery.apply(this, args);
};
process.on('exit', () => {
  console.log(\`[store-init-watchdog-seam] delayed=\${delayed}\`);
});
`;

async function runWatchdogSubtestUnderSeam(delayMs: number) {
  const dir = await temporaryDirectory('store-init-watchdog-seam');
  const seamPath = join(dir, 'watchdog-delay-seam.mjs');
  const pgUrl = pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href;
  await writeFile(seamPath, watchdogRegistrationDelaySeam(pgUrl, delayMs), 'utf8');
  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        '--import', pathToFileURL(seamPath).href,
        '--import', 'tsx',
        '--test',
        '--test-name-pattern', 'watchdog loses its connection',
        storeInitTest,
      ],
      { cwd: repoRoot, env: childEnv, maxBuffer: 10 * 1024 * 1024 },
    );
    return { ok: true as const, output: stdout + stderr };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false as const, output: `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}` };
  }
}

test('unit:store-init-pinned — watchdog subtest waits for observable watchdog registration instead of racing a blind 300 ms timer', { timeout: 90_000 }, async () => {
  const result = await runWatchdogSubtestUnderSeam(400);
  assert.ok(result.ok, `tests/store-init.test.ts watchdog subtest failed when watchdog registration took 400 ms:\n${result.output}`);
  assert.match(result.output, /\bpass 1\b/);
  assert.match(result.output, /\bfail 0\b/);
  assert.match(result.output, /\[store-init-watchdog-seam\] delayed=[1-9]\d*/, `seam did not intercept watchdog registration:\n${result.output}`);
});

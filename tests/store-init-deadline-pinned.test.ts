import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { startPostgres } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const storeInitTest = fileURLToPath(new URL('./store-init.test.ts', import.meta.url));

/**
 * GY-4769: preload seam reproducing the shared-cluster DDL contention flake in
 * `tests/store-init.test.ts`, where the three shared-deadline migration subtests
 * (`deadline`, `statements`, `watchdog`) exceed their 2,300 ms wall-clock ceiling
 * under concurrent Postgres load.
 *
 * When those subtests run on the shard's shared Postgres cluster (`MAINWORKS_TEST_DATABASE_URL`),
 * this seam stalls their migration queries on the shared port by 900 ms (pushing a 1,500 ms
 * deadline past 2,300 ms). It also tracks whether any two deadline databases run migration DDL
 * concurrently on the same Postgres port. Once the deadline subtests run sequentially on their
 * own dedicated `startPostgres()` cluster, zero deadline queries hit the shared port, no
 * concurrent DDL overlaps on the dedicated cluster, and all three 2,300 ms assertions hold.
 */
const sharedDeadlineContentionSeam = (pgUrl: string, sharedPort: number, stallMs: number) => `
import pg from ${JSON.stringify(pgUrl)};
const sharedPort = ${sharedPort};
const stallMs = ${stallMs};
const deadlineDb = /^store_init_(deadline|statements|watchdog)_/;
let sharedDeadlineQueries = 0;
let stalled = false;
let overlappingDedicatedDdl = false;
const activeDedicatedByPort = new Map();
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const port = Number(this.port ?? this.connectionParameters?.port);
  const database = String(this.database ?? this.connectionParameters?.database ?? '');
  const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  const isDeadlineDb = deadlineDb.test(database);
  const isMigrationProbe = typeof sql === 'string' && sql.includes("to_regclass('mainworks_schema')");
  const isDedicatedDdl = port !== sharedPort && isDeadlineDb && typeof sql === 'string' && /\\b(CREATE|ALTER|DROP|COMMENT)\\b/i.test(sql);
  if (isDedicatedDdl) {
    const active = activeDedicatedByPort.get(port) ?? new Set();
    if (active.size > 0 && !active.has(database)) overlappingDedicatedDdl = true;
    active.add(database);
    activeDedicatedByPort.set(port, active);
  }
  const result = originalQuery.apply(this, args);
  const release = () => {
    if (isDedicatedDdl) activeDedicatedByPort.get(port)?.delete(database);
  };
  if (port === sharedPort && isDeadlineDb) {
    sharedDeadlineQueries++;
    if (isMigrationProbe) {
      stalled = true;
      return Promise.resolve(result).then(value => new Promise(resolve => setTimeout(() => { release(); resolve(value); }, stallMs)), err => { release(); throw err; });
    }
  }
  return Promise.resolve(result).then(value => { release(); return value; }, err => { release(); throw err; });
};
process.on('exit', () => {
  console.log(\`[store-init-seam] sharedDeadlineQueries=\${sharedDeadlineQueries} stalled=\${stalled} overlappingDedicatedDdl=\${overlappingDedicatedDdl}\`);
});
`;

async function runStoreInitUnderSharedSeam(sharedUrl: string) {
  const sharedPort = Number(new URL(sharedUrl).port);
  const dir = await temporaryDirectory('store-init-deadline-seam');
  const seamPath = join(dir, 'shared-deadline-seam.mjs');
  const pgUrl = pathToFileURL(join(repoRoot, 'node_modules/pg/esm/index.mjs')).href;
  await writeFile(seamPath, sharedDeadlineContentionSeam(pgUrl, sharedPort, 900), 'utf8');
  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', pathToFileURL(seamPath).href, '--import', 'tsx', '--test', storeInitTest],
      { cwd: repoRoot, env: { ...childEnv, MAINWORKS_TEST_DATABASE_URL: sharedUrl }, maxBuffer: 10 * 1024 * 1024 },
    );
    return { ok: true as const, output: stdout + stderr };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false as const, output: `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}` };
  }
}

test('unit:store-init-deadline-pinned — store-init deadline subtests run without concurrent DDL on the shared Postgres cluster and keep every 2,300 ms bound intact', { timeout: 60_000 }, async () => {
  const shared = await startPostgres();
  try {
    const result = await runStoreInitUnderSharedSeam(shared.url);
    assert.ok(result.ok, `tests/store-init.test.ts failed when the shared cluster stalled:\n${result.output}`);
    assert.match(result.output, /\bpass 12\b/);
    assert.match(result.output, /\bfail 0\b/);
    assert.match(
      result.output,
      /\[store-init-seam\] sharedDeadlineQueries=0 stalled=false overlappingDedicatedDdl=false/,
      `deadline subtests must not share MAINWORKS_TEST_DATABASE_URL or overlap DDL on their dedicated cluster:\n${result.output}`,
    );
  } finally {
    await shared.stop();
  }

  // Every 2,300 ms deadline ceiling in tests/store-init.test.ts stays intact (no ceiling raised).
  const source = readFileSync(new URL('./store-init.test.ts', import.meta.url), 'utf8');
  const ceilings = source.match(/assert\.ok\(boot\.ms < 2300,/g) ?? [];
  assert.equal(ceilings.length, 3, 'all three shared-deadline subtests keep their 2,300 ms ceiling');
});

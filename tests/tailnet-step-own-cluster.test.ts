// GY-4733: the 21:32Z trial of 9195b094 showed smoke step 72's Postgres connections terminated right
// after fixture:start ('terminating connection due to administrator command') and the process alive to
// the 120 s kill, so the trial could only say "the command did not finish within 120 s". Two changes,
// none of which changes an assertion of the step's test:
// - the tailnet step starts and stops its own Postgres (startPostgres) instead of using the helper's
//   process-wide cluster, and its server's lines join the step's output, so a trial shows what the
//   server did and not only what the store saw;
// - its teardown closes the store and stops that cluster, on every exit of the test;
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { databaseUrl, startPostgres } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const fast = join(root, 'tests', 'helpers', 'run-fast.mjs'), tailnet = join(root, 'tests', 'install-reached-only-on-its-tailnet.test.ts');
// The full workload builds the cold template; the failure run reuses it, with a fresh owned cluster.
let stepTmpdir: Promise<string> | undefined;
/** The e2e step's environment: the host basics and the target, as src/e2e/steps.ts stepEnvironment gives a command step. */
async function stepEnvironment() {
  // Reproduce the trial shard's long TMPDIR: its serve.sock path exceeded sockaddr_un.
  const tmp = await (stepTmpdir ??= temporaryDirectory('tailnet-step-env-'.padEnd(108, 'x'), '/tmp'));
  assert.equal(Buffer.byteLength(tmp), 120, 'the trial has a 120-byte TMPDIR');
  return { PATH: process.env.PATH!, HOME: process.env.HOME!, LANG: process.env.LANG ?? 'C.UTF-8', TMPDIR: tmp, TARGET_URL: 'http://127.0.0.1:4310' };
}
const at = (lines: readonly string[], pattern: RegExp) => { const index = lines.findIndex(line => pattern.test(line)); assert.ok(index >= 0, `${pattern} is in the step's output; got:\n${lines.join('\n')}`); return index; };

test('unit:tailnet-step-own-cluster — the step\'s Postgres is its own: it starts after served-install:start, is ready before served-install:ready, and shuts down inside the test\'s teardown, its lines in the step\'s output', async () => {
  const probe = await temporaryDirectory('tailnet-socket-path');
  const socketRecord = join(probe, 'socket-path.txt');
  const preload = join(probe, 'record-socket.mjs');
  await writeFile(preload, `import { Server } from 'node:net';
import { writeFileSync } from 'node:fs';
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  if (typeof args[0] === 'string' && args[0].endsWith('/serve.sock')) writeFileSync(${JSON.stringify(socketRecord)}, args[0]);
  return listen.apply(this, args);
};
`);
  const run = await promisify(execFile)(process.execPath, ['--import', preload, fast, tailnet], { cwd: root, timeout: 90_000, env: await stepEnvironment(), maxBuffer: 16 << 20 });
  const socketPath = await readFile(socketRecord, 'utf8');
  assert.ok(Buffer.byteLength(socketPath) < 104, `socket path stays under 104 bytes with a 120-byte TMPDIR: ${socketPath}`);
  const lines = `${run.stdout}\n${run.stderr}`.split('\n');
  const started = at(lines, /tailnet-phase .*served-install:start$/);
  const ready = at(lines, /\[postgres\] .*database system is ready to accept connections/);
  assert.ok(started < ready && ready < at(lines, /tailnet-phase .*served-install:ready$/), 'the cluster the step started is the one served-install uses');
  const teardown = at(lines, /tailnet-phase .*teardown:start$/), done = at(lines, /tailnet-phase .*teardown:done$/);
  assert.ok(teardown < at(lines, /\[postgres\] .*received fast shutdown request/) && at(lines, /\[postgres\] .*database system is shut down/) < done, 'the test itself stops its cluster');
  assert.match(run.stdout, /pass 1/, run.stdout);
  assert.equal(lines.filter(line => /database system is ready to accept connections/.test(line)).length, 1, 'one cluster serves the step');
  assert.equal(lines.some(line => /\[store\] database connection lost/.test(line)), false, 'nothing terminates the store\'s connections');
});

test('unit:database-url-own-cluster — cloned databases stay on the caller cluster and isolate writes and teardown', async () => {
  const cluster = await startPostgres();
  let url = '';
  try {
    url = await databaseUrl('own_cluster', { migrated: true, cluster: cluster.url });
    assert.equal(new URL(url).port, new URL(cluster.url).port, 'the database sits on the caller cluster');
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query('CREATE TABLE owned_value (value integer)');
      await client.query('INSERT INTO owned_value VALUES (42)');
      const sibling = await databaseUrl('sibling_clone', { migrated: true, cluster: cluster.url });
      const other = new pg.Client({ connectionString: sibling });
      await other.connect();
      try {
        assert.equal((await other.query("SELECT to_regclass('owned_value') AS name")).rows[0].name, null);
      } finally { await other.end(); }
      const admin = new pg.Client({ connectionString: cluster.url });
      await admin.connect();
      try { await admin.query(`DROP DATABASE "${new URL(sibling).pathname.slice(1)}" WITH (FORCE)`); }
      finally { await admin.end(); }
      assert.equal((await client.query('SELECT value FROM owned_value')).rows[0].value, 42, 'cloning and tearing down a sibling leaves the owned connection and writes intact');
      await client.query('DELETE FROM owned_value');
      assert.equal((await client.query('SELECT count(*)::int AS n FROM owned_value')).rows[0].n, 0);
    } finally { await client.end(); }
  } finally { await cluster.stop(); }
  const stopped = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1000 });
  try { await assert.rejects(stopped.connect(), /ECONNREFUSED/); }
  finally { await stopped.end(); }
});

// Fail where the trial failed: after the served install exists but before its socket fixture is ready.
test('unit:tailnet-fixture-failure — a socket setup failure closes the install and its database without a forced exit', async () => {
  const directory = await temporaryDirectory('tailnet-fixture-failure');
  const preload = join(directory, 'socket-failure.mjs');
  await writeFile(preload, `import { Server } from 'node:net';
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  if (typeof args[0] === 'string' && args[0].endsWith('/serve.sock')) throw new Error('injected socket setup failure');
  return listen.apply(this, args);
};
`);
  const result = await promisify(execFile)(process.execPath, ['--import', preload, fast, tailnet], {
    cwd: root, timeout: 20_000, env: await stepEnvironment(), maxBuffer: 16 << 20,
  }).then(() => { throw new Error('the fixture failure must fail the test'); }, error => error);
  assert.equal(result.killed, false, `cleanup exits without a timeout: ${result.stdout}${result.stderr}`);
  assert.equal(result.code, 1, 'the test reports its failure');
  assert.match(result.stdout, /injected socket setup failure/);
  assert.match(result.stderr, /teardown:done/);
  assert.match(result.stderr, /database system is shut down/);
});

// GY-4052: e2e:smoke's take-turns step failed on main and passed on its re-run. The test took the host's
// real image lock, so whenever another process held it — a real deploy, a trial image build, or the
// bad-blob test running beside it in the same smoke step — both fixture installs waited on that holder and
// either could build first. This test injects that one condition: another install holds the image lock
// under the lock root the test inherits, until the second fixture install reports it is waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { controlPlaneRecordPath, readControlPlaneRecord } from '../src/deploy-watch.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { imageLock, withHostLock } from '../src/host-lock.js';
import { startCluster, type LocalPaths } from '../src/install/local-runtime.js';
import { parseCase, type CaseFile, type E2eStep } from '../src/e2e/case.js';
import { answerLaneRequest, laneRequest, relayLane, runCases, type LaneAnswer } from '../src/e2e/runner.js';
import { runProcess } from '../src/e2e/steps.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { listen } from './helpers/http-server.js';
import { withDatabase } from './helpers/postgres.js';
import { compactLedger } from '../src/store/compaction.js';

const file = fileURLToPath(new URL('./two-installs-deploy-builds-take-turns.test.ts', import.meta.url));

test('unit:e2e-smoke-pinned — the take-turns step passes while another install holds the host image lock', { timeout: 90_000 }, async () => {
  const [locks, scratch] = await Promise.all([temporaryDirectory('smoke-pinned-locks'), temporaryDirectory('smoke-pinned-tmp')]);
  await withEnv({ MAINWORKS_LOCK_ROOT: locks }, async () => {
    const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
    let output = '';
    let exited!: Promise<number | null>;
    await withHostLock(imageLock, async () => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--test', '--test-name-pattern=start one second apart', file], {
        env: { ...environment, TMPDIR: scratch }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      exited = new Promise<number | null>(resolve => child.once('exit', resolve));
      let done = false;
      void exited.then(() => { done = true; });
      const huckWaits = () => readdirSync(scratch).some(name => name.includes('take-turns-huck-') && !!readControlPlaneRecord(controlPlaneRecordPath(join(scratch, name)))?.waiting);
      while (!done && !huckWaits()) await delay(50);
    }, { holder: 'another install' });
    assert.equal(await exited, 0, output);
  });
});

// GY-4174: e2e:smoke's install-move-host step timed out at 120 s on 8fe9f13c3e56 and passed on its
// re-run. startCluster checked `text.includes('database system is ready to accept connections')` on
// each individual pipe chunk instead of the accumulated output, so whenever the readiness line was
// split across two data events, startCluster hung forever while Postgres stayed alive.
test('unit:e2e-smoke-pinned — startCluster resolves when Postgres readiness spans two stderr chunks', { timeout: 10_000 }, async () => {
  const dir = await temporaryDirectory('smoke-pinned-cluster');
  const fakePostgres = join(dir, 'fake-postgres');
  await writeFile(fakePostgres, [
    '#!/usr/bin/env node',
    "process.stderr.write('2026-11-28 19:22:00.000 UTC [1] LOG:  database system is ready ');",
    "setTimeout(() => { process.stderr.write('to accept connections\\n'); }, 50);",
    'const idle = setTimeout(() => process.exit(0), 2_000);',
    "process.on('SIGINT', () => { clearTimeout(idle); process.exit(0); });",
    '',
  ].join('\n'), { mode: 0o755 });
  const cluster = await startCluster({ data: dir } as LocalPaths, 54321, { package: 'fake-postgres', initdb: fakePostgres, postgres: fakePostgres });
  try {
    assert.equal(cluster.port, 54321);
  } finally {
    await cluster.stop();
  }
});

// GY-4480: e2e:smoke's GY-4477 step timed out at 8 s on 0ef2c0362559 and passed on its re-run.
// shardedCatalog ran one `git ls-tree` per case and read every case's JSON serially, so under
// normal git subprocess latency the 80-case adoption test alone spawned 320+ serial git calls and
// pushed tests/e2e-catalog-fits-bound.test.ts past its 8 s smoke bound. Injecting deterministic
// per-call latency through the reads.git seam reproduces the stall on every run without host load.
test('unit:e2e-smoke-pinned — shardedCatalog lists .d files in one ls-tree and reads cases concurrently under git latency', { timeout: 15_000 }, async () => {
  const count = 80;
  const ids = Array.from({ length: count }, (_, index) => `case-${index}`);
  const passing = (proofs: readonly string[]) => (mergeTrialRunFixture({ tests: { passed: 1, failed: [], files: 0 }, e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) })) as unknown as MergeTrialRun;
  let inFlight = 0, maxConcurrent = 0, extraLsTreeCalls = 0;
  const ran: { host: string; cases: string[] }[] = [];
  const reads = mergeWriterReadsFixture({
    git: async args => {
      inFlight++;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      try {
        await delay(15);
        if (args[0] === 'ls-tree') {
          if (args[2]?.endsWith(':e2e/cases')) return ids.map(id => `${id}.json`).join('\n');
          extraLsTreeCalls++;
          if (args.includes('-r')) return [...ids.map(id => `e2e/cases/${id}.json`), 'e2e/cases/case-0.d/local.json'].join('\n');
          return args[4] === 'e2e/cases/case-0.d/' ? 'e2e/cases/case-0.d/local.json' : '';
        }
        const spec = args[1] ?? '';
        if (spec.endsWith(':mainworks.json')) return '{}';
        if (spec.endsWith(':tests/helpers/timing-baseline.json')) return '{"files":{}}';
        if (spec.endsWith(':e2e/cases/case-0.d/local.json')) return '{"kind":"command","run":"docker run"}';
        return '{"steps":[{"kind":"command","run":"true"}]}';
      } finally {
        inFlight--;
      }
    },
    trial: async (_commit, _files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (proofs.length) ran.push({ host: 'local', cases: proofs });
      return passing(proofs);
    },
    gate: {
      root: process.cwd(), repository: 'o/r',
      catalogHosts: async () => ({
        hosts: [{ name: 'gy-compute@remote', cores: 24, busy: 0, steal: 0, celsius: null, limit: 90, away: false }],
        close: async () => {},
        run: async (host, _index, cases) => { ran.push({ host, cases: [...cases] }); return passing(cases).e2e!; },
      }),
    },
  });

  const started = Date.now();
  const result = await batchGatePorts({ ...reads, git: reads.git! }, []).diagnose('b'.repeat(40));
  const elapsedMs = Date.now() - started;

  assert.deepEqual(result.failed, []);
  assert.equal(extraLsTreeCalls, 1, `expected one recursive ls-tree for all .d files, got ${extraLsTreeCalls}`);
  assert.ok(maxConcurrent > 1, `expected concurrent case reads, got maxConcurrent=${maxConcurrent}`);
  assert.ok(elapsedMs < 600, `expected placement to finish well under 600 ms with 15 ms git latency, took ${elapsedMs} ms`);
  const localCases = ran.filter(shard => shard.host === 'local').flatMap(shard => shard.cases);
  assert.deepEqual(localCases, ['e2e:case-0'], 'a case whose .d file requires Docker still stays on the local host');
});

// GY-4803: e2e:smoke's step 75 (GY-4553) failed on every trial from 15:01Z to 17:07Z on 12-05, on three
// machines, with only "the command exited 1: ℹ duration_ms 7553.666871" to show for it: ce1c6f07e4f had
// glued two of the step's 24 file names into one that does not exist. The suite runner
// (tests/helpers/bounded-tests.mjs) reports a file that failed with no failing test as `not ok - FILE`,
// with no number, and runCommandStep kept only ✖, numbered not ok and error lines, so the reason fell
// back to another file's last line. The runner's real reports — the missing file's, then a passing
// file's summary — are handed to the case through the process-runner seam in that order.
test('unit:e2e-smoke-pinned — a command step names the test file that failed without a failing test', { timeout: 60_000 }, async () => {
  const root = process.cwd(), missing = 'tests/fleet-login-relay.test.tstests/fleet-panel.test.ts', named = `not ok - ${missing}`;
  const passing = join(await temporaryDirectory('smoke-pinned-passing'), 'passes.test.mjs');
  await writeFile(passing, "import { test } from 'node:test';\ntest('passes', () => {});\n");
  const suite = (...files: string[]) => runProcess(process.execPath, ['tests/helpers/bounded-tests.mjs', ...files], { cwd: root, env: { PATH: process.env.PATH ?? '' }, timeoutMs: 60_000, shell: false });
  const failed = await suite(missing), passed = await suite(passing);
  assert.equal(failed.code, 1); assert.equal(passed.code, 0);
  assert.ok(failed.output.split('\n').includes(named), `the suite runner reports the missing file unnumbered: ${failed.output}`);
  const definition = parseCase('e2e/cases/smoke.json', JSON.stringify({ id: 'smoke', title: 'The deploy smoke', target: 'any', steps: [{ kind: 'command', run: `node --import tsx tests/helpers/run-tests.ts ${missing} tests/fleet-sessions.test.ts`, timeoutSeconds: 120 }] }));
  const report = await runCases([{ file: 'e2e/cases/smoke.json', definition }], {
    url: 'http://target.test:4310', token: 'pinned', fetcher: (async () => new Response('{}')) as typeof fetch, root, secretsDirectory: join(root, 'no-install'), artifactsDirectory: await temporaryDirectory('smoke-pinned-step'), hostEnvironment: { PATH: process.env.PATH ?? '' },
    processRunner: async () => ({ code: 1, output: `${failed.output}\n${passed.output}`, timedOut: false }),
  });
  const smoke = report.cases[0]!, reason = smoke.failingStep!.reason;
  assert.equal(smoke.outcome, 'fail');
  assert.ok(reason.includes(`${named}: test file failed`), `the reason names the file that failed: ${reason}`);
  assert.equal(smoke.attemptResults[0]!.steps![0]!.output[0], `${named}: test file failed`, 'the named file leads the kept output');
});

// GY-5035: e2e:smoke's image-lock step failed "step 4 did not finish within 31000 ms" on 00e98a577ea2 and passed on its
// re-run; its tests take under a second. A step relayed to a build machine waits there (a host slot, the trial container
// starting) before its command runs, and the build machine kills the command at the step's timeout itself. The runner's own
// bound (timeout + 1 s) counted that wait, so it gave up on a step that passed. The injected condition: the build machine
// starts each relayed step only once the runner's bound is past, then answers within the step's timeout.
const relayedStep = (name: string): E2eStep => ({ kind: 'command', name, run: `echo ${name}`, timeoutSeconds: 1 });
const relayedCase: CaseFile = { file: 'e2e/cases/fixture.json', definition: parseCase('e2e/cases/fixture.json', JSON.stringify({ id: 'fixture', title: 'Fixture', tags: ['api'], target: 'any', steps: [relayedStep('a'), relayedStep('b')] })) };

test('unit:e2e-smoke-pinned — a step relayed to a build machine that queues it past the runner\'s own step bound passes with the machine\'s answer', async () => {
  const directory = await temporaryDirectory('smoke-pinned-relay'), lanes = join(directory, 'lanes');
  await mkdir(lanes, { recursive: true });
  const target = await listen((_request, response) => { response.setHeader('Content-Type', 'application/json'); response.end('{"ok":true}'); });
  const queuedOnBuildMachine = (command: string, timeoutMs: number) => new Promise<LaneAnswer>(done =>
    setTimeout(() => done({ code: 0, output: `${command}\n`, timedOut: false }), timeoutMs + 1_000 + 250));
  const build = relayLane(lanes, 'build', 2, line => { const request = laneRequest.exec(line); assert.ok(request, line); void answerLaneRequest(lanes, request[2]!, queuedOnBuildMachine); }, 20);
  try {
    const report = await runCases([relayedCase], { url: target.url, token: 't', root: directory, artifactsDirectory: join(directory, 'artifacts'), hostEnvironment: { PATH: process.env.PATH ?? '' }, lanes: [build] });
    const outcome = report.cases[0]!;
    assert.equal(outcome.verdict, 'passed', JSON.stringify(outcome.failingStep));
    assert.equal(outcome.executed, 2);
  } finally { await target.close(); }
});

// GY-5067: e2e:smoke's compaction step failed "writeAudit on session (batch 1): canceling statement due to statement
// timeout" on 2d087d8ab8c3 and passed on its re-run. Compaction halves its batch on each cancelled statement; once the
// batch was 1 it threw on the next cancellation, so one host stall of a one-row statement failed the round. The injected
// condition: the audit write of a one-row batch is cancelled once by PostgreSQL's real statement timeout.
test('unit:e2e-smoke-pinned — compaction retries a one-row batch whose audit write is cancelled once', { timeout: 60_000 }, async t => {
  const store = await withDatabase('smoke-pinned-compaction');
  t.after(() => store.close());
  await store.init();
  await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
    SELECT NULL, 'fixture', 'loop-state.saved', '{}'::jsonb, now() - interval '40 days' FROM generate_series(1, 3)`);
  let cancelled = 0;
  store.pool.on('acquire', (client: any) => {
    if (client.stallOnce) return;
    client.stallOnce = true;
    const query = client.query.bind(client);
    client.query = async (...args: any[]) => {
      if (!cancelled && typeof args[0] === 'string' && args[0].startsWith('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL')) {
        cancelled++;
        await query("SET LOCAL statement_timeout = '1ms'");
        return query('SELECT pg_sleep(1)');
      }
      return query(...args);
    };
  });
  const round = await compactLedger(store.pool, { batch: 1, pauseMs: 0 });
  assert.equal(cancelled, 1, 'the audit write was cancelled once');
  assert.equal(round.removed['loop-state.saved'], 3);
  assert.equal(Number((await store.pool.query(`SELECT count(*) FROM events WHERE kind = 'loop-state.saved'`)).rows[0].count), 0);
});

// GY-5204: e2e:smoke's merge-preview step failed "the timed-out build's background child never ran on" on 08c50cabef7b and
// passed on its re-run. The group-kill check's background child touched its file after a 0.5 s sleep, so the check held only
// when the build's 200 ms timer (or the test's abort) fired first; a late timer let the child finish before the kill. The
// injected condition: the test process's event loop stalls for 700 ms right after each such build spawns, without load.
const mergePreview = fileURLToPath(new URL('./merge-preview.test.ts', import.meta.url));

test('unit:e2e-smoke-pinned — the preview group-kill check passes when the build\'s kill comes late', { timeout: 90_000 }, async () => {
  const directory = await temporaryDirectory('smoke-pinned-late-kill'), hook = join(directory, 'stall-after-spawn.mjs');
  await writeFile(hook, [
    "import { createRequire, syncBuiltinESMExports } from 'node:module';",
    "const processes = createRequire(import.meta.url)('node:child_process');",
    'const spawn = processes.spawn;',
    'processes.spawn = function (file, argv, ...rest) {',
    '  const child = spawn.call(this, file, argv, ...rest);',
    "  if (Array.isArray(argv) && argv.some(word => String(word).includes('-orphan'))) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700); process.stderr.write('stalled after a build spawn\\n'); }",
    '  return child;',
    '};',
    'syncBuiltinESMExports();',
    '',
  ].join('\n'));
  const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', hook, '--test', '--test-name-pattern=unit:preview-capped-and-cleaned-up', mergePreview], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const code = await new Promise<number | null>(resolve => child.once('exit', resolve));
  assert.equal(output.split('stalled after a build spawn').length - 1, 2, `both builds' kills came late: ${output}`);
  assert.match(output, /\bpass 1\b/, output);
  assert.equal(code, 0, output);
});

// GY-5397: e2e:smoke failed trial-shard-grandchild-cannot-hang's timeout case on main, at load 24 on 24 cores, twice. Its
// 3 second watchdog ran from the shard's print until runTrial returned, so it also timed the trial's cleanup, whose /proc
// scan (stopProcessesUnder) is synchronous and slow on a busy host. And with `cores: 1` the host's real load turned the
// timeout into a host-overload error. The injected conditions, without load: the /proc scan stalls 3.5 s, and the host
// reads as saturated (load 50, no idle CPU).
const grandchildTest = fileURLToPath(new URL('./trial-shard-grandchild-cannot-hang.test.ts', import.meta.url));

test('unit:e2e-smoke-pinned — the shard grandchild test passes on a busy host whose /proc scan is slow', { timeout: 90_000 }, async () => {
  const directory = await temporaryDirectory('smoke-pinned-busy-host'), hook = join(directory, 'busy-host.mjs');
  await writeFile(hook, [
    "import { createRequire, syncBuiltinESMExports } from 'node:module';",
    "const require = createRequire(import.meta.url), fs = require('node:fs'), os = require('node:os');",
    'const { readdirSync, readFileSync } = fs;',
    'let ticks = 0;',
    "fs.readdirSync = function (path, ...rest) { if (path === '/proc') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500); process.stderr.write('stalled the /proc scan\\n'); } return readdirSync.call(this, path, ...rest); };",
    "fs.readFileSync = function (path, ...rest) { if (path === '/proc/stat') return `cpu  ${ticks += 1000} 0 0 0 0 0 0 0\\n`; return readFileSync.call(this, path, ...rest); };",
    'os.loadavg = () => [50, 50, 50];',
    'syncBuiltinESMExports();',
    '',
  ].join('\n'));
  const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', hook, '--test', grandchildTest], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const code = await new Promise<number | null>(resolve => child.once('exit', resolve));
  assert.ok(output.split('stalled the /proc scan').length - 1 >= 2, `both trials' cleanup scanned /proc: ${output}`);
  assert.match(output, /\bpass 2\b/, output);
  assert.equal(code, 0, output);
});

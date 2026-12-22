import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';
import { retriedSnapshot, type DaemonEffects } from '../src/daemon/effects.js';
import { cycleFailureIncident } from '../src/daemon/liveness.js';
import { runDaemon } from '../src/daemon/run.js';
import { snapshotWaitSource } from '../src/daemon/snapshot-retry.js';
import { stepStillRunning } from '../src/daemon/cycle.js';
import { deployUnitText, loopRestartSeconds, loopUnitText, loopWatchdogSeconds } from '../src/install/loop-unit-files.js';
import { alignLoopUnit } from '../src/install/loop-unit.js';
import { alignOwnUnitAtStart, loopSnapshotTimeoutMs } from '../src/cli/master/loop.js';
import type { LoopUnitInput } from '../src/install/loop-unit.js';
import { MERGE_PROTOCOL } from '../src/protocol-version.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { loopPresenceHeader } from '../src/model/loop-presence.js';
import { startSeededPostgres } from '../src/e2e/realistic-seed.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Work } from '../src/model.js';

// GY-5882: repeated master snapshot stalls and watchdog core dumps consumed shared storage and
// interrupted delivery across installs. The journal of one install read: the snapshot step ran past
// its 60 s bound (a read that timed out at 30 s was retried for another 30 s), the next cycle was
// skipped because that step was still running, and with no completed cycle the unit's watchdog
// killed the loop with SIGABRT, leaving a full core in the checkout at every restart.
//
// These tests hold the cause at each seam: the loop's one bounded read (virtual time, and the real
// `mainworks master run` against a plane that does not answer), the watchdog's beats on a settled
// failure against an unsettled step (real loop processes under a disposable supervisor), the
// generated units' core bound with install and upgrade reconciliation, and the coordination read of
// the realistic seed under concurrent install reads.

const timeoutError = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
const iso = () => new Date().toISOString();
const label = 'master-watchdog-storage-recovery';
const unitInput = { root: '/home/op/repo', cliPath: '/home/op/repo/bin/mainworks.mjs', repository: 'owner/repo', intervalSeconds: 20, execPath: '/usr/bin/node' };
const unitSetting = (text: string, key: string) => {
  const match = new RegExp(`^${key}=([^\\n]*)$`, 'm').exec(text);
  assert.ok(match, `the generated unit sets ${key}=`);
  return match[1]!;
};
const record = (...facts: unknown[]) => console.log(`[${label}]`, ...facts);

// ---- The generated service: bounded restart, no core amplification --------------------------------

test(`unit:${label} — the generated loop and deploy units write no core while keeping watchdog restart, and the packaged example is in step`, async () => {
  for (const [name, text] of [['loop', loopUnitText(unitInput)], ['deploy', deployUnitText(unitInput)]] as const) {
    assert.equal(unitSetting(text, 'LimitCORE'), '0', `${name} unit writes no core on a watchdog SIGABRT`);
    assert.match(text, /^Restart=always$/m, `${name} unit still restarts`);
  }
  const loop = loopUnitText(unitInput);
  assert.doesNotMatch(loop, /^WatchdogSignal=/m, 'the watchdog keeps systemd\'s own signal, SIGABRT');
  assert.equal(unitSetting(loop, 'WatchdogSec'), String(loopWatchdogSeconds(unitInput.intervalSeconds)), 'the hung-loop watchdog remains');
  assert.equal(unitSetting(loop, 'RestartSec'), String(loopRestartSeconds), 'and its bounded restart delay');
  assert.match(loop, /^NotifyAccess=all$/m, 'the loop can still feed the watchdog');
  assert.match(loop, /^StartLimitIntervalSec=0$/m, 'restart never gives up; backoff and the watchdog bound it');
  const example = await readFile(new URL('../examples/master/mainworks-master.service', import.meta.url), 'utf8');
  assert.equal(unitSetting(example, 'LimitCORE'), '0', 'the hand-copied packaged unit carries the same core bound');
});

test(`unit:${label} — an upgrade reconciles a loop unit and deploy unit written before the core bound, and leaves a current one alone`, async () => {
  const directory = await temporaryDirectory('watchdog-unit-upgrade');
  const root = join(directory, 'repo'), home = join(directory, 'home'), installDir = join(home, 'mainworks', 'owner-project');
  const unitDirectory = join(home, '.config', 'systemd', 'user');
  await mkdir(join(root, '.mainworks'), { recursive: true });
  await mkdir(join(root, 'bin'), { recursive: true });
  await mkdir(unitDirectory, { recursive: true });
  await writeFile(join(root, '.mainworks', 'master.json'), '{}\n');
  await writeFile(join(root, 'bin', 'mainworks.mjs'), '#!/usr/bin/env node\n');
  const input = { ...unitInput, root, cliPath: join(root, 'bin', 'mainworks.mjs'), repository: 'owner/project', installDir, unit: 'mainworks-master-owner-project.service' };
  // An install from before GY-5882: the same units without the core bound.
  await writeFile(join(unitDirectory, input.unit), loopUnitText(input).replace(/^LimitCORE=0\n/m, ''));
  await writeFile(join(unitDirectory, 'mainworks-deploy-owner-project.service'), deployUnitText(input).replace(/^LimitCORE=0\n/m, ''));
  const host = { home, platform: 'linux' as const, temporaryDirectories: [], run: (command: string, args: string[]) => {
    assert.equal(command, 'systemctl', 'only systemd is told');
    return args.includes('is-enabled') ? 'enabled' : args.includes('is-active') ? 'active' : '';
  } };
  assert.equal((await alignLoopUnit(input, host)).wrote, 'updated');
  assert.equal(await readFile(join(unitDirectory, input.unit), 'utf8'), loopUnitText(input), 'the installed loop unit gains LimitCORE=0');
  assert.equal(await readFile(join(unitDirectory, 'mainworks-deploy-owner-project.service'), 'utf8'), deployUnitText(input), 'the deploy unit is reconciled too');
  assert.equal((await alignLoopUnit(input, { ...host, run: () => { throw new Error('a current unit must not be rewritten or reloaded'); } })).wrote, 'unchanged', 'a second alignment finds both current and runs nothing');
});

test(`unit:${label} — the loop brings its own units up to date at start only under its own unit, and a supervisor that refuses is logged, never a failed start`, async () => {
  const input: LoopUnitInput = { root: '/home/op/repo', cliPath: '/home/op/repo/bin/mainworks.mjs', repository: 'owner/repo', intervalSeconds: 20 };
  const aligned: LoopUnitInput[] = [];
  const align = async (own: LoopUnitInput): Promise<{ wrote: 'unchanged'; reason: null; unitPath: string }> => { aligned.push(own); throw new Error('systemctl --user refused'); };
  await alignOwnUnitAtStart(input, null, align);
  assert.equal(aligned.length, 0, 'a loop started by hand touches no unit');
  await alignOwnUnitAtStart(input, 'mainworks-master-cortex.service', align);
  assert.deepEqual(aligned, [input], 'a loop under its unit aligns that unit and the deploy unit beside it with its checkout, launcher, repository and interval; the refusal above was logged, not thrown');
});

// ---- The loop's snapshot wait: one bounded read, recorded -------------------------------------------

/** Let every promise the tick released settle: microtasks, then the macrotasks they queue. */
const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise<void>(resolve => setImmediate(resolve)); };
const supervised = (unit: string, beats: string[], lines: string[]) => ({
  once: true as const, intervalMs: 20_000, identity: { pid: process.pid, host: 'machine-a' }, signals: [] as NodeJS.Signals[],
  log: (line: string) => { lines.push(line); },
  environment: { NOTIFY_SOCKET: '/run/systemd/notify', WATCHDOG_USEC: String(loopWatchdogSeconds(20) * 1_000_000) }, supervisorUnit: unit,
});
const loaded = { commit: 'a'.repeat(40), dirty: false };
/** The loop under `unit`'s supervisor: its beats are the ones `systemd-notify` would carry. */
const supervisedLoop = (unit: string, beats: string[], lines: string[], snapshot: DaemonEffects['snapshot']) => ({
  effects: loopEffects({ loadedRelease: loaded, snapshot, notify: async (beat: 'ready' | 'alive') => { beats.push(beat); } }), options: supervised(unit, beats, lines),
});

test(`integration:${label} — a read that runs out its bound is one bounded failed cycle: not retried, recorded with unit, revision, phase and wait, and reported to the watchdog as progress`, async t => {
  const { config: master } = await loopConfigWithToken('watchdog-timed-out-read', { url: 'http://127.0.0.1:9' });
  const state = loopState(master), lines: string[] = [], beats: string[] = [];
  let reads = 0;
  // A control plane that never answers: each read runs out the loop's own bound and rejects with what fetch's AbortSignal rejects with.
  const never = () => { reads += 1; return new Promise<never>((_, reject) => setTimeout(() => reject(timeoutError()), loopSnapshotTimeoutMs)); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const loop = supervisedLoop('mainworks-master-cortex.service', beats, lines, retriedSnapshot(never, () => 0));
    const run = runDaemon(master, state, loop.effects, loop.options);
    // The whole wait runs on the clock: 20 s of it cost no wall-clock time. The loop starts and
    // schedules its read on that clock before it is moved.
    await settle();
    assert.deepEqual(beats, ['ready'], 'the loop told its supervisor it started');
    t.mock.timers.tick(loopSnapshotTimeoutMs - 1);
    await settle();
    assert.deepEqual(beats, ['ready'], 'the cycle is still waiting on its read');
    t.mock.timers.tick(1);
    await settle();
    const result = await run;
    assert.equal(reads, 1, 'the timed-out read is the measured wait itself: it is not asked again');
    assert.equal(result.failed.length, 1, 'one timeout is one failed cycle');
    assert.equal(result.failed[0]!.call, 'snapshot');
    assert.equal(stepStillRunning(state), false, 'the failure settled inside the snapshot step\'s 60 s bound, so nothing runs on into the next cycle');
    assert.deepEqual(beats, ['ready', 'alive'], 'a settled failure is the loop alive and backing off: the watchdog is told, not left to restart it');
    assert.deepEqual(state.failures.last, { cycle: 0, at: state.failures.last!.at, phase: 'cycle', call: 'snapshot', reason: 'The operation was aborted due to timeout', delayMs: 20_000, nextAt: state.failures.last!.nextAt,
      unit: 'mainworks-master-cortex.service', revision: loaded.commit, wait: 'snapshot read timeout' });
    assert.ok(lines.includes('[mainworks-master] cycle 0 failed in the snapshot call: The operation was aborted due to timeout; 1 consecutive failure(s), the next cycle runs in 20s (unit mainworks-master-cortex.service, revision aaaaaaaaaaaa, wait snapshot read timeout)'), lines.join('\n'));
    assert.equal(cycleFailureIncident({ ...state.failures, consecutive: 3 }),
      'The loop has failed 3 cycles in a row: The operation was aborted due to timeout (unit mainworks-master-cortex.service, revision aaaaaaaaaaaa, wait snapshot read timeout, phase snapshot)');
  } finally { t.mock.timers.reset(); }
  // Recovery: the plane answers, and the next cycle is a fresh read that completes.
  const loop = supervisedLoop('mainworks-master-cortex.service', beats, lines, async () => ({ work: [], now: iso() }));
  const recovered = await runDaemon(master, state, loop.effects, loop.options);
  assert.equal(recovered.cycles.length, 1);
  assert.equal(state.failures.consecutive, 0, 'the completed cycle ends the run of failures');
  assert.deepEqual(beats, ['ready', 'alive', 'ready', 'alive']);
});

test(`integration:${label} — a snapshot step that outlives its bound skips the next cycle and tells the watchdog nothing until the read settles`, async t => {
  const { config: master } = await loopConfigWithToken('watchdog-unsettled-read', { url: 'http://127.0.0.1:9' });
  const state = loopState(master), lines: string[] = [], beats: string[] = [];
  let reads = 0;
  // A read that only fails at 70 s, past the snapshot step's 60 s bound: a part of the step with no bound of its own.
  const unsettled = () => { reads += 1; return new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the host inventory never answered')), 70_000)); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const loop = supervisedLoop('mainworks-master-demo.service', beats, lines, unsettled);
    const first = runDaemon(master, state, loop.effects, loop.options);
    await settle();
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal((await first).failed.length, 1);
    assert.match(state.failures.last!.reason, /ran past its 60s timeout/, 'the step\'s own bound ended the cycle');
    assert.equal(state.failures.last!.wait, 'snapshot step still running', 'the record names the wait: a step that has not settled');
    assert.equal(stepStillRunning(state), true, 'the read runs on beside the loop');
    // The next cycle finds the step still running and is skipped: a genuine stall sends the watchdog no keep-alive.
    assert.equal((await runDaemon(master, state, loop.effects, loop.options)).failed.length, 1);
    assert.equal(reads, 1, 'no second read starts while the first is still running');
    assert.match(state.failures.last!.reason, /still running since .*; skipping it until it settles/, 'the next cycle was skipped, as the install\'s journal showed');
    assert.deepEqual(beats, ['ready', 'ready'], 'neither failure is progress: the supervisor\'s watchdog restarts such a loop within its window');
    assert.ok(lines.some(line => /^\[mainworks-master\] cycle 1 failed in the cycle itself: The loop's snapshot step is still running since [^;]+; skipping it until it settles; 2 consecutive failure\(s\), the next cycle runs in 40s \(unit mainworks-master-demo\.service, revision aaaaaaaaaaaa, wait snapshot step still running\)$/.test(line)), lines.join('\n'));
    t.mock.timers.tick(10_000);
    await settle();
    assert.equal(stepStillRunning(state), false, 'the read settles, and the step is no longer running');
  } finally { t.mock.timers.reset(); }
  const fresh = supervisedLoop('mainworks-master-demo.service', beats, lines, async () => ({ work: [], now: iso() }));
  const recovered = await runDaemon(master, state, fresh.effects, fresh.options);
  assert.equal(recovered.cycles.length, 1, 'the next cycle reads afresh and completes');
  assert.deepEqual(beats, ['ready', 'ready', 'ready', 'alive'], 'and a completed cycle is progress again');
  assert.equal(state.failures.consecutive, 0);
});

test(`unit:${label} — a read that failed fast is still retried once, and the waits a snapshot failure is recorded by`, async () => {
  const { config: master } = await loopConfigWithToken('watchdog-wait-sources', { url: 'http://127.0.0.1:9' });
  let reads = 0;
  const state = loopState(master);
  const run = await runDaemon(master, state, loopEffects({ snapshot: retriedSnapshot(async () => {
    reads += 1; if (reads === 1) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' }); return { work: [], now: iso() };
  }, () => 1) }), { once: true, intervalMs: 20_000, identity: { pid: process.pid, host: 'machine-a' }, signals: [], log: () => {}, supervisorUnit: 'mainworks-master-demo.service' });
  assert.equal(reads, 2, 'a refused connection is tried again inside the cycle');
  assert.deepEqual(run.failed, [], 'and costs no failed cycle');
  assert.equal(state.failures.last, null);
  const waits = async (error: unknown) => { const failed = loopState(master); await runDaemon(master, failed, loopEffects({ snapshot: async () => { throw error; } }), { once: true, intervalMs: 20_000, identity: { pid: process.pid, host: 'machine-a' }, signals: [], log: () => {} }); return failed.failures.last!.wait; };
  assert.equal(await waits(timeoutError()), 'snapshot read timeout');
  assert.equal(await waits(new Error('{"error":"canceling statement due to statement timeout"}')), 'database statement timeout');
  assert.equal(await waits(new Error('fetch failed')), 'control plane connection');
  assert.equal(await waits(new Error('{"error":"deadlock detected"}')), 'database lock');
  assert.equal(await waits(new Error('work-snapshot answered 503')), null, 'an error that names no wait is not given one');
  assert.equal(snapshotWaitSource(new Error('connect ETIMEDOUT 10.0.0.1:443')), 'control plane connection', 'a connect timeout is the plane not answering, not the read running out its bound');
  assert.equal(snapshotWaitSource('The operation was aborted due to timeout'), 'snapshot read timeout', 'a rejection that is not an Error is read too');
  for (const absent of [undefined, null, '', new Error('')]) assert.equal(snapshotWaitSource(absent), null, 'no error names no wait');
  assert.ok(loopSnapshotTimeoutMs < 30_000, 'the loop\'s own bound is shorter than the 30 s a masterApi call otherwise waits');
});

// ---- Real loop processes under a disposable supervisor -----------------------------------------------

const childPath = fileURLToPath(new URL('./fixtures/master-watchdog-child.ts', import.meta.url));
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const watchdogUnit = loopUnitText(unitInput);
/** The unit's watchdog window and restart delay, scaled to what a test can wait out: 180 s and 10 s as 2.4 s and its twelfth. */
const windowMs = 2_400, scale = Number(unitSetting(watchdogUnit, 'WatchdogSec')) * 1000 / windowMs;
const restartMs = Math.round(Number(unitSetting(watchdogUnit, 'RestartSec')) * 1000 / scale);

/** What a supervisor sees of one disposable master: its beats in order, each awaited in turn, and its journal lines. */
function watched(child: ChildProcess) {
  const queue: string[] = [], waiters: { resolve: (beat: string | null) => void; timer: NodeJS.Timeout }[] = [], logs: string[] = [];
  child.on('message', message => {
    const { beat, log } = message as { beat?: string; log?: string };
    if (log) logs.push(log);
    if (!beat) return;
    const waiter = waiters.shift();
    if (waiter) { clearTimeout(waiter.timer); waiter.resolve(beat); } else queue.push(beat);
  });
  return {
    logs,
    /** The next beat, or null when a watchdog window passes without one. */
    next: (ms: number) => new Promise<string | null>(resolve => {
      const beat = queue.shift();
      if (beat) return resolve(beat);
      const waiter = { resolve, timer: setTimeout(() => { waiters.splice(waiters.indexOf(waiter), 1); resolve(null); }, ms) };
      waiters.push(waiter);
    }),
  };
}
const exited = (child: ChildProcess) => new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));

test(`integration:${label} — a real master whose snapshot never answers is ended by its watchdog and restarted every window, and under the unit's core bound no restart leaves a core`, { timeout: 90_000 }, async () => {
  const coreLimit = unitSetting(watchdogUnit, 'LimitCORE');
  const checkout = await temporaryDirectory('watchdog-hung-master');
  // A dump an earlier watchdog restart left in this checkout: nothing here touches it.
  const earlier = join(checkout, 'core.424242'), bytes = Buffer.alloc(4096, 0x7f);
  await writeFile(earlier, bytes, { mode: 0o600 });
  const earlierMtime = (await stat(earlier)).mtimeMs;
  // The master starts as its unit starts it: in its checkout, under the unit's core limit and watchdog window.
  const start = () => {
    const child = spawn('/bin/sh', ['-c', 'ulimit -c "$1" && shift && exec "$@"', 'sh', coreLimit, process.execPath, '--import', import.meta.resolve('tsx') as string, childPath, 'hang'],
      { cwd: checkout, env: { ...process.env, WATCHDOG_USEC: String(windowMs * 1000) }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    child.stderr!.resume();
    return child;
  };
  let residentKb = 0;
  for (let restart = 0; restart < 3; restart++) {
    const child = start(), seen = watched(child), ended = exited(child);
    try {
      assert.equal(await seen.next(30_000), 'ready', `restart ${restart}: the master starts and tells its supervisor`);
      assert.match(await readFile(`/proc/${child.pid}/limits`, 'utf8'), /^Max core file size\s+0\s+0\s+bytes\s*$/m, `the master runs under its unit's LimitCORE=${coreLimit}`);
      residentKb = Math.max(residentKb, Number(/VmRSS:\s+(\d+) kB/.exec(await readFile(`/proc/${child.pid}/status`, 'utf8'))![1]));
      assert.equal(await seen.next(windowMs), null, `restart ${restart}: the hung master sent no keep-alive inside the watchdog window`);
      // What systemd does then: its watchdog signal (the default, SIGABRT), a restart after RestartSec, and the next window.
      child.kill('SIGABRT');
      assert.deepEqual(await ended, { code: null, signal: 'SIGABRT' }, 'the watchdog signal ended the hung master');
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await ended; }
    await delay(restartMs);
  }
  assert.deepEqual((await readdir(checkout)).filter(name => /^core/.test(name)), ['core.424242'], 'three watchdog restarts wrote no core into the checkout');
  assert.equal((await stat(earlier)).mtimeMs, earlierMtime, 'and left the earlier dump where it was');
  assert.deepEqual(await readFile(earlier), bytes);
  record(`a hung master was ended by its watchdog and restarted 3 times (${windowMs} ms windows): 0 core bytes written; one core per restart was about ${Math.round(residentKb / 1024)} MB, the loop's resident memory`);
});

test(`integration:${label} — a real master whose every snapshot read runs out its bound keeps settling failures: its watchdog is fed, its backoff stays under half the window, and it is never restarted`, { timeout: 60_000 }, async () => {
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx') as string, childPath, 'fail'], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, WATCHDOG_USEC: String(windowMs * 1000) } });
  child.stderr!.resume();
  const seen = watched(child), ended = exited(child);
  try {
    assert.equal(await seen.next(30_000), 'ready', 'the master starts and tells its supervisor');
    // Five failing cycles: the backoff doubles from the interval and stops at half the window, so a keep-alive never misses one.
    const beats: (string | null)[] = [];
    while (beats.filter(beat => beat === 'alive').length < 5 && beats.length < 10) beats.push(await seen.next(windowMs));
    assert.ok(beats.every(beat => beat === 'alive'), `a watchdog window passed without a keep-alive after ${beats.filter(Boolean).length}: the supervisor would restart a loop that is failing and backing off`);
    const failures = seen.logs.filter(line => /failed in the snapshot call: The operation was aborted due to timeout/.test(line));
    assert.equal(failures.length, 5, 'each keep-alive follows one settled failed cycle, its read made once');
    assert.equal(failures.filter(line => /\(wait snapshot read timeout\)/.test(line)).length, 5, 'and each journal line names the wait it ended in');
    assert.equal(child.exitCode === null && child.signalCode === null, true, 'the master was never ended by its watchdog');
    child.kill('SIGTERM');
    assert.deepEqual(await ended, { code: 0, signal: null }, 'the master stops cleanly on its unit\'s stop signal');
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await ended; }
});

// ---- The real entrypoint: `mainworks master run` against a plane that does not answer ---------------------

test(`integration:${label} — the real master run waits one 20 s read on a plane that does not answer, fails the cycle once, and completes its next cycle when the plane answers`, { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('master-run-slow-snapshot'), credentials = await temporaryDirectory('master-run-slow-snapshot-credentials');
  const credentialFile = join(credentials, 'coordinator.token');
  let holding = true; const reads: number[] = [], abandoned: number[] = [];
  const now = () => new Date().toISOString();
  const { url, close } = await listen((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    // The durable loop refuses a server behind its merge protocol before reading any work; this stub speaks the current one.
    if (request.url === '/api/status') return response.end(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, build: { commit: null, protocol: MERGE_PROTOCOL } }));
    if (request.url?.startsWith('/api/work-snapshot')) {
      reads.push(Date.now());
      response.once('close', () => { if (!response.writableEnded) abandoned.push(Date.now()); });
      if (!holding) response.end(JSON.stringify({ now: now(), work: [] }));
      return;
    }
    response.statusCode = 404; response.end('{}');
  });
  let child: ChildProcess | undefined;
  try {
    (await gitRepo({ root })).git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
    await writeFile(credentialFile, 'coordinator-token-'.padEnd(40, 'x'), { mode: 0o600 });
    await mkdir(join(root, '.mainworks'));
    await writeFile(join(root, '.mainworks/master.json'), JSON.stringify({ version: 1, url, credentialFile, cliPath: launcher, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'mainworks-master-project', autoMerge: true, workers: [], run: { intervalSeconds: 5, deploymentShaField: 'commit' } }), { mode: 0o600 });
    // The loop as its unit starts it: the real `mainworks master run`, from the coordinator checkout.
    child = spawn(process.execPath, [launcher, 'master', 'run'], { cwd: root, env: { ...process.env, MAINWORKS_TOKEN: undefined, MAINWORKS_TOKEN_FILE: undefined } });
    let journal = '', stdout = '';
    child.stderr!.on('data', (chunk: Buffer) => { journal += chunk.toString(); });
    child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    const outcome = exited(child);
    const until = async (pattern: RegExp) => { for (const deadline = Date.now() + 90_000; !pattern.test(journal); await delay(100)) assert.ok(Date.now() < deadline, `the loop never logged ${pattern}:\n${journal}`); };
    await until(/cycle 0 failed in the snapshot call: The operation was aborted due to timeout/);
    assert.equal(reads.length, 1, 'the failed cycle made one read of the plane');
    assert.equal(abandoned.length, 1, 'which the loop gave up on itself');
    // Measured at the plane, from the read's arrival to the loop giving up on it: the bound less the connect.
    const waited = abandoned[0]! - reads[0]!;
    assert.ok(waited > loopSnapshotTimeoutMs - 2_000 && waited < 30_000, `the loop waited its own ${loopSnapshotTimeoutMs / 1000} s bound once (${Math.round(waited)} ms), not the 30 s a masterApi call otherwise waits, and not twice`);
    assert.match(journal, /cycle 0 failed in the snapshot call: The operation was aborted due to timeout; 1 consecutive failure\(s\), the next cycle runs in 5s \([^)]*wait snapshot read timeout\)/);
    // The plane answers again: the next cycle reads once and completes.
    holding = false;
    await until(/cycle 1 complete with 0 open and 0 action\(s\); recovered after 1 failed cycle\(s\)/);
    child.kill('SIGTERM');
    assert.deepEqual(await outcome, { code: 0, signal: null }, 'the loop stops cleanly on its unit\'s stop signal');
    const printed = JSON.parse(stdout);
    assert.equal(printed.failedCycles, 1); assert.equal(printed.cycles, 1); assert.equal(printed.stopped, 'signal');
    const cursor = JSON.parse(await readFile(join(credentials, 'coordinator.daemon.json'), 'utf8'));
    assert.equal(cursor.failures.consecutive, 0, 'the completed cycle ended the run of failures');
    assert.equal(cursor.failures.total, 1);
    assert.deepEqual([cursor.failures.last.phase, cursor.failures.last.call, cursor.failures.last.wait], ['cycle', 'snapshot', 'snapshot read timeout']);
    assert.ok(cursor.failures.last.revision === null || /^[0-9a-f]{40}$/.test(cursor.failures.last.revision), 'the record names the loaded revision');
    record(`master run: a read of a plane that does not answer was given up after ${Math.round(waited)} ms (one read), the next cycle recovered when it answered`);
  } finally { child?.kill('SIGTERM'); await close(); }
});

// ---- The read itself: the realistic seed under concurrent install reads ----------------------------------

test(`integration:${label} — the coordination snapshot of the realistic seed, written by the engine's own commands, completes bounded for eight concurrent install reads, and a loop whose read timed out recovers on its next cycle`, { timeout: 180_000 }, async () => {
  const postgres = await startSeededPostgres();
  const store = new Store(await postgres.restore(`seed_${randomUUID().replaceAll('-', '')}`));
  const token = randomUUID();
  let http: ReturnType<typeof server> | undefined;
  try {
    await store.init();
    const engine = new Engine(store, 365 * 86_400_000 / 1000, 'shopfloor/storefront-platform');
    engine.gitRunner = null;
    http = server(engine, [{ id: 'coordinator', role: 'coordinator', token }]);
    await new Promise<void>(resolve => http!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const open = Number((await store.pool.query(`SELECT count(*) FROM work_index WHERE stage <> 'done'`)).rows[0].count);
    // The read as the loop asks for it: by header, so an older server still answers, under the loop's own bound.
    const coordination = async (signal?: AbortSignal) => {
      const started = performance.now();
      const response = await fetch(`${origin}/api/work-snapshot`, { headers: { Authorization: `Bearer ${token}`, [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '20' }, signal: signal ?? AbortSignal.timeout(loopSnapshotTimeoutMs) });
      const text = await response.text();
      assert.equal(response.status, 200, text.slice(0, 300));
      return { body: JSON.parse(text) as { view?: string; work: Work[]; omitted: Record<string, number> }, ms: performance.now() - started, bytes: text.length };
    };
    await coordination();
    // Eight concurrent reads stand in for the installs that share a host; each completes inside the bound.
    const runs = await Promise.all(Array.from({ length: 8 }, () => coordination()));
    const slowest = Math.max(...runs.map(run => run.ms));
    assert.ok(slowest < loopSnapshotTimeoutMs, `the slowest concurrent coordination snapshot took ${slowest.toFixed(0)} ms`);
    for (const { body } of runs) {
      assert.equal(body.view, 'coordination');
      assert.equal(body.work.filter(item => item.stage !== 'done').length, open, 'every open item is present');
      // The history the seed's open items accumulated through create, claim, submit, evidence and hold, as the view keeps it.
      assert.ok(body.work.some(item => item.evidence.length > 0), 'submitted heads keep their evidence');
      assert.ok(body.work.some(item => item.blocker), 'and a held item its blocker');
      assert.ok(body.work.some(item => item.sessions?.length), 'and a claimed item its session');
    }
    record(`${open} open items over the realistic seed's ${Number((await store.pool.query('SELECT count(*) FROM work_index')).rows[0].count)} items: 8 concurrent coordination reads, slowest ${slowest.toFixed(0)} ms, largest ${Math.max(...runs.map(run => run.bytes))} bytes`);
    // Recovery: the loop's first read of this plane runs out fetch's own timeout; the next cycle reads it and completes.
    const { config: master } = await loopConfigWithToken('watchdog-seeded-recovery', { url: origin }, token);
    const state = loopState(master);
    let reads = 0;
    const read = async () => {
      reads += 1;
      if (reads === 1) { const signal = AbortSignal.timeout(5); await delay(20); return fetch(`${origin}/api/work-snapshot`, { headers: { Authorization: `Bearer ${token}` }, signal }).then(response => response.json()); }
      return (await coordination()).body;
    };
    const run = (snapshot: DaemonEffects['snapshot']) => runDaemon(master, state, loopEffects({ credentials: async profiles => Object.fromEntries(profiles.map(item => [item.name, { available: true, reason: null }])), snapshot }), { once: true, intervalMs: master.run.intervalSeconds * 1000, identity: { pid: process.pid, host: 'machine-a' }, signals: [], log: () => {} });
    const failed = await run(retriedSnapshot(read));
    assert.equal(reads, 1, 'the timed-out read is not asked again');
    assert.equal(failed.failed.length, 1);
    assert.equal(state.failures.last!.wait, 'snapshot read timeout', 'the failure names the wait it ended in');
    const recovered = await run(retriedSnapshot(read));
    assert.equal(recovered.cycles.length, 1, 'the next cycle completes over the same ledger');
    assert.equal(state.metrics.at(-1)!.open, open, 'having read every open item');
    assert.equal(state.failures.consecutive, 0);
  } finally {
    if (http) { http.closeAllConnections(); await new Promise<void>(resolve => http!.close(() => resolve())); }
    await store.close().catch(() => {});
    await postgres.stop();
  }
});

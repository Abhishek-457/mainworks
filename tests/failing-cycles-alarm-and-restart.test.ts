import { daemonOptionsFixture } from './helpers/daemon-options.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { api as callApi } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { loopFixture } from './helpers/loop-fixture.js';
import { runDaemon } from '../src/daemon/run.js';
import { loopRestartRequestPath } from '../src/daemon/state.js';
import { encodeLoopCheckoutTrust, loopCycleFailureHeader, loopPresenceHeader } from '../src/model/loop-presence.js';
import { incidentsFromStatus, statusLine } from '../src/model/incidents.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { operationsCommand } from '../src/cli/master/operations.js';
import { masterConfinementVariable } from '../src/master/confinement.js';
import { cycleFailureIncident } from '../src/daemon/liveness.js';

const credentials = [
  { id: 'admin-1', role: 'admin' as const, token: 'admin-1-token' },
  { id: 'loop-coord', role: 'coordinator' as const, token: 'loop-coord-token' },
];

let baseUrl = '';
useTestStore('failing-cycles-alarm-and-restart', { leaseSeconds: 300, repository: 'owner/repo', credentials }, ctx => {
  baseUrl = ctx.url;
});

const fetchJson = async (path: string, token = 'loop-coord-token', headers: Record<string, string> = {}) => {
  const res = await fetch(`${baseUrl}/api/${path}`, {
    headers: { Authorization: `Bearer ${token}`, ...headers },
  });
  assert.equal(res.status, 200, `GET /api/${path} returned ${res.status}`);
  return res.json();
};

test('integration:failing-cycles-alarm-and-restart — failing persist raises Home and status incident after 3 cycles, a genuinely hung cycle is restarted within the window, recovery clears the incident, and the Lead can restart its own loop', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('failing-cycles');
  const credentialFile = join(dir, 'coordinator.token');
  await writeFile(credentialFile, 'loop-coord-token\n', { mode: 0o600 });
  const root = join(dir, 'repo');
  await mkdir(join(root, '.mainworks'), { recursive: true });

  const errorLine1 = 'Invalid daemon state: host reason exceeded 1000 chars';
  const multiLineError = `${errorLine1}\nsecond line of details\nthird line`;

  const intervalMs = 80;
  const watchdogWindowMs = 600;
  const environment = { NOTIFY_SOCKET: '/run/systemd/notify', WATCHDOG_USEC: String(watchdogWindowMs * 1000) };

  const { config, state, effects: baseEffects } = loopFixture({
    config: { url: baseUrl, repository: 'owner/repo', hostId: 'test-host', credentialFile, cliPath: join(root, 'bin/mainworks.mjs') },
  });

  // Real coordination snapshot hitting the real control plane with the loop's headers.
  const coordinationSnapshot = () => {
    const incident = cycleFailureIncident(state.failures);
    return fetchJson('work-snapshot?view=coordination', 'loop-coord-token', {
      [loopPresenceHeader]: '20',
      [loopCycleFailureHeader]: incident ? encodeLoopCheckoutTrust(incident) : 'off',
    });
  };

  let failPersist = true;
  let startupPersisted = false;
  let persistFailures = 0;
  const beats: string[] = [];
  let supervisorRestarts = 0;
  let watchdogTimer: NodeJS.Timeout | undefined;
  const host = new EventEmitter() as unknown as NodeJS.Process;

  const armWatchdog = () => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      supervisorRestarts += 1;
      host.emit('SIGUSR2');
    }, watchdogWindowMs);
  };

  const failingEffects = {
    ...baseEffects,
    snapshot: coordinationSnapshot,
    reportCycleFailure: async () => { await coordinationSnapshot(); },
    persist: async () => {
      // Let the initial lock acquisition persist succeed, then fail every cycle persist.
      if (!startupPersisted) { startupPersisted = true; return; }
      if (failPersist) {
        persistFailures += 1;
        throw new Error(multiLineError);
      }
    },
    notify: async (beat: 'ready' | 'alive') => {
      beats.push(beat);
      armWatchdog();
    },
  };

  let sawBeforeThree = false;
  let sawAfterThree = false;
  let statusAtThree: any = null;
  let masterStatusAtThree: any = null;
  let homeIncidentsAtThree: ReturnType<typeof incidentsFromStatus> = [];

  const originalReport = failingEffects.reportCycleFailure;
  failingEffects.reportCycleFailure = async () => {
    await originalReport();
    if (state.failures.consecutive === 3 && !sawAfterThree) {
      sawAfterThree = true;
      statusAtThree = (await callApi(baseUrl, 'admin-1-token', 'status')).body;
      homeIncidentsAtThree = incidentsFromStatus(statusAtThree, [], Date.now());
      masterStatusAtThree = await masterStatusReport(root, config, path => fetchJson(path), async () => '');
      // GY-5882: failed cycles now report progress, so this run is stopped here; the hung-cycle
      // half below proves the watchdog still restarts a loop that actually stops.
      host.emit('SIGUSR2');
    }
  };

  const originalSnapshot = failingEffects.snapshot;
  failingEffects.snapshot = async () => {
    const snap = await originalSnapshot();
    if (state.failures.consecutive === 2 && !sawBeforeThree) {
      sawBeforeThree = true;
      const before = (await callApi(baseUrl, 'admin-1-token', 'status')).body;
      assert.equal(before.setup.cycleFailure, null, 'no incident before 3 consecutive failures');
      assert.equal(incidentsFromStatus(before, [], Date.now()).filter(i => i.kind === 'loop-failing').length, 0);
    }
    return snap;
  };

  // GY-5882: an unsupervised loop, so its incident line names no unit whatever cgroup this test runs in.
  const startedAt = Date.now();
  const firstRun = await runDaemon(config, state, failingEffects, daemonOptionsFixture({ intervalMs, identity: { pid: process.pid, host: 'test-host' }, signals: ['SIGUSR2'], process: host, environment, supervisorUnit: null }));
  if (watchdogTimer) clearTimeout(watchdogTimer);
  const elapsedMs = Date.now() - startedAt;

  // 1. GY-5882: a failed cycle that settled is real progress, so it feeds the watchdog and no restart is owed.
  assert.ok(firstRun.failed.length >= 3, `at least 3 cycles failed (got ${firstRun.failed.length})`);
  assert.ok(beats.filter(b => b === 'alive').length >= 3, 'each failed cycle told the watchdog the loop is alive');
  assert.equal(supervisorRestarts, 0, 'a slow or failing snapshot no longer causes a watchdog restart storm');
  assert.ok(elapsedMs < watchdogWindowMs * 3, `the failures ran under their own backoff before the third incident stopped the run (${elapsedMs}ms)`);

  // 1b. A cycle that genuinely stops still sends no keep-alive and is restarted within the window: the
  // supervisor ends the loop, and the run in part 3 below is the restarted loop, on the same cursor.
  let hungRestart = 0;
  const hungHost = new EventEmitter() as unknown as NodeJS.Process;
  let hungTimer: NodeJS.Timeout | undefined;
  let unlatch = () => {};
  const hung = new Promise<never>((_, reject) => { unlatch = () => reject(new Error('the snapshot never answered')); });
  const hungRun = runDaemon(config, state, {
    ...baseEffects,
    snapshot: () => hung,
    notify: async beat => {
      if (beat !== 'ready') return;
      if (hungTimer) clearTimeout(hungTimer);
      hungTimer = setTimeout(() => { hungRestart += 1; hungHost.emit('SIGUSR2'); unlatch(); }, watchdogWindowMs);
    },
  }, daemonOptionsFixture({ intervalMs, identity: { pid: process.pid, host: 'test-host' }, signals: ['SIGUSR2'], process: hungHost, environment }));
  const hungStarted = Date.now();
  const hungResult = await hungRun;
  if (hungTimer) clearTimeout(hungTimer);
  assert.equal(hungRestart, 1, 'the supervisor watchdog restarted a cycle that never settled');
  assert.ok(Date.now() - hungStarted < watchdogWindowMs * 4, `the hung cycle was restarted within the watchdog window (${Date.now() - hungStarted}ms)`);
  assert.equal(hungResult.failed.length, 1, 'the stopped cycle is recorded as the failure it is');

  // 2. After 3 consecutive failed cycles, /api/status, Home, and master status all showed the one incident line.
  assert.ok(sawBeforeThree, 'verified no incident after 2 consecutive failures');
  assert.ok(sawAfterThree, 'reached 3 consecutive failures');
  const expectedLine = `The loop has failed 3 cycles in a row: ${errorLine1}`;
  assert.equal(statusAtThree.setup.cycleFailure, expectedLine, '/api/status carries the incident with count and first line only');
  assert.ok(!String(statusAtThree.setup.cycleFailure).includes('second line'), 'only the first line of the error is shown');
  const loopIncidents = homeIncidentsAtThree.filter(i => i.kind === 'loop-failing');
  assert.equal(loopIncidents.length, 1, 'Home shows exactly one loop-failing incident');
  assert.equal(loopIncidents[0]!.broke, expectedLine);
  assert.equal(statusLine(statusAtThree, [], homeIncidentsAtThree, Date.now()).state, 'Stopped', 'Home status line marks factory Stopped');
  const matchingAttention = (masterStatusAtThree.attention ?? []).filter((a: any) => a.text === expectedLine);
  assert.equal(matchingAttention.length, 1, 'master status shows the cycle failure incident even when persist failed');

  // 3. Recovery: let persist succeed, run a cycle to completion, assert watchdog is fed and incident clears.
  failPersist = false;
  const recoveryBeats: string[] = [];
  const recoveryRun = await runDaemon(config, state, {
    ...baseEffects,
    snapshot: coordinationSnapshot,
    reportCycleFailure: async () => { await coordinationSnapshot(); },
    persist: async () => {},
    notify: async beat => { recoveryBeats.push(beat); },
  }, daemonOptionsFixture({ once: true, intervalMs, identity: { pid: process.pid, host: 'test-host' }, signals: [], environment }));
  assert.equal(recoveryRun.cycles.length, 1, 'one cycle completed after persist recovered');
  assert.deepEqual(recoveryBeats, ['ready', 'alive'], 'watchdog is fed once the cycle completes');
  const statusAfter = (await callApi(baseUrl, 'admin-1-token', 'status')).body;
  assert.equal(statusAfter.setup.cycleFailure, null, '/api/status clears the incident on completed cycle');
  assert.equal(incidentsFromStatus(statusAfter, [], Date.now()).filter(i => i.kind === 'loop-failing').length, 0, 'Home clears the incident');
  const masterStatusAfter = await masterStatusReport(root, config, path => fetchJson(path), async () => '');
  assert.equal((masterStatusAfter.attention ?? []).filter((a: any) => String(a.text).startsWith('The loop has failed')).length, 0, 'master status clears the incident');

  // 4. Lead typed command: confined Lead requests its own loop restart without human or host session.
  const printed: unknown[] = [];
  await withEnv({ [masterConfinementVariable]: 'master' }, async () => {
    await operationsCommand({
      context: {} as any,
      id: 'restart',
      args: ['restarting', 'failing', 'loop'],
      print: value => { printed.push(value); return value; },
      root,
      master: config,
      masterToken: 'loop-coord-token',
      masterApi: path => fetchJson(path),
      masterMutation: async () => ({}),
      coordinator: { actor: { id: 'lead-agent' } },
      cli: { commit: null },
      assertProtocol: () => {},
    });
  });
  assert.equal((printed[0] as any)?.requested, true, 'confined Lead restart records a typed restart request');
  assert.ok(existsSync(loopRestartRequestPath(config)), 'restart request file was written beside cursor');
  const reqData = JSON.parse(await readFile(loopRestartRequestPath(config), 'utf8'));
  assert.equal(reqData.reason, 'restarting failing loop');

  // The loop serves the Lead's restart request immediately (even if a trial is recorded in flight).
  state.mergeWriter.inFlights = [{ key: 'GY-99', head: 'a'.repeat(40), startedAt: new Date().toISOString() } as any];
  let loopRestartedByRequest = 0;
  const restartHost = new EventEmitter() as unknown as NodeJS.Process;
  await runDaemon(config, state, {
    ...baseEffects,
    snapshot: coordinationSnapshot,
    persist: async () => {},
  }, daemonOptionsFixture({ intervalMs, identity: { pid: process.pid, host: 'test-host' }, signals: ['SIGUSR2'], process: restartHost, root, deployUnit: () => null, restartLoop: async () => {
      loopRestartedByRequest += 1;
      restartHost.emit('SIGUSR2');
    } }));
  assert.equal(loopRestartedByRequest, 1, 'the loop restarted itself upon the Lead restart request');
  assert.ok(!existsSync(loopRestartRequestPath(config)), 'the restart request file was consumed');
});

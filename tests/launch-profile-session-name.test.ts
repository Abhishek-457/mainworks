import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatchWork, workerRunHandle, type WorkerRun } from '../src/master/dispatch.js';
import { DispatchReservedError } from '../src/master/dispatch-reservation.js';
import { loadMasterConfig, saveWorkerProfile, setupMaster } from '../src/master/config.js';
import { type WorkerProfile } from '../src/master/profiles.js';
import { profileHealth } from '../src/daemon/sessions.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { observeSessions } from '../src/model/session-state.js';
import { clearRuns, liveRun } from '../src/runner/registry.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { memoryRegistry, registryDocFixture } from './helpers/registry-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5432: when a launch profile whose agentName names one runtime (e.g. mainworks-cursor-1 or
// mainworks-opencode-3) is dispatched onto another runtime/account from the registry (e.g. opencode
// or agy), the session name must match the chosen runtime/account rather than reusing the profile's
// mismatched name, while profile occupancy and refusal diagnostics stay consistent.

after(() => clearRuns());

test('unit:sre-fault-pinned — worker session names match the chosen runtime and account, not a mismatched profile agentName, while profile occupancy and refusal stay accurate', async () => {
  clearRuns();
  const holder = await temporaryDirectory('launch-profile-session-name');
  const root = join(holder, 'repository');
  const credentials = join(holder, 'credentials');
  await mkdir(credentials, { mode: 0o700 });
  (await gitRepo({ root })).git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const coordinatorStatus = (async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }))) as typeof fetch;
  await setupMaster(root, { url: 'https://mainworks.example', token: 'coordinator-token-'.padEnd(40, 'x'), cliPath: fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url)), credentialDirectory: credentials, herdrWorkspace: 'w1V' }, coordinatorStatus);
  const master = await loadMasterConfig(root), hostId = master.hostId ?? 'unknown-host';
  const workerDir = join(holder, 'worker-credentials');
  await mkdir(workerDir, { mode: 0o700 });
  await mkdir(join(root, 'assigned'), { recursive: true });
  await mkdir(dirname(master.credentialFile), { recursive: true });

  const makeProfile = async (name: string, principal: string, agentName: string, kind: WorkerProfile['kind']): Promise<WorkerProfile> => {
    const credentialFile = join(workerDir, `${principal}.token`);
    await writeFile(credentialFile, `${principal}-token-`.padEnd(40, 'x'), { mode: 0o600 });
    const profile: WorkerProfile = { name, principal, agentName, mode: 'launch', kind, credentialFile, agentArgs: [], approvals: 'auto', environment: {} };
    await saveWorkerProfile(root, profile, async () => ({ actor: { id: principal, role: 'worker' } }));
    return profile;
  };

  const cursorPrimary = await makeProfile('cursor-primary', 'mainworks-cursor-1', 'mainworks-cursor-1', 'cursor');
  const cursorSecondary = await makeProfile('cursor-secondary', 'mainworks-cursor-2', 'mainworks-cursor-2', 'cursor');
  const opencodeMatching = await makeProfile('opencode-3', 'mainworks-opencode-3', 'mainworks-opencode-3', 'opencode');
  const allProfiles = [cursorPrimary, cursorSecondary, opencodeMatching];

  // Registry has opencode and agy in the worker role; cursor has no role and 0 live sessions.
  const registry = registryDocFixture({
    runtimes: ['opencode', { name: 'agy', launch: { kind: 'agy', args: ['--dangerously-skip-permissions'], headlessArgs: ['--print', '{request}'] } }, 'cursor'],
    models: [{ name: 'm-oc', id: 'opencode-model' }, { name: 'm-agy', id: 'agy-model' }, { name: 'm-cur', id: 'cursor-model' }],
    accounts: [
      { name: 'opencode', runtime: 'opencode', model: 'm-oc', credential: { host: hostId, home: null } },
      { name: 'agy', runtime: 'agy', model: 'm-agy', credential: { host: hostId, home: null } },
      { name: 'cursor', runtime: 'cursor', model: 'm-cur', credential: { host: hostId, home: null } },
    ],
    roles: [{ name: 'worker', accounts: ['opencode', 'agy'], concurrency: 3 }],
  });
  const at = '2026-12-08T14:40:00.000Z';
  const { client } = memoryRegistry(registry, { actor: 'master' });
  const probe = { registry: client, quota: false, cacheMs: 0, smoke: async () => ({ ok: true }), now: () => Date.parse(at) } as never;

  const makeWork = (key: string) => workFixture({
    id: `work-${key}`, key, title: `Work ${key}`, priority: 1, lane: 'low',
    pipeline: { reworkRounds: 0, attempts: [] } as never, createdAt: at, updatedAt: at, stageEnteredAt: at,
    criteria: [{ id: 'AC-1', text: 'Done', proofs: ['unit:sre-fault-pinned'] }],
  }) as any;

  // Controllable headless exec so runs stay live until explicitly released.
  const finishers: (() => void)[] = [];
  const holdExec: HeadlessExec = () => new Promise<string>(resolve => { finishers.push(() => resolve('')); });
  const prepare = async (_r: string, _k: string) => ({ epoch: 1, path: join(root, 'assigned'), base: 'c'.repeat(40) });

  // 1. Dispatch GY-5361 on cursor-primary -> registry selects opencode.
  const item1 = makeWork('GY-5361');
  const recordedRuns: WorkerRun[] = [];
  const first = await dispatchWork(root, item1, cursorPrimary, {
    allWork: [item1], prepare, release: async () => {}, observedAt: at, headless: holdExec, startupMs: 0,
    remoteHost: async () => null, verificationMaps: async () => [], probe,
    onRun: async run => { recordedRuns.push(run); },
  });

  assert.equal(first.runtime, 'opencode');
  assert.equal(first.account?.environment, 'opencode');
  assert.notEqual(first.agentName, 'mainworks-cursor-1', 'session name must not reuse mismatched cursor profile name on opencode');
  assert.match(first.agentName, /^opencode-gy-5361-1$/, 'session name reflects chosen runtime/account and attempt');
  assert.equal(liveRun('mainworks-cursor-1'), null, 'mismatched profile agentName is not registered as a live run');
  assert.equal(liveRun(first.agentName)?.agent, 'opencode', 'live run is registered under the runtime-matching session name');

  // Recorded session handle and session-liveness outcome attribute the runtime-matching session name.
  assert.equal(recordedRuns.length, 1);
  const handle = workerRunHandle(item1, cursorPrimary, hostId, recordedRuns[0]!);
  assert.equal(handle.agentName, first.agentName);
  assert.equal(handle.runtime, 'opencode');
  const endedReport = observeSessions(
    [{ ...item1, lease: null, pipeline: { ...item1.pipeline, attempts: [{ epoch: 1, owner: cursorPrimary.principal, claimedAt: at, endedAt: at, end: 'expired' }] }, sessions: [{ ...handle, startedAt: at, updatedAt: at, observed: 'working', observedAt: at, missedReports: 0 }] }],
    [],
    new Date(Date.parse(at) + 60_000),
    { hostId },
  );
  assert.match(endedReport.entries[0]?.outcome ?? '', /opencode runtime .* no longer reports session opencode-gy-5361-1/);
  assert.doesNotMatch(endedReport.entries[0]?.outcome ?? '', /mainworks-cursor-1/);

  // 2. Profile health sees cursor-primary busy (naming its real session/runtime) and cursor-secondary free.
  const state = emptyDaemonState(await loadMasterConfig(root));
  const health = profileHealth(allProfiles, {}, [], state, Date.parse(at));
  const primaryHealth = health.find(h => h.profile.name === 'cursor-primary')!;
  const secondaryHealth = health.find(h => h.profile.name === 'cursor-secondary')!;
  assert.equal(primaryHealth.busy, true, 'cursor-primary is marked busy while its worker runs');
  assert.equal(primaryHealth.healthy, false);
  assert.match(primaryHealth.reason ?? '', /GY-5361/);
  assert.match(primaryHealth.reason ?? '', /opencode-gy-5361-1/);
  assert.equal(secondaryHealth.busy, false, 'cursor-secondary remains free');
  assert.equal(secondaryHealth.healthy, true);

  // 3. Re-dispatching on busy cursor-primary refuses with DispatchReservedError naming what runs and which profiles are free.
  const item2 = makeWork('GY-5362');
  await assert.rejects(
    dispatchWork(root, item2, cursorPrimary, {
      allWork: [item2], prepare, release: async () => {}, observedAt: at, headless: holdExec, startupMs: 0,
      remoteHost: async () => null, verificationMaps: async () => [], probe,
    }),
    (error: unknown) => {
      assert.ok(error instanceof DispatchReservedError, `expected DispatchReservedError, got ${String(error)}`);
      assert.match(error.message, /GY-5361/);
      assert.match(error.message, /opencode-gy-5361-1/);
      assert.match(error.message, /cursor-secondary/);
      return true;
    },
  );

  // 4. Dispatching GY-5362 on cursor-secondary succeeds when opencode is excluded and registry picks agy.
  const second = await dispatchWork(root, item2, cursorSecondary, {
    allWork: [item2], prepare, release: async () => {}, observedAt: at, headless: holdExec, startupMs: 0,
    remoteHost: async () => null, verificationMaps: async () => [], exclude: ['opencode'], probe,
  });
  assert.equal(second.runtime, 'agy');
  assert.equal(second.agentName, 'agy-gy-5362-1', 'second profile on agy also names the chosen runtime, not mainworks-cursor-2');

  // 5. A profile whose agentName already matches the chosen runtime keeps its configured agentName.
  const item3 = makeWork('GY-5363');
  const third = await dispatchWork(root, item3, opencodeMatching, {
    allWork: [item3], prepare, release: async () => {}, observedAt: at, headless: holdExec, startupMs: 0,
    remoteHost: async () => null, verificationMaps: async () => [], probe,
  });
  assert.equal(third.runtime, 'opencode');
  assert.equal(third.agentName, 'mainworks-opencode-3', 'matching runtime profile keeps its configured agentName');

  // 6. Inverse action: finishing the first run frees cursor-primary so it is healthy and dispatchable again.
  finishers[0]!();
  for (let i = 0; i < 50 && liveRun(first.agentName); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(liveRun(first.agentName), null, 'ended run is no longer live');
  const afterHealth = profileHealth([cursorPrimary], {}, [], state, Date.parse(at))[0]!;
  assert.equal(afterHealth.busy, false, 'cursor-primary is free after its run ends');
  assert.equal(afterHealth.healthy, true);

  for (const finish of finishers.slice(1)) finish();
  clearRuns();
});

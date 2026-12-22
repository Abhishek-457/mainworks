import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { coolSessionHost, type HostRecord } from '../src/hosts.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { holdLeadLaunches, leadSessionsRunning, spawnHeadless, workerRunsDirectory } from '../src/headless-session.js';
import { readRunMeta, signalRun } from '../src/runner/pi.js';
import { loadRefusal, loadWaitDetailOf, loadWaitPhrase, leadRoomRefusal } from '../src/remote-session.js';
import { acquireVerificationSlot, slotsDirectoryVariable, tryTakeHostTrialSlot, tryTakeIdleHostTrialSlot, writeMachines, type HeldSlot } from '../src/master/verification-slots.js';
import { emptyDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { runDaemon } from '../src/daemon/run.js';
import { latestLoadWait } from '../src/daemon/cycle-dispatch.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { encodeLoopCheckoutTrust, loopBuildersWaitHeader, loopPresenceHeader } from '../src/model/loop-presence.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { verificationQueue } from '../src/server/worker-verification-queue.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { runFiles } from '../src/runner/pi.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { apiOk } from './helpers/api.js';
import { withEnv } from './helpers/env.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { until } from './helpers/until.js';
import { workFixture } from './helpers/work-fixture.js';
import { lifecycle } from './helpers/work-lifecycle.js';

// GY-5836: A launch wait names each machine's own refusal and its sessions and trials in use,
// and lead status testQueue counts pending/running Builder checks from the worker verification queue.

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const proof = 'e2e:launch-wait-names-each-host';
const repository = 'cryptob1/mainworks';
const hostA = 'gy-compute@hostA';
const hostB = 'gy-compute@hostB';
const added = '2026-12-01T00:00:00.000Z';

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker1: Principal = { id: 'worker-1', role: 'worker', sessionKind: 'ai' };
const worker2: Principal = { id: 'worker-2', role: 'worker', sessionKind: 'ai' };
const credentials = [admin, coordinator, worker1, worker2].map(p => ({ ...p, token: `gy5836-${p.id}-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(entry => entry.id === principal.id)!.token;

let engine: Engine, url = '';
useTestStore('launch-wait-names-each-host', { leaseSeconds: 600, repository, principals: credentials, credentials }, ctx => {
  ({ engine, url } = ctx);
  engine.gitRunner = null;
});

interface ProbeSeed {
  cores: number;
  load: number;
  runs?: number;
  celsius?: number;
  away?: boolean;
}

const probeLines = ({ cores, load, runs = 0, celsius = 50 }: ProbeSeed) => [
  `shim ${hostShimDigest}`,
  `verbs ${hostShimVerbs.join(' ')}`,
  'user 1001 gy-compute',
  `cores ${cores}`,
  `load ${load.toFixed(2)}`,
  `temp-median ${celsius}`,
  'cpu 100 0 100 800 0 0 0 0 0 0',
  `runs ${runs}`,
  'launch-check claude-b pass',
].join('\n');

async function createYard(
  hosts: (HostRecord & { probe: ProbeSeed; cooldown?: string })[],
  options: { leadSessions?: number } = {},
) {
  const world = await temporaryDirectory('gy-5836-world');
  // Executable shims live inside the worktree so tests still work when /tmp is mounted noexec.
  const bin = await temporaryDirectory('gy-5836-bin', process.cwd());
  const machine = join(world, 'config', 'mainworks', 'machine');
  const slotsDir = join(world, 'heavy-jobs');
  const probes = join(world, 'probes');
  const credsDir = join(world, 'creds');
  await Promise.all([
    mkdir(machine, { recursive: true }),
    mkdir(slotsDir, { recursive: true }),
    mkdir(probes, { recursive: true }),
    mkdir(credsDir, { recursive: true }),
  ]);

  const hostsFile = join(machine, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify(hosts.map(({ probe: _p, cooldown: _c, ...record }) => record)));
  for (const host of hosts) {
    if (host.cooldown) await coolSessionHost(host.target, host.cooldown, hostsFile);
    const path = join(probes, host.target);
    if (host.probe.away) await writeFile(path, '__AWAY__');
    else await writeFile(path, probeLines(host.probe));
  }

  await writeFile(
    join(bin, 'ssh'),
    `#!/bin/sh
for arg; do case "$arg" in gy-compute@*) target="$arg";; esac; done
file=${JSON.stringify(probes)}/"$target"
if [ -f "$file" ]; then
  if [ "$(cat "$file")" = "__AWAY__" ]; then
    echo "ssh: connect to host $target: Connection refused" >&2
    exit 255
  fi
  cat "$file"
  exit 0
fi
exit 255
`,
    { mode: 0o755 },
  );
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const repo = await gitRepo({ root: join(world, 'repo'), files: { 'README.md': '# repo\n' } });
  const base = execFileSync('git', ['-C', repo.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const claudeHome = join(world, 'claude-b-home');
  await mkdir(claudeHome, { recursive: true });
  await writeFile(join(claudeHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok' } }), { mode: 0o600 });

  const coordTokenFile = join(credsDir, 'coordinator.token');
  const workerTokenFile = join(credsDir, 'worker.token');
  const cli = join(bin, 'mainworks.mjs');
  await writeFile(coordTokenFile, `${tokenOf(coordinator)}\n`, { mode: 0o600 });
  await writeFile(workerTokenFile, `${tokenOf(worker1)}\n`, { mode: 0o600 });
  await writeFile(cli, '#!/usr/bin/env node\n', { mode: 0o755 });

  const profile = {
    name: 'worker-claude',
    mode: 'launch' as const,
    agentName: 'worker-claude',
    principal: worker1.id,
    credentialFile: workerTokenFile,
    kind: 'claude' as const,
    agentArgs: [],
    approvals: 'auto' as const,
    args: ['claude', '-p', '{prompt}'],
    environment: { CLAUDE_CONFIG_DIR: claudeHome, PATH: `${bin}:${process.env.PATH}` },
  };
  const masterConfig = {
    version: 1 as const,
    url,
    hostId: 'build-host',
    masterAgentName: 'lead',
    repository,
    baseBranch: 'main',
    credentialFile: coordTokenFile,
    cliPath: cli,
    workers: [profile],
    reviewers: [],
    producers: [],
    run: { intervalSeconds: 20, producerTimeoutMinutes: 120, ...(options.leadSessions !== undefined ? { leadSessions: options.leadSessions } : {}) },
  };
  await mkdir(join(repo.root, '.mainworks'), { recursive: true });
  await writeFile(join(repo.root, '.mainworks', 'master.json'), JSON.stringify(masterConfig), { mode: 0o600 });

  const claudeModel = { name: 'claude-sonnet', id: 'claude-sonnet', tier: 'strong' as const };
  const claudeAccount = {
    name: 'claude-b',
    runtime: 'claude',
    model: 'claude-sonnet',
    enabled: true,
    credential: { host: 'build-host', home: claudeHome },
    quota: { loggedIn: true, state: 'available' as const, usage: [], resetsAt: null, reason: null, since: added },
    smoke: { result: 'pass' as const, reason: null },
  };
  const claudeRuntime = {
    name: 'claude',
    launch: { kind: 'claude', command: join(bin, 'claude'), args: ['-p', '{prompt}'], headlessArgs: ['-p', '{request}'], homeVariable: 'CLAUDE_CONFIG_DIR', environment: { PATH: `${bin}:${process.env.PATH}` } },
  };
  const probe = {
    cacheMs: 0,
    registry: {
      document: async () => ({
        version: 1,
        revision: 1,
        runtimes: [claudeRuntime],
        accounts: [claudeAccount],
        models: [claudeModel],
        sessions: [],
        roles: [{ name: 'worker', accounts: [claudeAccount.name], runtimes: [claudeRuntime.name] }],
      }),
      select: async (input: { exclude?: string[] }) => {
        if ((input.exclude ?? []).includes(claudeAccount.name)) return { selected: false, reason: 'no eligible accounts', skipped: [], revision: 1 };
        return {
          selected: true,
          account: claudeAccount,
          runtime: claudeRuntime,
          model: claudeModel,
          session: { id: `sess-${randomUUID()}`, role: 'worker', account: claudeAccount.name, host: 'build-host', startedAt: added },
          reason: `selected ${claudeAccount.name}`,
          skipped: [],
          revision: 1,
        };
      },
      end: async () => {},
    } as any,
  };

  const runsByHost = new Map<string, string[]>();
  const env = { MAINWORKS_CLUSTER_HOME: dirname(hostsFile), [slotsDirectoryVariable]: slotsDir, PATH: `${bin}:${process.env.PATH}` };
  let seq = 0;

  const dispatchOnce = async (work: Work, customProfile = { ...profile, name: `worker-${++seq}`, agentName: `worker-${seq}` }) => {
    let launchedArgs: string[] | null = null;
    const result = await withEnv(env, () => dispatchWork(repo.root, work, customProfile as any, {
      probe,
      allWork: [work],
      observedAt: new Date().toISOString(),
      verificationMaps: async () => [],
      startupMs: 0,
      prepare: async () => ({ epoch: 1, path: repo.root, branch: `mainworks/${work.key.toLowerCase()}-1`, base }),
      release: async () => {},
      headless: async (_command, args, opts: any) => {
        launchedArgs = args;
        const at = args.indexOf('session');
        const host = at > 0 && args[at - 1] === 'host' ? args[at + 1] : 'lead';
        runsByHost.set(host, [...(runsByHost.get(host) ?? []), opts.run]);
        await writeFile(runFiles(opts.run).meta, JSON.stringify({
          version: 1, id: work.key, command: 'claude', pid: process.pid, identity: null, containment: 'setsid', unit: null,
          startedAt: new Date().toISOString(), timeoutMs: 60_000, exitGraceMs: 0,
        }));
        return new Promise<string>(() => {});
      },
    }));
    const args: string[] = launchedArgs ?? [];
    const at = args.indexOf('session');
    const host = at > 0 && args[at - 1] === 'host' ? args[at + 1] : launchedArgs ? 'lead' : null;
    return { result, host };
  };

  const fillSession = async () => {
    const key = `GY-${9100 + ++seq}`;
    const item = workFixture({ id: `w-${key}`, key, title: 'Fill session', stage: 'build', criteria: [{ id: 'AC-1', text: 'Runs', proofs: [] }] });
    return dispatchOnce(item);
  };

  const endOnHost = async (host: string, count = 1) => {
    const list = runsByHost.get(host) ?? [];
    for (const runDir of list.splice(0, count)) await writeFile(runFiles(runDir).exit, '0');
  };

  return { root: repo.root, hostsFile, slotsDir, env, masterConfig, profile, dispatchOnce, fillSession, endOnHost };
}

test(`${proof} — AC-1: dispatch wait in loop journal and lead status Builders line names each host's refusal, sessions and trials, and clears when a slot frees`, async t => {
  await engine.store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');

  // Start with hostA (cap 6) and hostB (cap 4) both open so we can place 6 real sessions on hostA and 1 on hostB, then pause hostB with a reason and fill 2 real sessions on the lead host.
  const yard = await createYard([
    { target: hostA, addedAt: added, sessions: 6, factories: [repository], probe: { cores: 36, load: 2, runs: 0 } },
    { target: hostB, addedAt: added, sessions: 4, factories: [repository], probe: { cores: 12, load: 1, runs: 0 } },
  ], { leadSessions: 2 });

  // Place 6 real sessions on hostA, 1 on hostB, then pause hostB with a reason, then place 2 real sessions on lead.
  for (let i = 0; i < 6; i++) assert.equal((await yard.fillSession()).host, hostA, `session ${i + 1} goes to hostA`);
  assert.equal((await yard.fillSession()).host, hostB, 'session 7 goes to hostB while open');
  const pauseReason = 'Docker image stream truncated';
  await coolSessionHost(hostB, pauseReason, yard.hostsFile);
  for (let i = 0; i < 2; i++) assert.equal((await yard.fillSession()).host, 'lead', `lead session ${i + 1} goes to lead host`);
  assert.equal(leadSessionsRunning(yard.root), 2);

  // Hold real trial slots in heavyJobsDirectory: 1 Builder check and 1 merge trial on hostA, 0 on hostB, and 1 release check on lead host.
  writeMachines(yard.slotsDir, [
    { name: 'build-host', local: true, away: false, cores: 24, busy: 2, celsius: 45 },
    { name: hostA, away: false, cores: 36, busy: 2, celsius: 45 },
    { name: hostB, away: false, cores: 12, busy: 1, celsius: 45 },
  ]);
  const heldSlots: HeldSlot[] = [];
  t.after(() => { for (const slot of heldSlots) slot.release(); });

  const builderSlot = await tryTakeIdleHostTrialSlot(yard.slotsDir, 'builder trial check GY-101', repository, { host: hostA });
  assert.ok(builderSlot && builderSlot.host === hostA, 'took Builder check trial slot on hostA');
  heldSlots.push(builderSlot);

  const mergeSlot = await tryTakeHostTrialSlot(yard.slotsDir, 'test merge GY-102', repository, 'merge trial');
  assert.ok(mergeSlot && mergeSlot.host === hostA, 'took merge trial slot on hostA');
  heldSlots.push(mergeSlot);

  const gateSlot = await acquireVerificationSlot({ directory: yard.slotsDir, label: 'test merge batch-gate', project: repository, step: 'batch gate', reserved: true });
  assert.ok(gateSlot, 'took release check slot on lead host');
  heldSlots.push(gateSlot);

  // File a real ready work item in the control plane for the loop to dispatch.
  const readyItem = await lifecycle(engine, admin, {
    type: 'bug',
    title: 'Ready item waiting on capacity',
    criteria: [{ id: 'AC-1', text: 'Launches when room opens', proofs: [proof] }],
  });

  // Run one real loop pass via runDaemon against the real control plane, capturing the loop journal.
  const state = emptyDaemonState(yard.masterConfig as any);
  const journal: string[] = [];
  const effects = loopEffects({
    credentials: async () => ({ [yard.profile.name]: { available: true, reason: null } }),
    snapshot: async () => {
      const buildersWait = latestLoadWait(state.actions);
      const snap = await apiOk(url, tokenOf(coordinator), 'work-snapshot', {
        headers: {
          [coordinationViewHeader]: 'coordination',
          [loopPresenceHeader]: '20',
          [loopBuildersWaitHeader]: buildersWait ? encodeLoopCheckoutTrust(loadWaitDetailOf(buildersWait.detail)) : 'off',
        },
      });
      return { work: snap.work as Work[], now: snap.now, workerVerifications: snap.workerVerifications };
    },
    dispatch: async (item, prof) => (await yard.dispatchOnce(item, prof as any)).result,
    persist: async next => writeDaemonState(yard.masterConfig as any, next),
  });

  await withEnv(yard.env, () => runDaemon(yard.masterConfig as any, state, effects, {
    once: true,
    intervalMs: 20_000,
    identity: { pid: process.pid, host: 'build-host' },
    log: line => journal.push(line),
  }));

  // 1) Check the loop journal line for the ready item's dispatch wait.
  const waitLine = journal.find(line => line.includes(`Dispatch of ${readyItem.key} ${loadWaitPhrase}:`));
  assert.ok(waitLine, `expected dispatch wait line in loop journal, got:\n${journal.join('\n')}`);
  assert.ok(!waitLine.includes('no compute host has room'), `must drop blanket 'no compute host has room': ${waitLine}`);
  assert.match(waitLine, /hostA: sessions 6 of 6, 2 trials \(1 Builder check, 1 merge trial\)/, `hostA refusal + sessions + trials: ${waitLine}`);
  assert.match(waitLine, /hostB: paused \(Docker image stream truncated\), sessions 1 of 4, 0 trials/, `hostB refusal + sessions + trials: ${waitLine}`);
  assert.match(waitLine, /lead host runs 2 of 2 sessions, 1 trial \(release check\)/, `lead host refusal + sessions + trials: ${waitLine}`);

  // 2) Check lead status's Builders line and item waiting line against the real control plane and persisted daemon state.
  const report = await withEnv(yard.env, () => masterStatusReport(yard.root, yard.masterConfig as any, async path => {
    if (path.startsWith('work-snapshot') || path === 'status' || path === 'owner') return apiOk(url, tokenOf(coordinator), path);
    throw Object.assign(new Error('not needed'), { status: 404 });
  }, async () => { throw new Error('no git'); }));

  const buildersLine = report.attention.find(entry => entry.subject === 'Builders');
  assert.ok(buildersLine, `expected Builders attention line in lead status: ${JSON.stringify(report.attention)}`);
  assert.ok(!buildersLine.text.includes('no compute host has room'), `Builders line must drop blanket phrase: ${buildersLine.text}`);
  assert.match(buildersLine.text, /^New Builders wait: /, buildersLine.text);
  assert.match(buildersLine.text, /hostA: sessions 6 of 6, 2 trials \(1 Builder check, 1 merge trial\)/, buildersLine.text);
  assert.match(buildersLine.text, /hostB: paused \(Docker image stream truncated\), sessions 1 of 4, 0 trials/, buildersLine.text);
  assert.match(buildersLine.text, /lead host runs 2 of 2 sessions, 1 trial \(release check\)/, buildersLine.text);

  const itemRow = report.items.find(row => row.key === readyItem.key);
  assert.ok(itemRow?.waiting, `ready item should show waiting in lead status: ${JSON.stringify(itemRow)}`);
  assert.ok(!itemRow.waiting.includes('no compute host has room'), itemRow.waiting);
  assert.match(itemRow.waiting, /hostA: sessions 6 of 6/, itemRow.waiting);

  // 2b) The loop's next coordination poll carries the same refusal to /api/status buildersWait (Overview).
  await effects.snapshot();
  const statusDuring = await apiOk(url, tokenOf(admin), 'status') as { buildersWait: string | null };
  assert.equal(statusDuring.buildersWait, loadWaitDetailOf(latestLoadWait(state.actions)!.detail), '/api/status buildersWait carries the exact per-host wait detail');

  // 3) Inverse: free one session on hostA -> next cycle dispatches the item onto hostA and clears the Builders wait.
  await yard.endOnHost(hostA, 1);
  journal.length = 0;
  await withEnv(yard.env, () => runDaemon(yard.masterConfig as any, state, effects, {
    once: true,
    intervalMs: 20_000,
    identity: { pid: process.pid, host: 'build-host' },
    log: line => journal.push(line),
  }));
  assert.ok(journal.some(line => line.includes(`Dispatched ${readyItem.key}`)), `ready item launches once hostA frees a slot:\n${journal.join('\n')}`);
  await effects.snapshot();
  assert.equal((await apiOk(url, tokenOf(admin), 'status') as { buildersWait: string | null }).buildersWait, null, '/api/status buildersWait clears once the item dispatches');
  const afterReport = await withEnv(yard.env, () => masterStatusReport(yard.root, yard.masterConfig as any, async path => {
    if (path.startsWith('work-snapshot') || path === 'status' || path === 'owner') return apiOk(url, tokenOf(coordinator), path);
    throw Object.assign(new Error('not needed'), { status: 404 });
  }, async () => { throw new Error('no git'); }));
  assert.equal(afterReport.attention.find(entry => entry.subject === 'Builders'), undefined, 'Builders wait clears once the item dispatches');
});

test(`${proof} — AC-1 sibling paths: hot host, away host with reason, lead load hold, and no-host fallback`, async () => {
  const yard = await createYard([
    { target: hostA, addedAt: added, sessions: 6, factories: [repository], probe: { cores: 24, load: 2, celsius: 92 } },
    { target: hostB, addedAt: added, sessions: 4, factories: [repository], probe: { cores: 24, load: 1, away: true } },
  ], { leadSessions: 2 });

  holdLeadLaunches('New sessions held: load 61 on 24 cores');
  try {
    const work = workFixture({ id: 'w-hot', key: 'GY-9500', title: 'Hot & away', stage: 'build', criteria: [{ id: 'AC-1', text: 'Waits', proofs: [] }] });
    const err = await yard.dispatchOnce(work).then(() => null, (e: unknown) => e);
    const wait = loadRefusal(err);
    assert.ok(wait, `expected load wait, got ${String(err)}`);
    assert.ok(!wait.includes('no compute host has room'), wait);
    assert.match(wait, /hostA: hot \(92°C\/85°C\), sessions 0 of 6, 0 trials/, wait);
    assert.match(wait, /hostB: away \([^)]*Connection refused[^)]*\), sessions 0 of 4, 0 trials/, wait);
    assert.match(wait, /lead host is held \(load 61 on 24 cores\), sessions 0 of 2, 0 trials/, wait);
  } finally {
    holdLeadLaunches(null);
  }

  // Fallback with no compute hosts configured still names lead host sessions and trials.
  const fallback = leadRoomRefusal(2, 2, null, [], yard.slotsDir);
  assert.ok(fallback);
  assert.match(fallback, /^no compute host has room and the lead host runs 2 of 2 sessions, 0 trials$/);
});

test(`${proof} — AC-2: with two Builder checks pending or running in the worker verification queue and nothing awaiting merge, lead status testQueue reports builderChecks 2 beside count 0`, async t => {
  await engine.store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');

  const prevWait = verificationQueue.waitMs;
  verificationQueue.waitMs = 30_000;
  t.after(() => { verificationQueue.waitMs = prevWait; });

  const yard = await createYard([], { leadSessions: 2 });
  git(yard.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

  // Create two claimed work items with registered workspaces on the real control plane.
  const item1 = await lifecycle(engine, admin, { type: 'bug', title: 'Builder check 1', criteria: [{ id: 'AC-1', text: 'Passes', proofs: [proof] }] }, { claim: worker1 });
  const item2 = await lifecycle(engine, admin, { type: 'bug', title: 'Builder check 2', criteria: [{ id: 'AC-1', text: 'Passes', proofs: [proof] }] }, { claim: worker2 });
  const wt1 = join(dirname(yard.root), 'wt-1'), wt2 = join(dirname(yard.root), 'wt-2');
  const branch1 = `mainworks/${item1.key.toLowerCase()}-1`, branch2 = `mainworks/${item2.key.toLowerCase()}-1`;
  git(yard.root, 'worktree', 'add', '-qb', branch1, wt1);
  git(yard.root, 'worktree', 'add', '-qb', branch2, wt2);
  const head1 = git(wt1, 'rev-parse', 'HEAD'), head2 = git(wt2, 'rev-parse', 'HEAD');
  await engine.execute(worker1, 'workspace', item1.id, { epoch: 1, host: 'build-host', path: wt1, branch: branch1 }, randomUUID());
  await engine.execute(worker2, 'workspace', item2.id, { epoch: 1, host: 'build-host', path: wt2, branch: branch2 }, randomUUID());

  // Enqueue two real Builder checks: take the first so it is 'running', leave the second 'queued' (pending).
  const req1 = apiOk(url, tokenOf(worker1), `work/${item1.id}/worker-verification`, { method: 'POST', body: { mode: 'check', check: 'test', head: head1, epoch: 1 } });
  req1.catch(() => {});
  await until(async () => ((await apiOk(url, tokenOf(coordinator), 'work-snapshot')).workerVerifications as unknown[]).length === 1, 'first Builder check queued', 2_000, 10);
  const taken1 = await apiOk(url, tokenOf(coordinator), 'worker-verifications/take', { method: 'POST', body: { host: 'build-host' } }) as { id: string }[];
  assert.equal(taken1.length, 1, 'coordinator took first Builder check so it is running');

  const req2 = apiOk(url, tokenOf(worker2), `work/${item2.id}/worker-verification`, { method: 'POST', body: { mode: 'trial', head: head2, epoch: 1 } });
  req2.catch(() => {});
  await until(async () => ((await apiOk(url, tokenOf(coordinator), 'work-snapshot')).workerVerifications as unknown[]).length === 2, 'second Builder check queued beside running one', 2_000, 10);

  const state = emptyDaemonState(yard.masterConfig as any);
  await writeDaemonState(yard.masterConfig as any, state);
  const readStatus = () => withEnv(yard.env, () => masterStatusReport(yard.root, yard.masterConfig as any, async path => {
    if (path.startsWith('work-snapshot') || path === 'status' || path === 'owner') return apiOk(url, tokenOf(coordinator), path);
    throw Object.assign(new Error('not needed'), { status: 404 });
  }, async () => { throw new Error('no git'); }));

  // With 1 running and 1 queued Builder check and nothing awaiting merge: count is 0, builderChecks is 2.
  const during = await readStatus();
  assert.equal(during.workerVerifications.length, 2, 'control plane reports both pending and running Builder checks');
  assert.deepEqual(during.workerVerifications.map((entry: { state: string }) => entry.state).sort(), ['queued', 'running']);
  assert.equal(during.testQueue.count, 0, 'nothing awaits merge');
  assert.equal((during.testQueue as { builderChecks?: number }).builderChecks, 2, 'lead status testQueue reports builderChecks 2');

  // Inverse: finish the running check -> builderChecks drops to 1; take and finish the queued check -> drops to 0.
  await apiOk(url, tokenOf(coordinator), 'worker-verifications/finish', { method: 'POST', body: { id: taken1[0]!.id, result: { check: 'test', head: head1, passed: true, output: 'ok' } } });
  await req1;
  const oneLeft = await readStatus();
  assert.equal(oneLeft.testQueue.count, 0);
  assert.equal((oneLeft.testQueue as { builderChecks?: number }).builderChecks, 1, 'finishing one Builder check drops builderChecks to 1');

  const taken2 = await apiOk(url, tokenOf(coordinator), 'worker-verifications/take', { method: 'POST', body: { host: 'build-host' } }) as { id: string }[];
  assert.equal(taken2.length, 1);
  await apiOk(url, tokenOf(coordinator), 'worker-verifications/finish', { method: 'POST', body: { id: taken2[0]!.id, result: { head: head2, host: 'build-host', passed: true, failures: [], output: 'ok' } } });
  await req2;
  const after = await readStatus();
  assert.equal(after.testQueue.count, 0);
  assert.equal((after.testQueue as { builderChecks?: number }).builderChecks, 0, 'finishing both Builder checks drops builderChecks to 0');
});

test(`${proof} — AC-3: with leadSessions 2 and two compute hosts that fail preparation, five concurrent launches leave at most 2 running on the lead host and 3 waiting with the lead-host reason`, { timeout: 120_000 }, async t => {
  await engine.store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');

  const world = await temporaryDirectory('gy-5836-ac3-world');
  const bin = await temporaryDirectory('gy-5836-ac3-bin', process.cwd());
  const machine = join(world, 'config', 'mainworks', 'machine');
  const slotsDir = join(world, 'heavy-jobs');
  const credsDir = join(world, 'creds');
  const startedDir = join(world, 'started-local');
  const claudeHome = join(world, 'claude-b-home');
  await Promise.all([
    mkdir(machine, { recursive: true }),
    mkdir(slotsDir, { recursive: true }),
    mkdir(credsDir, { recursive: true }),
    mkdir(startedDir, { recursive: true }),
    mkdir(claudeHome, { recursive: true }),
  ]);

  const hostsFile = join(machine, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([
    { target: hostA, addedAt: added, sessions: 1, factories: [repository] },
    { target: hostB, addedAt: added, sessions: 1, factories: [repository] },
  ]));

  // Both compute hosts answer probe as ready/cool, but every preparation call fails after a brief SSH step,
  // overlapping with concurrent lead-host launches within the same second (the exact 03:18Z race).
  const healthyProbe = probeLines({ cores: 24, load: 1, runs: 0 });
  await writeFile(
    join(bin, 'ssh'),
    `#!/bin/sh
last=""
for arg; do last="$arg"; done
if [ "$last" = "probe" ]; then
  cat <<'EOF'
${healthyProbe}
EOF
  exit 0
fi
sleep 0.35
echo "prepare-run refused: image storage read-only" >&2
exit 1
`,
    { mode: 0o755 },
  );

  // Local fallback runtime: records its own launch and stays alive until stopped.
  await writeFile(
    join(bin, 'claude'),
    `#!/bin/sh
echo "$$" > ${JSON.stringify(startedDir)}/proc-"$$"-"$(date +%s%N)"
exec sleep 60
`,
    { mode: 0o755 },
  );

  // Real CLI wrapper invoking src/cli.ts (dispatch launches `[process.execPath, config.cliPath, 'host', 'session', ...]`).
  const tsxEntry = createRequire(join(process.cwd(), 'package.json')).resolve('tsx');
  const cli = join(bin, 'mainworks-cli.mjs');
  await writeFile(
    cli,
    `import { spawnSync } from 'node:child_process';
const result = spawnSync(process.execPath, ['--import', ${JSON.stringify(tsxEntry)}, ${JSON.stringify(join(process.cwd(), 'src', 'cli.ts'))}, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
    { mode: 0o755 },
  );

  const repo = await gitRepo({ root: join(world, 'repo'), files: { 'README.md': '# repo\n' } });
  const base = execFileSync('git', ['-C', repo.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await writeFile(join(claudeHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok' } }), { mode: 0o600 });

  const coordTokenFile = join(credsDir, 'coordinator.token');
  await writeFile(coordTokenFile, `${tokenOf(coordinator)}\n`, { mode: 0o600 });
  const workers = await Promise.all(Array.from({ length: 5 }, async (_, index) => {
    const tf = join(credsDir, `worker-${index + 1}.token`);
    await writeFile(tf, `${tokenOf(worker1)}\n`, { mode: 0o600 });
    return {
      name: `worker-${index + 1}`,
      mode: 'launch' as const,
      agentName: `worker-${index + 1}`,
      principal: `worker-${index + 1}`,
      credentialFile: tf,
      kind: 'claude' as const,
      agentArgs: [],
      approvals: 'auto' as const,
      args: ['claude', '-p', '{prompt}'],
      environment: { CLAUDE_CONFIG_DIR: claudeHome, PATH: `${bin}:${process.env.PATH}` },
    };
  }));

  const masterConfig = {
    version: 1 as const,
    url,
    hostId: 'build-host',
    masterAgentName: 'lead',
    repository,
    baseBranch: 'main',
    credentialFile: coordTokenFile,
    cliPath: cli,
    workers,
    reviewers: [],
    producers: [],
    run: { intervalSeconds: 20, producerTimeoutMinutes: 120, launchConcurrency: 5, leadSessions: 2 },
  };
  await mkdir(join(repo.root, '.mainworks'), { recursive: true });
  await writeFile(join(repo.root, '.mainworks', 'master.json'), JSON.stringify(masterConfig), { mode: 0o600 });

  const claudeModel = { name: 'claude-sonnet', id: 'claude-sonnet', tier: 'strong' as const };
  const claudeAccount = {
    name: 'claude-b',
    runtime: 'claude',
    model: 'claude-sonnet',
    enabled: true,
    credential: { host: 'build-host', home: claudeHome },
    quota: { loggedIn: true, state: 'available' as const, usage: [], resetsAt: null, reason: null, since: added },
    smoke: { result: 'pass' as const, reason: null },
  };
  const claudeRuntime = {
    name: 'claude',
    launch: { kind: 'claude', command: join(bin, 'claude'), args: ['-p', '{prompt}'], headlessArgs: ['-p', '{request}'], homeVariable: 'CLAUDE_CONFIG_DIR', environment: { PATH: `${bin}:${process.env.PATH}` } },
  };
  const probe = {
    cacheMs: 0,
    registry: {
      document: async () => ({
        version: 1,
        revision: 1,
        runtimes: [claudeRuntime],
        accounts: [claudeAccount],
        models: [claudeModel],
        sessions: [],
        roles: [{ name: 'worker', accounts: [claudeAccount.name], runtimes: [claudeRuntime.name], concurrency: 5 }],
      }),
      select: async (input: { exclude?: string[] }) => {
        if ((input.exclude ?? []).includes(claudeAccount.name)) return { selected: false, reason: 'no eligible accounts', skipped: [], revision: 1 };
        return {
          selected: true,
          account: claudeAccount,
          runtime: claudeRuntime,
          model: claudeModel,
          session: { id: `sess-${randomUUID()}`, role: 'worker', account: claudeAccount.name, host: 'build-host', startedAt: added },
          reason: `selected ${claudeAccount.name}`,
          skipped: [],
          revision: 1,
        };
      },
      end: async () => {},
    } as any,
  };

  // Stop any detached local fallback child processes on test teardown.
  const stopRuns = async (count = Infinity) => {
    const dirs = await readdir(workerRunsDirectory(repo.root)).catch(() => [] as string[]);
    let stopped = 0;
    for (const name of dirs) {
      if (stopped >= count) break;
      const runDir = join(workerRunsDirectory(repo.root), name);
      const meta = readRunMeta(runDir);
      if (!meta || meta.pid === null) continue;
      try { process.kill(meta.pid, 0); } catch { continue; }
      signalRun(meta, 'SIGKILL');
      await writeFile(runFiles(runDir).exit, '137').catch(() => {});
      stopped++;
    }
  };
  t.after(async () => { await stopRuns(); });

  // File five real ready work items in the control plane.
  const items: Work[] = [];
  for (let i = 1; i <= 5; i++) {
    items.push(await lifecycle(engine, admin, {
      type: 'bug',
      title: `Concurrent lead-cap launch ${i}`,
      criteria: [{ id: 'AC-1', text: 'Respects leadSessions cap', proofs: [proof] }],
    }));
  }

  const env = { MAINWORKS_CLUSTER_HOME: dirname(hostsFile), [slotsDirectoryVariable]: slotsDir, PATH: `${bin}:${process.env.PATH}` };
  const state = emptyDaemonState(masterConfig as any);
  const journal: string[] = [];

  // Strip the `watch KEY EPOCH --` prefix and run the real command (`mainworks-cli host session ...` or `claude ...`) through real spawnHeadless.
  const realLocalExec: typeof spawnHeadless = (command, args, opts) => {
    const sep = args.indexOf('--');
    const [actualCmd, ...actualArgs] = sep >= 0 && args.includes('watch') ? args.slice(sep + 1) : [command, ...args];
    return spawnHeadless(actualCmd!, actualArgs, { ...opts, env: { ...opts.env, ...env } });
  };

  let dispatchIndex = 0;
  const effects = loopEffects({
    credentials: async () => Object.fromEntries(workers.map(w => [w.name, { available: true, reason: null }])),
    snapshot: async () => {
      const snap = await apiOk(url, tokenOf(coordinator), 'work-snapshot', { headers: { [coordinationViewHeader]: 'coordination' } });
      return { work: snap.work as Work[], now: snap.now, workerVerifications: snap.workerVerifications };
    },
    dispatch: async (item, prof) => {
      // Stagger within one second so the first two start on hostA/hostB while the next three enter launchWorker before hostA/hostB fail preparation.
      const rank = ++dispatchIndex;
      if (rank === 2) await new Promise(resolve => setTimeout(resolve, 150));
      else if (rank >= 3 && rank <= 5) await new Promise(resolve => setTimeout(resolve, 350));
      return withEnv(env, () => dispatchWork(repo.root, item, prof as any, {
        probe,
        allWork: items,
        observedAt: new Date().toISOString(),
        verificationMaps: async () => [],
        // Each session starts the real CLI through tsx, which takes seconds on a loaded trial machine; a no-room exit seen after
        // the start watch is settled as launched, so the watch must outlast that start for the waiting states to be read.
        startupMs: 15_000,
        prepare: async () => {
          if (rank >= 3) await new Promise(resolve => setTimeout(resolve, 600));
          return { epoch: 1, path: repo.root, branch: `mainworks/${item.key.toLowerCase()}-1`, base };
        },
        release: async () => {},
        headless: realLocalExec,
      }));
    },
    persist: async next => writeDaemonState(masterConfig as any, next),
  });

  // Launch all 5 ready items concurrently in the same second via one real loop pass (launchConcurrency: 5).
  await withEnv(env, () => runDaemon(masterConfig as any, state, effects, {
    once: true,
    intervalMs: 20_000,
    identity: { pid: process.pid, host: 'build-host' },
    log: line => journal.push(line),
  }));

  const localStarted = await readdir(startedDir);
  assert.ok(localStarted.length <= 2, `at most 2 local sessions may ever start on the lead host, started ${localStarted.length}:\n${journal.join('\n')}`);
  assert.equal(localStarted.length, 2, `expected exactly 2 local sessions running on the lead host, got ${localStarted.length}:\n${journal.join('\n')}`);
  assert.equal(leadSessionsRunning(repo.root), 2, `leadSessionsRunning must be 2:\n${journal.join('\n')}`);

  const dispatchActions = items.map(item => state.actions[`dispatch:${item.id}:${item.epoch}`]);
  const doneActions = dispatchActions.filter(action => action?.state === 'done');
  const waitingActions = dispatchActions.filter(action => action?.state === 'waiting');
  assert.equal(doneActions.length, 2, `expected 2 launched and 3 waiting, got states=${JSON.stringify(dispatchActions.map(a => a && { work: a.work, state: a.state, detail: a.detail }))}`);
  assert.equal(waitingActions.length, 3, `expected 3 waiting with the lead-host reason, got states=${JSON.stringify(dispatchActions.map(a => a && { work: a.work, state: a.state, detail: a.detail }))}`);
  for (const action of waitingActions) {
    assert.ok(action!.detail.includes(loadWaitPhrase), `waiting action must be a load wait: ${action!.detail}`);
    assert.match(action!.detail, /lead host runs 2 of 2/, `waiting action must name the lead-host cap: ${action!.detail}`);
  }

  // Inverse: stop 1 running lead session -> slot is released -> next cycle starts 1 of the 3 waiting items on the lead host (still capped at 2).
  await stopRuns(1);
  await until(() => leadSessionsRunning(repo.root) === 1, 'leadSessionsRunning drops to 1 after one session ends', 3_000, 50);
  await withEnv(env, () => runDaemon(masterConfig as any, state, effects, {
    once: true,
    intervalMs: 20_000,
    identity: { pid: process.pid, host: 'build-host' },
    log: line => journal.push(line),
  }));
  assert.equal(leadSessionsRunning(repo.root), 2, 'lead host refills to 2 and never exceeds 2');
  const afterActions = items.map(item => state.actions[`dispatch:${item.id}:${item.epoch}`]);
  assert.equal(afterActions.filter(action => action?.state === 'done').length, 3, 'one waiting item launched once a place freed');
  assert.equal(afterActions.filter(action => action?.state === 'waiting').length, 2, 'the other two stay waiting at 2 of 2');
});

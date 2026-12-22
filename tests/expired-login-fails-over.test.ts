import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HomeStatus } from '../web/components/home.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { patchEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { herdrSubcommand } from '../src/master/herdr.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { type DaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { launchMasterSession, masterProfile } from '../src/master/master-session.js';
import { recordObservedExhaustion } from '../src/master/environments.js';
import { selectFleetSession, checkAccountLive } from '../src/fleet.js';
import { fleetView, proposedRuntimes } from '../src/model/registry.js';
import { loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';

import { incidentsFromStatus } from '../src/model/incidents.js';
import { loggedOutAttention } from '../src/cli/master-status.js';
const HOST = 'machine-a';
const clock = Date.parse('2026-10-24T07:00:00Z'); // 00:00 in America/Los_Angeles (PDT, UTC-7)
const iso = (at: number) => new Date(at).toISOString();
const MASTER = 'mainworks-master-project';
const config = async () => (await loopConfigWithToken('master-limit', { cliPath: '/bin/mainworks' })).config;
/** GY-5133: a home, and host account records, of the test's own. The fixture's accounts name no home, so each reads its runtime's default home under HOME, and the host records every check on it: under one shared home, the first test's renewed login reached the next test as a newer pass on its refused account. */
const ownHome = async (t: TestContext) => { const home = await temporaryDirectory('expired-login-home'); return patchEnv({ HOME: home, [hostAccountsVariable]: join(home, 'accounts') }, t); };

/** The control plane's registry, in memory: a master role on claude-c and codex, concurrency 1, with the live session the spent pane runs under. */
async function registryFixture(single = false) {
  const accounts = [{ name: 'claude-c', runtime: 'claude' }, ...single ? [] : [{ name: 'codex', runtime: 'codex' }]];
  const mem = memoryRegistry(undefined, { now: () => clock, sessionId: (account, seq) => `session-${account}${seq === 1 ? "" : `-${seq}`}` });
  mem.mutate('apply', {
    runtimes: proposedRuntimes.filter(runtime => accounts.some(account => account.runtime === runtime.name)),
    models: [{ name: 'opus', id: null }],
    accounts: accounts.map(account => ({ name: account.name, runtime: account.runtime, model: 'opus', credential: { host: HOST, home: null } })),
    roles: [{ name: 'master', accounts: accounts.map(account => account.name), concurrency: 1 }],
    reason: 'fixture',
  });
  await mem.client.select({ host: HOST, role: 'master', principal: MASTER, work: null, group: null, observations: [] });
  return { client: mem.client, live: () => mem.live().map(entry => entry.account) };
}

interface Fixture {
  closed: string[]; launched: { handover: string }[]; exhausted: { account: string; reason: string; resetsAt: string | null }[]; ended: { session: string; reason: string }[];
  passing?: boolean; screen: string | null; launchError: Error | null; persisted: DaemonState | null;
}
const fixture = (): Fixture => ({ closed: [], launched: [], exhausted: [], ended: [], screen: null, launchError: null, persisted: null });

/** The loop's effects with a fixture Herdr showing the master pane, and the launch driven by the real account selection against the fixture registry. */
async function effectsFor(config: MasterConfig, agents: { name?: string; pane_id?: string; agent_status?: string }[], observed: Fixture, registry: Awaited<ReturnType<typeof registryFixture>>) {
  return loopEffects({
    snapshot: async () => ({ work: [], now: iso(clock) }),
    agents: () => agents, herdr: () => ({ agents, available: true }),
    closeSession: pane => { observed.closed.push(pane); },
    dispatch: async () => { throw new Error('no worker dispatch in this test'); },
    sessionScreen: async ({ pane }) => observed.screen !== null && pane === agents[0]?.pane_id ? observed.screen : null,
    masterSession: {
      launch: async handover => {
        if (observed.launchError) throw observed.launchError;
        const selected = (await selectFleetSession(config, 'master', { name: masterProfile }, { registry: registry.client, now: () => clock, runtime: { agents: [], available: true } }))!;
        observed.launched.push({ handover });
        return { agentName: MASTER, pane: 'pN', runtime: selected.account.kind, account: selected.account.name, session: selected.account.fleet.session };
      },
      // The production hold, on the fixture's own environment log beside the fixture credential file.
      exhaust: async (account, notice) => {
        observed.exhausted.push({ account, reason: notice.reason, resetsAt: notice.resetsAt });
        return recordObservedExhaustion(config, account, { at: iso(clock), reason: notice.reason, resetsAt: notice.resetsAt, role: 'master', profile: masterProfile, work: null }, observed.passing ? clock + 10 : clock, { registry: registry.client, smoke: async () => ({ ok: !!observed.passing, error: `${notice.reason}; resets at ${notice.resetsAt}` }) });
      },
      end: async (session, reason) => { observed.ended.push({ session, reason }); await registry.client.end(session, reason); },
    },
    persist: async state => { observed.persisted = structuredClone(state); },
  });
}


test('integration:expired-login-fails-over — a Lead login prompt holds the account, moves in one cycle, and clears its Home notice only after a fresh login works', async t => {
  await ownHome(t);
  const master = await config(), registry = await registryFixture(), observed = fixture();
  observed.screen = 'Login expired · Please run /login';
  const agents = [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }];
  const state = loopState(master);
  state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'claude', account: 'claude-c', session: 'session-claude-c', startedAt: iso(clock - 1000) };
  const cached = { loggedIn: true, state: 'available' as const, usage: [], resetsAt: null, reason: null, since: iso(clock - 1000) };
  await registry.client.observe!({ host: HOST, observations: [{ account: 'claude-c', quota: cached }] });
  await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock);
  const doc = await registry.client.document();
  assert.equal(doc.accounts[0]!.quota.loggedIn, false, 'the expired account is signed out');
  assert.equal(state.master.account, 'codex', 'another runtime launches in the same cycle');
  assert.deepEqual(observed.closed, ['pM']);
  const view = fleetView(doc, clock);
  const line = 'Claude sign-in expired on machine-a (claude-c): run CLAUDE_CONFIG_DIR=~/.claude claude, then /login there';
  assert.equal(loggedOutAttention(view)[0]?.text, line);
  const renderHome = (fleet: typeof view) => renderToStaticMarkup(createElement(HomeStatus, { work: [], status: { fleet }, now: clock, setView: () => {}, setSelected: () => {} }));
  assert.equal(renderHome(view).split(line).length - 1, 1, 'Home renders the recovery line exactly once');
  await registry.client.observe!({ host: HOST, observations: [{ account: 'claude-c', quota: cached }] });
  assert.equal((await registry.client.document()).accounts[0]!.quota.loggedIn, false, 'a cached passing check cannot resurrect the expired login');
  assert.equal(incidentsFromStatus({ fleet: { accounts: view.accounts } }, [], clock).filter(entry => entry.broke === line).length, 1);
  await registry.client.observe!({ host: HOST, observations: [{ account: 'claude-c', quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null } }] });
  assert.equal((await registry.client.document()).accounts[0]!.quota.loggedIn, false, 'a stale login file cannot clear the hold');
  const renewed = await checkAccountLive(doc.accounts[0]!, doc.runtimes.find(runtime => runtime.name === 'claude')!, { now: () => clock + 1000, smoke: async () => ({ ok: true, error: null }) });
  await registry.client.observe!({ host: HOST, observations: [{ account: 'claude-c', quota: renewed }] });
  const restored = fleetView(await registry.client.document(), clock + 1000);
  assert.deepEqual(loggedOutAttention(restored), []);
  assert.ok(!renderHome(restored).includes('sign-in expired'));
  assert.ok(!incidentsFromStatus({ fleet: { accounts: restored.accounts } }, [], clock + 1000).some(entry => entry.broke.includes('sign-in expired')));
});

test('integration:expired-login-fails-over — no alternate account leaves the Lead absent without opening another pane, and a failed registry write leaves its session intact', async t => {
  await ownHome(t);
  const master = await config(), registry = await registryFixture(true), observed = fixture();
  observed.screen = '\x1b[31mLogin expired · Please run /login\x1b[0m' + '\n'.repeat(40);
  const agents = [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }];
  const state = loopState(master);
  state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'claude', account: 'claude-c', session: 'session-claude-c', startedAt: iso(clock - 1000) };
  const observe = registry.client.observe!;
  registry.client.observe = async () => { throw new Error('registry write unavailable'); };
  await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock);
  assert.deepEqual(observed.closed, []);
  assert.deepEqual(observed.launched, []);
  assert.match(state.actions['master:failover']!.detail, /registry write unavailable/);
  registry.client.observe = observe;
  await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock + 1000);
  assert.deepEqual(observed.closed, ['pM']);
  const view = fleetView(await registry.client.document(), clock + 1000);
  assert.match(loggedOutAttention(view)[0]!.text, /run CLAUDE_CONFIG_DIR=~\/\.claude claude, then \/login there; Lead has no eligible account$/);
  agents.length = 0;
  for (let n = 2; n <= 4; n++) await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock + n * 60_000);
  assert.deepEqual(observed.launched, [], 'selection refuses the signed-out account on subsequent cycles');
});

test('integration:expired-login-fails-over — the real Lead launcher records a login refusal before closing its failed startup and the cycle tries the successor immediately', async t => {
  await ownHome(t);
  const master = await config(), registry = await registryFixture(), observed = fixture();
  const root = await temporaryDirectory('expired-lead-launch');
  await gitRepo({ root });
  // Herdr is faked below, so no runtime is executed; answer only its host namespace probe.
  await writeFile(join(root, 'bwrap'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  patchEnv({ PATH: `${root}:${process.env.PATH}` }, t);
  await registry.client.end('session-claude-c', 'previous session ended');
  const calls: string[] = [];
  const run = async (_command: string, given: string[]) => {
    const args = herdrSubcommand(given);
    calls.push(args.slice(0, 2).join(' '));
    if (args[0] === 'tab' && args[1] === 'create') return JSON.stringify({ result: { pane_id: 'pNew', tab_id: 'tNew' } });
    if (args[0] === 'agent' && args[1] === 'get') return JSON.stringify({ result: { agent: { agent: 'claude', agent_status: 'starting' } } });
    if (args[0] === 'pane' && args[1] === 'list') return JSON.stringify({ result: { panes: [] } });
    if (args[0] === 'pane' && args[1] === 'read') return 'Login expired · Please run /login';
    return JSON.stringify({ result: {} });
  };
  const effects = await effectsFor(master, [], observed, registry);
  const successor = effects.masterSession!.launch;
  let attempts = 0;
  effects.masterSession!.launch = async handover => {
    if (++attempts === 1) return launchMasterSession(root, master, { agents: [], available: true }, handover, run, { registry: registry.client, quota: false, now: () => clock });
    return successor(handover);
  };
  const state = loopState(master);
  await runCycle(master, state, effects, () => clock);
  assert.equal(attempts, 2, JSON.stringify(state.actions));
  assert.equal(state.master.account, 'codex');
  assert.equal((await registry.client.document()).accounts[0]!.quota.loggedIn, false);
  assert.ok(calls.includes('pane close') || calls.includes('tab close'), 'the failed launch was cleaned up');
});

test('integration:expired-login-fails-over — pane login detection reads the current runtime refusal, not quoted work or scrollback', async t => {
  await ownHome(t);
  for (const screen of ['I will add a test for Login expired · Please run /login', 'Login expired · Please run /login\n' + 'working\n'.repeat(20)]) {
    const master = await config(), registry = await registryFixture(), observed = fixture();
    observed.screen = screen;
    const state = loopState(master);
    state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'claude', account: 'claude-c', session: 'session-claude-c', startedAt: iso(clock - 1000) };
    await runCycle(master, state, await effectsFor(master, [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }], observed, registry), () => clock);
    assert.deepEqual(observed.closed, []);
    assert.deepEqual(observed.exhausted, []);
  }
});

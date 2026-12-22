import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildRun } from '../src/child-runner.js';
import { proposedRuntimes, unobservedQuota, type AgentRegistry, type FleetRuntime, type FleetSession } from '../src/model/registry.js';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { registryCommand, type RegistryCommandApi } from '../src/cli/master-registry.js';
import { registryDocFixture, memoryRegistry } from './helpers/registry-fixture.js';
import type { FleetClient } from '../src/fleet.js';
import { selectFleetSession } from '../src/fleet.js';
import { launchMasterSession, masterProfile, masterSessionEffects } from '../src/master/master-session.js';
import { assertConversationRuntime } from '../src/master/conversation.js';
import { masterConfinementVariable } from '../src/master/confinement.js';
import { recordObservedExhaustion } from '../src/master/environments.js';
import { runCycle } from '../src/daemon/cycle.js';
import { loopConfig, loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';
import { typedRuntime } from './helpers/launch-shell.js';
import { until } from './helpers/until.js';

// GY-4966: the owner puts agy (Antigravity CLI) first in the master role. Role set used to refuse
// it ("the master role supports claude and codex"), and the loop's master launch asserted a native
// Claude or Codex conversation. agy now serves the master role: it launches on the account's home
// in AGY_CONFIG_DIR with the handover as its first request, and its limit notice fails over.

const HOST = 'machine-a';
const clock = Date.parse('2026-12-05T09:00:00Z');
const iso = (at: number) => new Date(at).toISOString();
const agyRuntime: FleetRuntime = { name: 'agy', description: 'Antigravity CLI', launch: { kind: 'agy', args: [], environment: {}, homeVariable: 'AGY_CONFIG_DIR', modelFlag: '--model', login: 'AGY_CONFIG_DIR={home} agy', loginFile: null } };

test('integration:master-role-runs-on-agy — role set puts agy first in the master role; an unknown runtime kind is still refused with the same message', async () => {
  let stored: AgentRegistry = registryDocFixture({ runtimes: ['claude', 'opencode', agyRuntime], models: [{ name: 'neon', id: 'gemini-4-neon-high' }],
    accounts: [{ name: 'agy', runtime: 'agy', model: 'neon', credential: { host: HOST, home: null } }, { name: 'claude-c', runtime: 'claude', model: 'neon', credential: { host: HOST, home: null } }, { name: 'opencode-a', runtime: 'opencode', model: 'neon', credential: { host: HOST, home: null } }],
    roles: [{ name: 'master', accounts: ['claude-c'], concurrency: 1 }], at: iso(clock - 60_000) });
  const api: RegistryCommandApi = {
    read: async () => structuredClone(stored),
    write: async (_path, data) => (stored = applyRegistryMutation(structuredClone(stored), 'role.set', data, { actor: 'operator', at: iso(clock) }).registry),
  };
  await registryCommand({ hostId: HOST }, ['role', 'set', 'master', 'agy,claude-c', '--concurrency', '1', '--reason', 'Run the Lead on Neon'], api);
  const shown: AgentRegistry = await registryCommand({ hostId: HOST }, [], api);
  assert.deepEqual(shown.roles.find(role => role.name === 'master')!.accounts, ['agy', 'claude-c'], 'agy is first in the master role');
  const before = structuredClone(stored);
  await assert.rejects(registryCommand({ hostId: HOST }, ['role', 'set', 'master', 'opencode-a', '--concurrency', '1', '--reason', 'R'], api),
    (error: Error) => { assert.equal(error.message.includes('opencode-a runs runtime opencode, which the master role cannot run; the master role supports'), true, error.message); assert.match(error.message, /claude and codex/); return true; });
  assert.deepEqual(stored, before, 'the refused set stores nothing');
});

test('integration:master-role-runs-on-agy — the loop\'s master launch runs agy on the account\'s home in AGY_CONFIG_DIR with the handover as its first request', { timeout: 120_000 }, async t => {
  if (process.platform !== 'linux') return;
  const scratch = await temporaryDirectory('master-agy');
  const root = await realpath(await temporaryDirectory('checkout', scratch));
  const credentials = await temporaryDirectory('coordinator', scratch), home = await temporaryDirectory('agy-home', scratch);
  await gitRepo({ root });
  const binary = join(root, 'bin');
  await mkdir(binary, { recursive: true });
  // The stand-in agy records its arguments and login home, then stays up like an interactive session.
  await writeFile(join(binary, 'agy'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.GY_RESULT, JSON.stringify({ args: process.argv.slice(2), home: process.env.AGY_CONFIG_DIR ?? null }));\nprocess.stdin.resume();\n`, { mode: 0o700 });
  await writeFile(join(binary, 'bwrap'), '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--" ]; then shift; exec "$@"; fi; shift; done\nexit 1\n', { mode: 0o700 });
  await writeFile(join(credentials, 'coordinator.token'), 't'.repeat(40), { mode: 0o600 });
  const config = loopConfig({ repository: 'owner/agy-lead', hostId: HOST, credentialFile: join(credentials, 'coordinator.token'), cliPath: fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url)), githubAppId: 1, masterAgentName: 'agy-lead', run: { launchStartSeconds: 10 } });
  patchEnv({ [masterConfinementVariable]: undefined, MAINWORKS_CONFIG_HOME: join(scratch, 'config'), MAINWORKS_DATA_HOME: join(scratch, 'data'), PATH: `${binary}:${process.env.PATH}` }, t);

  const account = { name: 'agy', runtime: 'agy', model: 'neon', credential: { host: HOST, home }, enabled: true, maxSessions: null, quota: { ...unobservedQuota } };
  const registry = registryDocFixture({ accounts: [account], runtimes: [{ ...agyRuntime, launch: { ...agyRuntime.launch, environment: { PATH: `${binary}:${process.env.PATH}` } } }],
    models: [{ name: 'neon', id: 'gemini-4-neon-high', cost: { inputPerMTok: null, outputPerMTok: null }, capability: { tier: 'strong', contextTokens: null } }], roles: [{ name: 'master', accounts: ['agy'], concurrency: 1 }] });
  const client: FleetClient = { document: async () => registry, end: async () => {}, select: async () => {
    const runtime = registry.runtimes[0]!;
    const session: FleetSession = { id: 'allocation-agy', role: 'master', account: 'agy', runtime: 'agy', model: 'neon', host: HOST, work: null, principal: 'master', selectedAt: iso(Date.now()), selectedBy: 'master', reason: 'fixture', skipped: [], endedAt: null, endReason: null };
    return { selected: true, reason: 'fixture', skipped: [], session, account, runtime, model: registry.models[0], revision: 1 };
  } };
  const panes = new Map<string, { env: NodeJS.ProcessEnv; command?: string; child?: ChildProcess }>();
  const result = join(scratch, 'agy.result.json');
  const run: ChildRun = async (_command, args) => {
    const json = (value: unknown) => JSON.stringify({ result: value });
    if (args[0] === 'tab' && args[1] === 'create') {
      const env: NodeJS.ProcessEnv = { ...process.env, GY_RESULT: result };
      for (let index = 0; index < args.length; index++) if (args[index] === '--env') { const value = args[++index]!, at = value.indexOf('='); env[value.slice(0, at)] = value.slice(at + 1); }
      panes.set('pane-1', { env });
      return json({ pane_id: 'pane-1', tab_id: 'tab-1' });
    }
    if (args[0] === 'pane' && args[1] === 'run') {
      const pane = panes.get(args[2]!)!;
      pane.command = typedRuntime(args[3]!);
      pane.child = spawn('/bin/sh', ['-c', args[3]!], { cwd: root, env: pane.env });
      pane.child.stderr!.on('data', () => {});
      return json({});
    }
    if (args[0] === 'agent' && args[1] === 'get') return json({ agent: { agent: 'agy', agent_status: panes.get(args[2]!)!.child?.exitCode === null ? 'working' : 'exited' } });
    if (args[0] === 'agent' && args[1] === 'rename') return json({});
    if (args[0] === 'pane' && args[1] === 'read') return json({ text: 'Antigravity ready' });
    // agy names no banner, so its start is read from the pane's foreground process.
    if (args[0] === 'pane' && args[1] === 'process-info') return json({ shell_pid: 1, foreground_process_group_id: 2, foreground_processes: [{ argv: [join(binary, 'agy')] }] });
    if (args[0] === 'pane' && args[1] === 'list') return json({ panes: [] });
    if (args[0] === 'pane' && args[1] === 'close') { const child = panes.get(args[2]!)?.child; if (child?.exitCode === null) { child.kill(); await once(child, 'exit').catch(() => {}); } return json({}); }
    throw new Error(`Unexpected fixture Herdr command ${args.join(' ')}`);
  };
  try {
    const launched = await launchMasterSession(root, config, { agents: [], available: true }, 'Handover: continue from master status.', run, { registry: client, quota: false, smoke: async () => ({ ok: true, error: null }) });
    assert.equal(launched.runtime, 'agy');
    assert.equal(launched.account, 'agy');
    assert.match(panes.get('pane-1')!.command!, /(^|[ /'])agy'? /, `the pane runs agy: ${panes.get('pane-1')!.command}`);
    assert.equal(panes.get('pane-1')!.env.AGY_CONFIG_DIR, home, 'the tab carries the account home in AGY_CONFIG_DIR');
    const seen = JSON.parse(await until(() => readFile(result, 'utf8').catch(() => null), 'the stand-in agy records its launch')) as { args: string[]; home: string | null };
    assert.equal(seen.home, home, 'the agy process runs on the account home');
    const at = seen.args.indexOf('--prompt-interactive');
    assert.ok(at >= 0, `agy starts on its request: ${seen.args.join(' ')}`);
    assert.ok(seen.args[at + 1]!.includes('Handover: continue from master status.'), 'the first request carries the handover');
    assert.ok(seen.args.includes('--dangerously-skip-permissions'), 'agy runs with its broadest approval mode');
  } finally {
    for (const pane of panes.values()) if (pane.child && pane.child.exitCode === null) { pane.child.kill(); await once(pane.child, 'exit').catch(() => {}); }
  }
});

test('integration:master-role-runs-on-agy — an agy master pane showing its provider\'s limit notice holds the account and launches the next master account in the same cycle', async () => {
  const MASTER = 'mainworks-master-project';
  const master = (await loopConfigWithToken('master-agy-limit', { cliPath: '/bin/mainworks' })).config;
  const mem = memoryRegistry(undefined, { now: () => clock, sessionId: account => `session-${account}` });
  mem.mutate('apply', {
    runtimes: [agyRuntime, ...proposedRuntimes.filter(runtime => runtime.name === 'claude')], models: [{ name: 'neon', id: null }],
    accounts: ['agy', 'claude-c'].map(name => ({ name, runtime: name === 'agy' ? 'agy' : 'claude', model: 'neon', credential: { host: HOST, home: null } })),
    roles: [{ name: 'master', accounts: ['agy', 'claude-c'], concurrency: 1 }], reason: 'fixture',
  });
  mem.current().sessions.push({ id: 'session-agy', role: 'master', account: 'agy', runtime: 'agy', model: 'neon', host: HOST, work: null, principal: MASTER,
    selectedAt: iso(clock - 3_600_000), selectedBy: 'coordinator', reason: 'recorded', skipped: [], endedAt: null, endReason: null });
  const observed = { closed: [] as string[], launched: 0, exhausted: [] as string[], initialized: 0 };
  const agents = [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }];
  const effects = loopEffects({
    snapshot: async () => ({ work: [], now: iso(clock) }),
    agents: () => agents, herdr: () => ({ agents, available: true }),
    closeSession: pane => { observed.closed.push(pane); },
    dispatch: async () => { throw new Error('no worker dispatch in this test'); },
    sessionScreen: async () => 'Individual quota reached. Please upgrade your subscription or wait; resets in 3h.',
    masterSession: {
      // The production recovery reads a native Claude or Codex conversation, which agy does not record.
      initialize: async () => { observed.initialized++; assertConversationRuntime('agy'); throw new Error('unreachable'); },
      launch: async () => {
        observed.launched++;
        const selected = (await selectFleetSession(master, 'master', { name: masterProfile }, { registry: mem.client, now: () => clock, runtime: { agents: [], available: true } }))!;
        return { agentName: MASTER, pane: 'pN', runtime: selected.account.kind, account: selected.account.name, session: selected.account.fleet.session };
      },
      exhaust: async (account, notice) => {
        observed.exhausted.push(account);
        return recordObservedExhaustion(master, account, { at: iso(clock), reason: notice.reason, resetsAt: notice.resetsAt, role: 'master', profile: masterProfile, work: null }, clock, { registry: mem.client, smoke: async () => ({ ok: false, error: notice.reason }) });
      },
      end: async (session, reason) => { await mem.client.end(session, reason); },
    },
    persist: async () => {},
  });
  const state = loopState(master);
  state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'agy', account: 'agy', session: 'session-agy', startedAt: iso(clock - 3_600_000) };
  await runCycle(master, state, effects, () => clock);
  assert.equal(observed.initialized, 0, 'no native conversation recovery is attempted for an agy master');
  assert.deepEqual(observed.exhausted, ['agy'], 'the agy account is held on its limit notice');
  assert.deepEqual(observed.closed, ['pM'], 'the spent pane is closed');
  assert.equal(observed.launched, 1, 'the next master launches in the same cycle');
  assert.equal(state.master.account, 'claude-c', 'the role\'s next account runs the master');
  assert.deepEqual(mem.live().map(session => session.account), ['claude-c']);
});

test('integration:master-role-runs-on-agy — after an agy master fails over, a cycle with no master pane and a failing relaunch records no conversation recovery failure', async () => {
  const master = (await loopConfigWithToken('master-agy-after-failover', { cliPath: '/bin/mainworks' })).config;
  const mem = memoryRegistry(undefined, { now: () => clock });
  mem.mutate('apply', {
    runtimes: [agyRuntime, ...proposedRuntimes.filter(runtime => runtime.name === 'claude')], models: [{ name: 'neon', id: null }],
    accounts: ['agy', 'claude-c'].map(name => ({ name, runtime: name === 'agy' ? 'agy' : 'claude', model: 'neon', credential: { host: HOST, home: null } })),
    roles: [{ name: 'master', accounts: ['agy', 'claude-c'], concurrency: 1 }], reason: 'fixture',
  });
  const handovers: string[] = [];
  // The production recovery, reading the registry from a control plane that serves the fixture's document.
  const { initialize } = masterSessionEffects(await temporaryDirectory('master-agy-root'), () => master);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => String(url).endsWith('/api/agent-registry/document') ? new Response(JSON.stringify(mem.current())) : realFetch(url)) as typeof fetch;
  try {
    const effects = loopEffects({
      snapshot: async () => ({ work: [], now: iso(clock) }),
      agents: () => [], herdr: () => ({ agents: [], available: true }),
      dispatch: async () => { throw new Error('no worker dispatch in this test'); },
      masterSession: {
        initialize,
        launch: async handover => { handovers.push(handover); throw new Error('No healthy agent account for master profile master: agy quota is exhausted; claude-c quota is exhausted'); },
      },
      persist: async () => {},
    });
    const state = loopState(master);
    // What the failover leaves: runtime cleared, the spent agy account and its start kept, no continuity.
    state.master = { ...state.master, agentName: null, pane: null, runtime: null, account: 'agy', startedAt: iso(clock - 3_600_000), continuity: null };
    for (let cycle = 0; cycle < 2; cycle++) await runCycle(master, state, effects, () => clock + cycle * 60_000);
    assert.deepEqual(Object.values(state.actions).filter(action => /continuity recovery failed/.test(action.detail)).map(action => action.detail), [], 'no recovery failure is recorded');
    assert.deepEqual(state.master.recoveryFailures, []);
    assert.ok(handovers.length >= 1, 'the relaunch is attempted');
    assert.ok(handovers.every(handover => !/NOT been recovered/.test(handover)), 'the relaunch carries no recovery-failure handoff');
  } finally { globalThis.fetch = realFetch; }
});

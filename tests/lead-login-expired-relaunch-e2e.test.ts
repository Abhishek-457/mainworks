import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listen } from './helpers/http-server.js';
import { withDatabase } from './helpers/postgres.js';
import { apiOk } from './helpers/api.js';
import { installedMaster } from './helpers/installed-master.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { registryApplyFixture } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server/index.js';
import { emptyRegistry, type AgentRegistry } from '../src/model/registry.js';
import { fleetRequest, type FleetProbe } from '../src/fleet.js';
import { loadMasterConfig } from '../src/master/config.js';
import { recordLoggedOut, recordObservedExhaustion, registrySessionOf, selectAccount } from '../src/master/environments.js';
import { masterProfile, type MasterSessionEffects } from '../src/master/master-session.js';
import type { Continuity } from '../src/master/conversation.js';
import { endRegistrySessionById, liveMasterSessions } from '../src/master/registry-slot.js';
import { daemonStatePath, emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import type { Work } from '../src/model.js';

// GY-5304: a Lead whose pane shows Claude Code's expired-login screen after a wake is ended and launched on
// the Lead role's next eligible account in the same cycle, not woken again for hours; lead status names the
// screen as 'login expired' until then and the account as not logged in afterwards. The registry already holding
// the Lead's account as not logged in ends the Lead the same way, whatever its pane shows. A Lead older than its
// rotation interval (run.masterSessionMinutes, default 240) is rotated onto a fresh session.

const HOST = 'lead-host-1';
const operator = { id: 'operator', role: 'admin' as const }, coordinator = { id: 'master', role: 'coordinator' as const };
const tokens = new Map([operator, coordinator].map(principal => [principal.id, `${principal.id}-${'t'.repeat(40)}`]));
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const hour = 3_600_000, minute = 60_000;
// Claude Code's pane as the wake left it: the prompt, the refusal, the input box and the footer.
const loginScreen = (prompt: string) => [`> ${prompt}`, '  ⎿  Login expired · Please run /login', '', '╭────────────────────────────╮', '│ >                          │', '╰────────────────────────────╯', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n');
const idleScreen = ['╭────────────────────────────╮', '│ >                          │', '╰────────────────────────────╯', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n');

let harness: { url: string; close: () => Promise<void> };
before(async () => {
  const db = await withDatabase('lead-login-expired-relaunch', { migrated: true });
  await db.init();
  await db.pool.query('INSERT INTO agent_registry(id,document) VALUES(true,$1) ON CONFLICT (id) DO UPDATE SET document = EXCLUDED.document', [JSON.stringify(emptyRegistry())]);
  const bound = await listen(server(new Engine(db, 120, 'owner/project'), [operator, coordinator].map(principal => ({ ...principal, token: tokens.get(principal.id)! }))));
  harness = { url: bound.url, close: async () => { await bound.close(); await db.close(); } };
});
after(async () => { await harness?.close(); });
const ok = (path: string, actor: { id: string } = operator, body?: unknown) => apiOk(harness.url, tokens.get(actor.id)!, path, { body });

test('e2e:lead-login-expired-relaunch — a Lead whose pane shows Login expired after a wake is ended and relaunched on the next Lead account in the same cycle; an old Lead is rotated', { timeout: 120_000 }, async () => {
  const scratch = await temporaryDirectory('lead-login-expired');
  // Two Claude logins of the Lead role, each with a stored login the probe reads as signed in.
  const homes: Record<string, string> = {};
  for (const name of ['claude-lead-a', 'claude-lead-b']) {
    homes[name] = join(scratch, 'homes', name); await mkdir(homes[name], { recursive: true });
    await writeFile(join(homes[name], '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `${name}-token`, refreshToken: `${name}-refresh`, expiresAt: Date.now() + 5 * hour } }), { mode: 0o600 });
  }
  await ok('agent-registry/apply', operator, registryApplyFixture({ models: [{ name: 'opus', id: 'claude-opus-5' }], host: HOST,
    accounts: Object.entries(homes).map(([name, home]) => ({ name, runtime: 'claude', home })), roles: { master: { accounts: Object.keys(homes), concurrency: 1 } } }));
  // The provider answers every stored token with low usage; once claude-lead-a's login lapses its live request gets the same refusal.
  const expired = new Set<string>();
  const probe: FleetProbe = { cacheMs: 0, logins: async () => [], smoke: async account => expired.has(account.name) ? { ok: false, error: 'Login expired · Please run /login' } : { ok: true, error: null },
    fetch: (async (target: string, init: RequestInit) => String(target).includes('api.anthropic.com')
      ? new Response(JSON.stringify({ five_hour: { utilization: 5, resets_at: new Date(Date.now() + 2 * hour).toISOString() }, seven_day: { utilization: 5, resets_at: new Date(Date.now() + 48 * hour).toISOString() } }))
      : fetch(target, init)) as typeof fetch };

  const root = await temporaryDirectory('repo', scratch);
  (await gitRepo({ root })).git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const credentialDirectory = await temporaryDirectory('credentials', scratch);
  await installedMaster('lead-login-expired', { root, input: { url: harness.url, token: tokens.get('master')!, cliPath: launcher, credentialDirectory, hostId: HOST, herdrWorkspace: 'workspace-mainworks' } });
  const config = await loadMasterConfig(root);

  // The fake Herdr: one pane per launched Lead, each with the screen its runtime shows. Each launch records whether the
  // loop handed it the previous Lead's conversation.
  const panes = new Map<string, string>(), closed: string[] = [], wakes: { target: string; text: string }[] = [], launches: { account: string; handedOver: boolean }[] = [];
  let live: { name: string; pane_id: string; agent_status: string }[] = [];
  const launch: MasterSessionEffects['launch'] = async (_handover, previous) => {
    const selected = await selectAccount(config, 'master', { name: masterProfile }, probe);
    const pane = `pLead-${launches.length + 1}`, account = selected.account!.name;
    launches.push({ account, handedOver: previous != null }); panes.set(pane, idleScreen); live = [{ name: config.masterAgentName, pane_id: pane, agent_status: 'idle' }];
    const current: Continuity['current'] = { launch: pane, runtime: 'claude', account, nativeId: pane, transcript: '', record: '', origins: '', predecessor: null, supersededBy: null };
    return { agentName: config.masterAgentName, pane, runtime: 'claude', account, session: registrySessionOf(selected)!, continuity: { current, predecessor: null } };
  };

  const item: Work = workFixture({ id: 'work-GY-9301', key: 'GY-9301', title: 'Open work the Lead coordinates', priority: 1, gates: [], systemDriven: undefined });
  let now = Date.now();
  const state = emptyDaemonState(config);
  // The Lead the loop launched an hour ago on claude-lead-a, last woken an hour ago, so its heartbeat is due.
  const first = await launch('Handover from the loop');
  state.master = { ...state.master, ...first, startedAt: new Date(now - hour).toISOString(), lastWake: { at: new Date(now - hour).toISOString(), causes: [], heartbeat: true } };
  assert.equal(first.account, 'claude-lead-a');

  const effects = loopEffects({
    snapshot: async () => ({ work: [item], now: new Date(now).toISOString() }),
    agents: () => live, herdr: () => ({ agents: live, available: true }),
    // The production read: the dispatch step's registry document, over the real control plane.
    registry: () => fleetRequest(config, 'agent-registry/document'),
    closeSession: pane => { closed.push(pane); panes.delete(pane); live = live.filter(agent => agent.pane_id !== pane); },
    sessionScreen: async ({ pane }) => (pane && panes.get(pane)) ?? null,
    masterSession: {
      launch,
          // claude-lead-a's login lapses at the first wake; later Leads answer their wakes.
      wake: async (target, text) => { wakes.push({ target, text }); if (state.master.account === 'claude-lead-a') { expired.add('claude-lead-a'); panes.set(target, loginScreen(text.split('\n')[0]!)); } },
      // The production effects: the refusal holds the account in the real registry, the replaced session ends there.
      exhaust: (account, notice) => recordObservedExhaustion(config, account, { at: new Date().toISOString(), reason: notice.reason, resetsAt: notice.resetsAt, role: 'master', profile: masterProfile, work: null }),
      end: (session, reason) => endRegistrySessionById(config, session, reason),
      live: () => liveMasterSessions(config),
    },
    persist: async () => {},
  });
  const cycle = async () => { await runCycle(config, state, effects, () => now); now += 5 * minute; };
  const status = async () => {
    await writeFile(daemonStatePath(config), JSON.stringify(state));
    return masterStatusReport(root, config, async (path: string) => path.startsWith('work-snapshot') ? { work: [item], now: new Date(now).toISOString() } : ok(path, coordinator),
      async (command, args) => {
        if (!isHerdrCommand(command)) return `${'b'.repeat(40)}\n`;
        const [, verb] = herdrSubcommand(args);
        if (verb === 'list') return JSON.stringify({ agents: live });
        const target = args.find(arg => panes.has(arg));
        if (!target) throw new Error('no such pane');
        return panes.get(target)!;
      });
  };
  const account = async (name: string) => (await ok('agent-registry/document', coordinator) as AgentRegistry).accounts.find(entry => entry.name === name)!;

  // The heartbeat wakes the Lead; its pane answers with the expired login.
  await cycle();
  assert.deepEqual(wakes.map(wake => wake.target), ['pLead-1'], 'the heartbeat woke the Lead once');
  assert.match(panes.get('pLead-1')!, /Login expired · Please run \/login/);

  // Until the loop acts, lead status names the screen as an expired login.
  const before = await status();
  assert.equal(before.masterSession.screenError, 'login expired', 'lead status says the Lead\'s login expired');
  assert.equal(before.masterSession.account, 'claude-lead-a');

  // The next cycle ends that Lead and launches the Lead on the role's next account, without waking the dead pane.
  await cycle();
  assert.deepEqual(closed, ['pLead-1'], 'the expired Lead\'s pane is closed');
  assert.deepEqual(launches, [{ account: 'claude-lead-a', handedOver: false }, { account: 'claude-lead-b', handedOver: true }], 'the Lead relaunched with the usual handover on the next account in the same cycle');
  assert.equal(state.master.account, 'claude-lead-b');
  assert.equal(state.master.pane, 'pLead-2');
  assert.equal(wakes.length, 1, 'the expired Lead is not woken again');
  assert.match(state.actions['master:failover']?.detail ?? '', /its sign-in expired: Login expired · Please run \/login\); the account is signed out until its login works/);
  const held = await account('claude-lead-a');
  assert.equal(held.quota.loggedIn, false, 'the registry holds the expired account as not logged in');
  const registry = await ok('agent-registry/document', coordinator) as AgentRegistry;
  assert.deepEqual(registry.sessions.filter(session => session.role === 'master' && !session.endedAt).map(session => session.account), ['claude-lead-b'], 'only the new Lead holds the role');

  // Lead status now shows the new Lead's readable screen and the old account as not logged in.
  const afterRelaunch = await status();
  assert.equal(afterRelaunch.masterSession.screenError, null, 'the new Lead\'s screen is fine');
  assert.equal(afterRelaunch.masterSession.account, 'claude-lead-b');
  assert.ok(afterRelaunch.attention.some(entry => entry.subject === 'account claude-lead-a' && /sign-in expired/.test(entry.text)), afterRelaunch.attention.map(entry => `${entry.subject}: ${entry.text}`).join('\n'));

  // A Lead older than its rotation interval (run.masterSessionMinutes, default 240) is rotated: ended and launched fresh on an eligible account.
  const interval = 240;
  const aged = (minutes: number) => { const at = new Date(now - minutes * minute).toISOString(); state.master.startedAt = at; state.master.lastWake = { at, causes: [], heartbeat: true }; };
  aged(interval - 1);
  await cycle();
  assert.equal(state.master.pane, 'pLead-2', 'a Lead younger than its rotation interval keeps running');
  assert.equal(closed.length, 1, 'its pane stays open');
  const wokenBeforeRotation = wakes.length;
  aged(interval + 1);
  await cycle();
  assert.deepEqual(closed, ['pLead-1', 'pLead-2'], 'the old Lead\'s pane is closed');
  assert.deepEqual(launches[2], { account: 'claude-lead-b', handedOver: false }, 'the Lead launched again on an eligible account, starting a fresh session; the expired account stays passed by');
  assert.equal(state.master.pane, 'pLead-3');
  assert.equal(wakes.length, wokenBeforeRotation, 'the old Lead is rotated before its due heartbeat wakes it');
  assert.match(state.actions['master:failover']?.detail ?? '', new RegExp(`it ran past its rotation interval of ${interval} minutes\\); the master launches on the role's next account$`));

  // The registry already holding the Lead's account as not logged in — as a Builder's refused launch records it — is the same
  // refusal, whatever the pane shows: claude-lead-a was signed in again, so it is the role's next eligible account.
  await recordLoggedOut(config, 'claude-lead-b', 'Failed to authenticate: OAuth session expired and could not be refreshed');
  expired.delete('claude-lead-a'); expired.add('claude-lead-b');
  await ok('agent-registry/accounts/claude-lead-a/quota', operator, { quota: { loggedIn: true, state: 'available' }, reason: 'Signed in again' });
  assert.doesNotMatch(panes.get('pLead-3')!, /login/i, 'the Lead\'s pane shows no refusal');
  const signedOut = await status();
  assert.equal(signedOut.masterSession.screenError, 'login expired', 'lead status says the Lead\'s login expired, from the registry');
  const wokenBeforeRelaunch = wakes.length;
  await cycle();
  assert.deepEqual(closed, ['pLead-1', 'pLead-2', 'pLead-3'], 'the Lead on the signed-out account is closed');
  assert.deepEqual(launches[3], { account: 'claude-lead-a', handedOver: true }, 'the Lead relaunched with the usual handover on the next eligible account in the same cycle');
  assert.equal(state.master.pane, 'pLead-4');
  assert.equal(wakes.length, wokenBeforeRelaunch, 'the Lead on the signed-out account is not woken');
  assert.match(state.actions['master:failover']?.detail ?? '', /its sign-in expired: Failed to authenticate: OAuth session expired and could not be refreshed\); the account is signed out until its login works/);
  const after = await status();
  assert.equal(after.masterSession.screenError, null);
  assert.equal(after.masterSession.account, 'claude-lead-a');
  assert.ok(after.attention.some(entry => entry.subject === 'account claude-lead-b' && /sign-in expired/.test(entry.text)), after.attention.map(entry => `${entry.subject}: ${entry.text}`).join('\n'));
});

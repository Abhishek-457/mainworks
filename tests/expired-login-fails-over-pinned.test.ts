// GY-5133 pin (tests/expired-login-fails-over.test.ts). The registry holds a session's login refusal
// until a live check newer than it passes: "a cached pass from before a session's login refusal is
// not a fresh login". The selection that followed the refusal in the same cycle lifted it anyway: it
// reported the host's cached pass for that login home with a passing smoke test fabricated from that
// same pass, and any passing smoke lifts a login hold. So while any live check had passed on the home
// in the last 30 minutes (the caretaker's, another install's), the Lead relaunched on the account that
// had just refused its login instead of failing over, and did so again every cycle.
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loggedOutAttention } from '../src/cli/master-status.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { checkAccountLive, selectFleetSession, type FleetProbe } from '../src/fleet.js';
import { hostAccountCheck, hostAccountsVariable } from '../src/host-accounts.js';
import { recordObservedExhaustion } from '../src/master/environments.js';
import { masterProfile } from '../src/master/master-session.js';
import type { SmokeResult } from '../src/runner/pi.js';
import { localLoginHome } from '../src/model/login-homes.js';
import { fleetView, proposedRuntimes } from '../src/model/registry.js';
import { patchEnv } from './helpers/env.js';
import { loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const HOST = 'machine-a', MASTER = 'mainworks-master-project';
const clock = Date.parse('2026-10-24T07:00:00Z'), minute = 60_000; // clock: the moment the Lead session refuses its login
const refusal = 'Login expired · Please run /login';
const iso = (at: number) => new Date(at).toISOString();

/**
 * The Lead's account and the role's next one on their runtimes' default homes, under a home and host
 * account records of this test's own. A live check on the Lead account's home passed a minute before
 * the refusal, as the caretaker's or another install's does; the host records it for every install.
 */
async function world(t: TestContext) {
  const home = await temporaryDirectory('expired-login-pinned-home');
  patchEnv({ HOME: home, [hostAccountsVariable]: join(home, 'accounts') }, t);
  const { config } = await loopConfigWithToken('master-limit', { cliPath: '/bin/mainworks' });
  const accounts = [{ name: 'claude-c', runtime: 'claude' }, { name: 'codex', runtime: 'codex' }];
  let now = clock - 2 * minute;
  const mem = memoryRegistry(undefined, { now: () => now, sessionId: (account, seq) => `session-${account}${seq === 1 ? '' : `-${seq}`}` });
  mem.mutate('apply', {
    runtimes: proposedRuntimes.filter(runtime => accounts.some(account => account.runtime === runtime.name)),
    models: [{ name: 'opus', id: null }],
    accounts: accounts.map(account => ({ name: account.name, runtime: account.runtime, model: 'opus', credential: { host: HOST, home: null } })),
    roles: [{ name: 'master', accounts: accounts.map(account => account.name), concurrency: 1 }], reason: 'fixture',
  });
  await mem.client.select({ host: HOST, role: 'master', principal: MASTER, work: null, group: null, observations: [] });
  const document = () => mem.client.document(), initial = await document();
  const lead = initial.accounts.find(account => account.name === 'claude-c')!, runtime = initial.runtimes.find(entry => entry.name === 'claude')!;
  const live = { requests: 0, answer: async (): Promise<SmokeResult> => ({ ok: true, error: null }) };
  /** A live check of the Lead account's login home at `at`, as the caretaker or `master registry check` runs one: the host records it. */
  const check = (at: number) => { now = at; return checkAccountLive(lead, runtime, { now: () => at, smoke: async () => { live.requests++; return live.answer(); } }); };
  /** What a launch asks the registry at `at`, with the same live check answering. */
  const probe = (at: number): FleetProbe => { now = at; return { registry: mem.client, now: () => at, runtime: { agents: [], available: true }, smoke: async () => { live.requests++; return live.answer(); } }; };
  await mem.client.observe!({ host: HOST, observations: [{ account: 'claude-c', quota: await check(clock - minute) }] });
  assert.equal(hostAccountCheck(localLoginHome('claude', lead.credential.home, homedir())!)?.quota.state, 'available', 'the host holds the earlier pass on this login home');

  /** The loop's own failover (GY-2949): the session's refusal holds its account in the registry (`masterSessionEffects.exhaust`), and the refused session ends. */
  const hold = async (at: number) => {
    now = at;
    await recordObservedExhaustion(config, 'claude-c', { at: iso(at), reason: refusal, resetsAt: null, role: 'master', profile: masterProfile, work: null }, at, { registry: mem.client });
    await mem.client.end('session-claude-c', `its sign-in expired: ${refusal}`);
  };
  /** One loop cycle's effects: the pane shows the refusal; the launch is the real account selection. */
  const effects = (at: number, observed: { closed: string[]; launched: string[] }): DaemonEffects => loopEffects({
    snapshot: async () => ({ work: [], now: iso(at) }),
    agents: () => [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }], herdr: () => ({ agents: [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }], available: true }),
    closeSession: pane => { observed.closed.push(pane); },
    dispatch: async () => { throw new Error('no worker dispatch in this test'); },
    sessionScreen: async () => refusal,
    masterSession: {
      launch: async () => {
        const selected = (await selectFleetSession(config, 'master', { name: masterProfile }, probe(at)))!;
        observed.launched.push(selected.account.name);
        return { agentName: MASTER, pane: 'pN', runtime: selected.account.kind, account: selected.account.name, session: selected.account.fleet.session };
      },
      exhaust: (account, notice) => recordObservedExhaustion(config, account, { at: iso(at), reason: notice.reason, resetsAt: notice.resetsAt, role: 'master', profile: masterProfile, work: null }, at, { registry: mem.client }),
      end: (session, reason) => mem.client.end(session, reason),
    },
  });
  const select = (at: number) => selectFleetSession(config, 'master', { name: masterProfile }, probe(at));
  return { config, document, live, hold, check, effects, select };
}

test('unit:expired-login-fails-over-pinned — a live check that passed on the login home before the Lead session refused its login does not lift the hold: the Lead fails over in the same cycle and the account stays signed out', async t => {
  const w = await world(t), observed = { closed: [] as string[], launched: [] as string[] };
  const state = loopState(w.config);
  state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'claude', account: 'claude-c', session: 'session-claude-c', startedAt: iso(clock - 60 * minute) };
  await runCycle(w.config, state, w.effects(clock, observed), () => clock);
  assert.deepEqual(observed.closed, ['pM'], 'the refused pane is closed');
  assert.deepEqual(observed.launched, ['codex'], 'one launch, on the role\'s next account');
  assert.equal(state.master.account, 'codex', 'the Lead launches on the role\'s next account, not the one that just refused its login');
  const lead = (await w.document()).accounts[0]!;
  assert.equal(lead.quota.loggedIn, false, 'the refused account stays signed out');
  assert.notEqual(lead.smoke?.result, 'pass', 'no smoke test is recorded as passed on it');
  assert.equal(w.live.requests, 1, 'only the earlier check ran: the refusal alone held the account, with no live request');
  assert.equal(loggedOutAttention(fleetView(await w.document(), clock))[0]?.text, 'Claude sign-in expired on machine-a (claude-c): run CLAUDE_CONFIG_DIR=~/.claude claude, then /login there');
});

test('unit:expired-login-fails-over-pinned — a live check on the login home newer than the refusal still returns the account to the Lead', async t => {
  const w = await world(t);
  await w.hold(clock);
  // The owner signs in again, and a live check passes on the home a minute after the refusal. Another install ran it: only the host records it.
  await w.check(clock + minute);
  assert.equal((await w.document()).accounts[0]!.quota.loggedIn, false, 'this registry still holds the refusal');
  const at = clock + 2 * minute;
  assert.equal((await w.select(at)).account.name, 'claude-c', 'the selection takes the newer pass as the fresh login it is');
  assert.deepEqual(loggedOutAttention(fleetView(await w.document(), at)), []);
});

test('unit:expired-login-fails-over-pinned — once nothing on the host has passed for 30 minutes, the selection asks the refused account live again', async t => {
  const w = await world(t);
  await w.hold(clock);
  // Nothing newer on the host half an hour later: the selection asks the account itself, and its refusal stands.
  w.live.answer = async () => ({ ok: false, error: refusal });
  const asked = clock + 31 * minute;
  const next = await w.select(asked);
  assert.equal(next.account.name, 'codex', 'still refused, so the Lead moves on');
  await next.release('the next check is due');
  assert.equal(w.live.requests, 2, 'one live request since the earlier pass');
  assert.equal((await w.document()).accounts[0]!.quota.loggedIn, false);
  // Signed in again by its next due check: that request returns the account.
  w.live.answer = async () => ({ ok: true, error: null });
  assert.equal((await w.select(asked + 31 * minute)).account.name, 'claude-c');
});

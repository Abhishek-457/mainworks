import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { masterProfile } from '../src/master/master-session.js';
import { recordObservedExhaustion } from '../src/master/environments.js';
import { checkAccountLive, selectFleetSession } from '../src/fleet.js';
import { hostAccountCheck, hostAccountsVariable } from '../src/host-accounts.js';
import { localLoginHome } from '../src/model/login-homes.js';
import { proposedRuntimes, type FleetSession } from '../src/model/registry.js';
import { loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

/**
 * GY-5130: the daily run failed tests/master-session-limit.test.ts only inside a merge trial. Every
 * trial shard runs in its own container, so its pids start over, while the one run directory is mounted
 * in each: `file-<pid>`, the directory the suite's runner (tests/helpers/file-host-accounts.cjs) hands a
 * test file for its host account records, was one directory for whichever files of other shards carried
 * that pid. A file that had left a failed live check for the codex login home made the failover launch
 * of tests/master-session-limit.test.ts read it — codex read as held, the launch refused — and the file
 * failed. Two files of two containers with one pid are two runs of the preload in this process.
 */

const HOST = 'machine-a';
const clock = Date.parse('2026-10-24T07:00:00Z'); // 00:00 in America/Los_Angeles (PDT, UTC-7)
const iso = (at: number) => new Date(at).toISOString();
const MASTER = 'mainworks-master-project';
const limitScreen = `✻ You've hit your session limit · resets 1:30am (America/Los_Angeles)`;

const config = async () => (await loopConfigWithToken('master-limit-pinned', { cliPath: '/bin/mainworks' })).config;

// The fixture of tests/master-session-limit.test.ts, as that file's failover tests drive it.
/** The control plane's registry, in memory: a master role on claude-c and codex, concurrency 1, with the live session the spent pane runs under. */
function registryFixture() {
  const accounts = [{ name: 'claude-c', runtime: 'claude' }, { name: 'codex', runtime: 'codex' }];
  const mem = memoryRegistry(undefined, { now: () => clock, sessionId: account => `session-${account}` });
  mem.mutate('apply', {
    runtimes: proposedRuntimes.filter(runtime => accounts.some(account => account.runtime === runtime.name)),
    models: [{ name: 'opus', id: null }],
    accounts: accounts.map(account => ({ name: account.name, runtime: account.runtime, model: 'opus', credential: { host: HOST, home: null } })),
    roles: [{ name: 'master', accounts: accounts.map(account => account.name), concurrency: 1 }],
    reason: 'fixture',
  });
  const initial: FleetSession = { id: 'session-claude-c', role: 'master', account: 'claude-c', runtime: 'claude', model: 'opus', host: HOST, work: null, principal: MASTER,
    selectedAt: iso(clock - 3_600_000), selectedBy: 'coordinator', reason: 'recorded', skipped: [], endedAt: null, endReason: null };
  mem.current().sessions.push(initial);
  return { client: mem.client, live: () => mem.live().map(entry => entry.account) };
}

interface Fixture {
  closed: string[]; launched: { handover: string }[]; exhausted: { account: string; reason: string; resetsAt: string | null }[]; ended: { session: string; reason: string }[];
  persisted: DaemonState | null;
}
const fixture = (): Fixture => ({ closed: [], launched: [], exhausted: [], ended: [], persisted: null });

/** The loop's effects with a fixture Herdr showing the master pane, and the launch driven by the real account selection against the fixture registry. */
async function effectsFor(config: MasterConfig, agents: { name?: string; pane_id?: string; agent_status?: string }[], observed: Fixture, registry: ReturnType<typeof registryFixture>) {
  return loopEffects({
    snapshot: async () => ({ work: [], now: iso(clock) }),
    agents: () => agents, herdr: () => ({ agents, available: true }),
    closeSession: pane => { observed.closed.push(pane); },
    dispatch: async () => { throw new Error('no worker dispatch in this test'); },
    sessionScreen: async ({ pane }) => pane === agents[0]?.pane_id ? limitScreen : null,
    masterSession: {
      launch: async handover => {
        observed.launched.push({ handover });
        const selected = (await selectFleetSession(config, 'master', { name: masterProfile }, { registry: registry.client, now: () => clock, runtime: { agents: [], available: true } }))!;
        return { agentName: MASTER, pane: 'pN', runtime: selected.account.kind, account: selected.account.name, session: selected.account.fleet.session };
      },
      // The production hold, on the fixture's own environment log: the spent pane's own live request fails.
      exhaust: async (account, notice) => {
        observed.exhausted.push({ account, reason: notice.reason, resetsAt: notice.resetsAt });
        return recordObservedExhaustion(config, account, { at: iso(clock), reason: notice.reason, resetsAt: notice.resetsAt, role: 'master', profile: masterProfile, work: null }, clock,
          { registry: registry.client, smoke: async () => ({ ok: false, error: `${notice.reason}; resets at ${notice.resetsAt}` }) });
      },
      end: async (session, reason) => { observed.ended.push({ session, reason }); await registry.client.end(session, reason); },
    },
    persist: async state => { observed.persisted = structuredClone(state); },
  });
}

test('unit:master-session-limit-pinned — a failed live check that another shard container\'s file left for the codex login home under the same pid never holds tests/master-session-limit.test.ts\'s failover launch', async t => {
  const preload = fileURLToPath(new URL('./helpers/file-host-accounts.cjs', import.meta.url)), load = createRequire(import.meta.url);
  // What the runner hands a test file: the run's one host-accounts directory, not yet the file's own.
  const suite = join(await temporaryDirectory('master-limit-pinned-host'), 'host-accounts');
  const restore = patchEnv({ NODE_TEST_CONTEXT: 'child-v8', [hostAccountsVariable]: suite, MAINWORKS_HOST_ACCOUNTS_FILE: undefined }, t);
  const isolated = () => { delete load.cache[load.resolve(preload)]; load(preload); return process.env[hostAccountsVariable]!; };
  const { client } = registryFixture(), document = await client.document();
  const codex = document.accounts.find(account => account.name === 'codex')!, codexHome = localLoginHome('codex', codex.credential.home, homedir())!;
  try {
    // Another shard's file ran first, in its own container with this pid: its codex account's live request failed.
    const other = isolated();
    const failed = await checkAccountLive(codex, document.runtimes.find(runtime => runtime.name === 'codex')!, { now: () => clock, smoke: async () => ({ ok: false, error: `Usage limit reached; resets at ${iso(clock + 3_600_000)}` }) });
    assert.equal(failed.state, 'exhausted');
    assert.ok(hostAccountCheck(codexHome), 'the other file left its failed check in its directory');
    // tests/master-session-limit.test.ts then runs in its own container, with the same pid.
    patchEnv({ [hostAccountsVariable]: suite, MAINWORKS_HOST_ACCOUNTS_FILE: undefined });
    const own = isolated();
    assert.notEqual(own, other, 'a file of another container with the same pid keeps a different directory');
    assert.equal(hostAccountCheck(codexHome), null, 'the other file\'s failed check is not in this file\'s directory');
    // Its own failover workload, reading `own`: the spent Claude pane closes and the master launches on codex in the same cycle.
    const master = await config(), registry = registryFixture(), observed = fixture();
    const agents = [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }];
    const state = loopState(master);
    state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'claude', account: 'claude-c', session: 'session-claude-c', startedAt: iso(clock - 3_600_000) };
    await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock);
    assert.deepEqual(observed.closed, ['pM'], 'the spent pane is closed');
    assert.equal(observed.exhausted[0]?.account, 'claude-c', 'the spent account is held by its own failed request');
    assert.equal(state.master.account, 'codex', 'the failover launch takes codex: the other container\'s failed check does not hold it');
    assert.deepEqual(registry.live(), ['codex'], 'the registry counts only the next account\'s session');
  } finally { restore(); }
});

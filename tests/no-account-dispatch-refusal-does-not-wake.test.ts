import { loopEffects } from './helpers/loop-fixture.js';
import { installedMaster } from './helpers/installed-master.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listen } from './helpers/http-server.js';
import { withDatabase } from './helpers/postgres.js';
import { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { apiOk } from './helpers/api.js';
import { server } from '../src/server/index.js';
import { emptyRegistry } from '../src/model/registry.js';
import type { FleetProbe } from '../src/fleet.js';
import { atomicPrivateWrite, loadMasterConfig } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { daemonStatePath, emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { dispatchKey } from '../src/daemon/reconcile.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { recordedRuns } from './helpers/headless-runs.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';
import { registryApplyFixture } from './helpers/registry-fixture.js';

// GY-5497: a worker dispatch the registry refuses with 'no eligible account for worker' — every account signed out,
// spent or broken — is a wait no agent can act on: the item shows it as its waiting reason and the Lead is not woken.
// Any other dispatch failure still wakes the Lead once per unchanged cause.

const HOST = 'build-host-1';
const operator = { id: 'operator', role: 'admin' as const }, coordinator = { id: 'master', role: 'coordinator' as const };
const tokens = new Map([operator, coordinator].map(principal => [principal.id, `${principal.id}-${'t'.repeat(40)}`]));
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const hour = 3_600_000;

let harness: { db: Store; url: string; close: () => Promise<void> }, scratch: string;
before(async () => {
  const db = await withDatabase('no-account-dispatch-refusal', { migrated: true });
  await db.init();
  const engine = new Engine(db, 120, 'owner/project');
  const bound = await listen(server(engine, [operator, coordinator].map(principal => ({ ...principal, token: tokens.get(principal.id)! }))));
  harness = { db, url: bound.url, close: async () => { await bound.close(); await db.close(); } };
  scratch = await temporaryDirectory('no-account-refusal');
});
after(async () => { await harness?.close(); });

const ok = (path: string, actor: { id: string; role: 'admin' | 'coordinator' } = operator, body?: unknown) => apiOk(harness.url, tokens.get(actor.id)!, path, { body });

async function login(name: string) {
  const home = join(scratch, 'homes', name); await mkdir(home, { recursive: true });
  await writeFile(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `${name}-oauth-token`, refreshToken: `${name}-refresh`, expiresAt: Date.now() + 5 * hour } }), { mode: 0o600 });
  return home;
}

test('unit:no-account-dispatch-refusal-does-not-wake — a no-eligible-account refusal waits with no Lead wake; any other dispatch failure wakes once per unchanged cause', async () => {
  await harness.db.pool.query('INSERT INTO agent_registry(id,document) VALUES(true,$1) ON CONFLICT (id) DO UPDATE SET document = EXCLUDED.document', [JSON.stringify(emptyRegistry())]);
  const accounts = ['claude-a', 'claude-b'];
  const homes = Object.fromEntries(await Promise.all(accounts.map(async name => [name, await login(name)] as const)));
  await ok('agent-registry/apply', operator, registryApplyFixture({ models: [{ name: 'opus', id: 'claude-opus-5' }], host: HOST,
    accounts: accounts.map(name => ({ name, runtime: 'claude', home: homes[name], maxSessions: 3 })), roles: { worker: 4 } }));
  const usage = { five_hour: { utilization: 5, resets_at: new Date(Date.now() + 2 * hour).toISOString() }, seven_day: { utilization: 10, resets_at: new Date(Date.now() + 48 * hour).toISOString() } };
  const probe = (): FleetProbe => ({ cacheMs: 0, logins: async () => [], smoke: async (account: { name: string }) => await access(join(homes[account.name]!, '.credentials.json')).then(() => ({ ok: true, error: null }), () => ({ ok: false, error: 'Not logged in' })),
    fetch: (async (target: string, init: any) => String(target).includes('api.anthropic.com') ? new Response(JSON.stringify(usage)) : fetch(target, init)) as unknown as typeof fetch });

  const root = await temporaryDirectory('repo', scratch);
  (await gitRepo({ root })).git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const credentialDirectory = await temporaryDirectory('credentials', scratch);
  await installedMaster('no-account-dispatch-refusal', { root, input: { url: harness.url, token: tokens.get('master')!, cliPath: launcher, credentialDirectory, hostId: HOST, herdrWorkspace: 'workspace-mainworks' } });
  await mkdir(join(credentialDirectory, 'workers'), { recursive: true, mode: 0o700 });
  const credentialFile = join(credentialDirectory, 'workers', 'worker.token');
  await writeFile(credentialFile, 'worker-token-'.padEnd(40, 'x'), { mode: 0o600 });
  await atomicPrivateWrite(join(root, '.mainworks/master.json'), { ...await loadMasterConfig(root), workers: [{ name: 'worker', principal: 'implementer', agentName: 'worker', mode: 'launch', kind: 'claude', credentialFile, agentArgs: [], approvals: 'auto', environment: {} }] });
  const config = await loadMasterConfig(root);

  const item = workFixture({ id: 'work-GY-9101', key: 'GY-9101', title: 'No account', priority: 1, gates: [], systemDriven: undefined });
  const state = emptyDaemonState(config), prompts: string[] = [];
  let now = Date.now(), prepareFault: string | null = null;
  const effects = loopEffects({ herdr: undefined,
    snapshot: async () => ({ work: [item], now: new Date(now).toISOString() }),
    agents: () => [{ name: config.masterAgentName, pane_id: 'master-pane', agent_status: 'working' }],
    credentials: async () => ({ worker: { available: true, reason: null } }),
    dispatch: (work, profile, _agents, snapshot) => { const worker = recordedRuns({ running: true }); return dispatchWork(root, work, profile, { allWork: [work], prepare: async () => {
      if (prepareFault) throw new Error(prepareFault);
      return { epoch: 1, path: root, base: 'c'.repeat(40) };
    }, release: async () => {}, observedAt: snapshot.now, headless: worker.exec, startupMs: 0, verificationMaps: async () => [], remoteHost: async () => null, probe: probe() }).finally(() => worker.forget()); },
    masterSession: { launch: async () => { assert.fail('the Lead is already visible'); }, wake: async (_target, text) => { prompts.push(text); } },
  });
  const cycle = async (minutes = 5) => { await runCycle(config, state, effects, () => now); now += minutes * 60_000; };
  const wakes = () => prompts.filter(text => /GY-9101 dispatch:/.test(text));
  const action = () => state.actions[dispatchKey(item)]!;

  // Every account signed out: the registry refuses with 'no eligible account for worker'.
  for (const name of accounts) await rm(join(homes[name], '.credentials.json'));
  for (let pass = 0; pass < 4; pass += 1) {
    await cycle();
    assert.equal(action().state, 'waiting', action().detail);
    assert.match(action().detail, /^Dispatch of GY-9101 waits for a worker slot \(.*no eligible account for worker: .*claude-a is not logged in/);
  }
  assert.deepEqual(wakes(), [], 'a no-eligible-account refusal wakes nobody');
  assert.deepEqual(state.launchBackoff, {}, 'the refusal is no launch failure');

  // The item still shows the refusal as its waiting reason in lead status.
  await writeFile(daemonStatePath(config), JSON.stringify(state));
  const report = await masterStatusReport(root, config, async (path: string) => path.startsWith('work-snapshot') ? { work: [item], now: new Date(now).toISOString() } : ok(path, coordinator),
    async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [{ name: config.masterAgentName, pane_id: 'master-pane', agent_status: 'working' }] }) : 'Idle.') : `${'b'.repeat(40)}\n`);
  assert.match(String(report.items.find(entry => entry.key === 'GY-9101')!.waiting), /^waits for a worker slot \(/);

  // Accounts sign in again but the launch itself fails: a real fault, which wakes the Lead once while it stays unchanged.
  for (const name of accounts) await login(name);
  prepareFault = 'the worktree cannot be prepared';
  now += 31 * 60_000; // the signed-out accounts are checked again
  // The failure lands beside its own pass's wake decision; later passes in its launch back-off read it.
  for (let pass = 0; pass < 4; pass += 1) await cycle(0);
  assert.equal(action().state, 'failed', action().detail);
  assert.equal(wakes().length, 1, wakes().join('\n'));
  assert.match(wakes()[0]!, /GY-9101 dispatch: Dispatch of GY-9101 to worker failed: .*the worktree cannot be prepared/);
  const registry = await ok('agent-registry/document', coordinator) as { sessions: { id: string; endedAt?: string | null }[] };
  for (const session of registry.sessions.filter(session => !session.endedAt)) await ok(`agent-registry/sessions/${session.id}/end`, coordinator, { reason: 'fixture completed' });
});

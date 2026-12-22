import { loopEffects } from './helpers/loop-fixture.js';
import { installedMaster } from './helpers/installed-master.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listen } from './helpers/http-server.js';
import { withDatabase } from './helpers/postgres.js';
import { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { apiOk } from './helpers/api.js';
import { server } from '../src/server/index.js';
import { emptyRegistry, type AgentRegistry } from '../src/model/registry.js';
import { capacityWaitHint, type FleetProbe } from '../src/fleet.js';
import { atomicPrivateWrite, loadMasterConfig } from '../src/master/config.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { selectAccount } from '../src/master/environments.js';
import { daemonStatePath, emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { dispatchKey } from '../src/daemon/reconcile.js';
import { capacityWaitWakeMs } from '../src/daemon/master-stalled-delivery.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import type { Work } from '../src/model.js';
import { recordedRuns } from './helpers/headless-runs.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';
import { registryApplyFixture } from './helpers/registry-fixture.js';

// GY-5082, GY-5194, GY-5497: a worker dispatch the registry refuses for want of any eligible account — at its
// session limit, signed out, out of quota or broken — is normal queueing: the loop retries it itself and the master
// is not woken, and a slot wait past two hours wakes once.

const HOST = 'build-host-1';
const operator = { id: 'operator', role: 'admin' as const }, coordinator = { id: 'master', role: 'coordinator' as const };
const tokens = new Map([operator, coordinator].map(principal => [principal.id, `${principal.id}-${'t'.repeat(40)}`]));
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const hour = 3_600_000;
const brokenCheck = 'The smoke request returned no answer';
const hint = /free when a live session ends; earliest reset \d{4}-\d{2}-\d{2}T[\d:.]+Z; broken accounts are checked again within 30 minutes/;

let harness: { db: Store; url: string; close: () => Promise<void> }, scratch: string, baseRepo: { root: string; credentialDirectory: string };
before(async () => {
  const db = await withDatabase('capacity-wait-no-wake', { migrated: true });
  await db.init();
  const engine = new Engine(db, 120, 'owner/project');
  const bound = await listen(server(engine, [operator, coordinator].map(principal => ({ ...principal, token: tokens.get(principal.id)! }))));
  harness = { db, url: bound.url, close: async () => { await bound.close(); await db.close(); } };
  scratch = await temporaryDirectory('capacity-wait');
  const root = await temporaryDirectory('repo', scratch);
  (await gitRepo({ root })).git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const credentialDirectory = await temporaryDirectory('credentials', scratch);
  baseRepo = { root, credentialDirectory };
});
after(async () => { await harness?.close(); });

const ok = (path: string, actor: { id: string; role: 'admin' | 'coordinator' } = operator, body?: unknown) => apiOk(harness.url, tokens.get(actor.id)!, path, { body });

/** A Claude login home as the CLI leaves it; the token inside is what the usage and smoke reads below key on. */
async function login(name: string) {
  const home = join(scratch, 'homes', name); await mkdir(home, { recursive: true });
  await writeFile(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `${name}-oauth-token`, refreshToken: `${name}-refresh`, expiresAt: Date.now() + 5 * hour } }), { mode: 0o600 });
  return home;
}

/** The executor's network: the provider usage endpoint answers per stored login token, the smoke test per account, everything else is the real control plane. */
function network(usage: Record<string, { five: number; seven: number }>, smoke: (account: { name: string }) => Promise<{ ok: boolean; error: string | null }>): FleetProbe {
  const fetcher = (async (target: string, init: any) => {
    if (!String(target).includes('api.anthropic.com')) return fetch(target, init);
    const entry = usage[String(init.headers.Authorization).replace('Bearer ', '')];
    if (!entry) return new Response('{}', { status: 401 });
    return new Response(JSON.stringify({ five_hour: { utilization: entry.five, resets_at: new Date(Date.now() + 2 * hour).toISOString() }, seven_day: { utilization: entry.seven, resets_at: new Date(Date.now() + 48 * hour).toISOString() } }));
  }) as unknown as typeof fetch;
  return { fetch: fetcher, cacheMs: 0, logins: async () => [], smoke };
}
const passing = async (account: { name: string }) => ({ ok: true, error: null });

/** A master installation bound to the test control plane with one Claude worker profile. */
let installed: Promise<{ root: string; credentialDirectory: string; config: Awaited<ReturnType<typeof loadMasterConfig>> }> | undefined;
async function master() {
  installed ??= (async () => {
    const { root, credentialDirectory } = baseRepo;
    await installedMaster('capacity-wait-no-wake', { root, input: { url: harness.url, token: tokens.get('master')!, cliPath: launcher, credentialDirectory, hostId: HOST, herdrWorkspace: 'workspace-mainworks' } });
    await mkdir(join(credentialDirectory, 'workers'), { recursive: true, mode: 0o700 });
    return { root, credentialDirectory, config: await loadMasterConfig(root) };
  })();
  const { root, credentialDirectory, config } = await installed;
  const credentialFile = join(credentialDirectory, 'workers', 'queued-worker.token');
  await writeFile(credentialFile, 'queued-worker-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const workers = [{ name: 'queued-worker', principal: 'implementer', agentName: 'queued-worker', mode: 'launch', kind: 'claude', credentialFile, agentArgs: [], approvals: 'auto', environment: {} }];
  await atomicPrivateWrite(join(root, '.mainworks/master.json'), { ...config, workers });
  return { root, config: await loadMasterConfig(root) };
}

const readyWork = (key: string): Work => workFixture({ id: `work-${key}`, key, title: 'Capacity wait', priority: 1, gates: [], systemDriven: undefined });

test('unit:capacity-wait-no-wake — a dispatch whose usable accounts are all at their session limit, beside signed-out, spent or broken ones, waits for a slot with no wake; any other refusal still wakes, and a two-hour wait wakes once', async () => {
  await harness.db.pool.query('INSERT INTO agent_registry(id,document) VALUES(true,$1) ON CONFLICT (id) DO UPDATE SET document = EXCLUDED.document', [JSON.stringify(emptyRegistry())]);
  // Four Claude accounts of the worker role, three sessions each; claude-x is spent to its reset and claude-b's live request fails.
  // (An expired login is GY-5072's logged-out hold, a fault the Lead is told of; a failed live check is the broken state here.)
  const accounts = ['claude-a', 'claude-c', 'claude-x', 'claude-b'];
  const homes = Object.fromEntries(await Promise.all(accounts.map(async name => [name, await login(name)] as const)));
  await ok('agent-registry/apply', operator, registryApplyFixture({ models: [{ name: 'opus', id: 'claude-opus-5' }], host: HOST,
    accounts: accounts.map(name => ({ name, runtime: 'claude', home: homes[name], maxSessions: 3 })), roles: { worker: 4 } }));
  // An operator's mark asks the next observation for a live request at once; claude-b's gets no answer, so it is broken on record.
  await ok('agent-registry/accounts/claude-b/quota', operator, { quota: { state: 'unknown' }, reason: 'its last check returned no answer; read it live' });
  let claudeB = brokenCheck;
  const probe = () => network({ 'claude-a-oauth-token': { five: 5, seven: 10 }, 'claude-c-oauth-token': { five: 5, seven: 10 }, 'claude-x-oauth-token': { five: 5, seven: 100 }, 'claude-b-oauth-token': { five: 5, seven: 10 } },
    async account => account.name === 'claude-b' ? { ok: false, error: claudeB } : account.name === 'claude-x' ? { ok: false, error: `Usage limit reached: 7d window at 100%; resets at ${new Date(Date.now() + 47 * hour).toISOString()}` } : passing(account));
  const { root, config } = await master();
  // claude-a and claude-c fill to 3 of 3 live sessions: the registry spreads the six sessions across them.
  const fill = async () => {
    const taken: Awaited<ReturnType<typeof selectAccount>>[] = [];
    for (const key of ['GY-8001', 'GY-8002', 'GY-8003', 'GY-8004', 'GY-8005', 'GY-8006']) {
      const selected = await selectAccount(config, 'worker', config.workers[0], { ...probe(), work: key });
      assert.ok(['claude-a', 'claude-c'].includes(selected.account!.name), `${key} should take a healthy account, took ${selected.account?.name}`);
      taken.push(selected);
    }
    return taken;
  };
  const occupied = await fill();
  const registry = await ok('agent-registry/document', coordinator) as AgentRegistry;
  assert.deepEqual(Object.fromEntries(accounts.map(name => [name, registry.sessions.filter(session => session.account === name && !session.endedAt).length])), { 'claude-a': 3, 'claude-c': 3, 'claude-x': 0, 'claude-b': 0 });

  // The loop: one ready item, one worker profile, the real dispatch against the real control plane.
  const item = readyWork('GY-9001'), state = emptyDaemonState(config), prompts: string[] = [];
  let now = Date.now(), claims = 0;
  const effects = loopEffects({ herdr: undefined,
    snapshot: async () => ({ work: [item], now: new Date(now).toISOString() }),
    agents: () => [{ name: config.masterAgentName, pane_id: 'master-pane', agent_status: 'working' }],
    credentials: async () => ({ 'queued-worker': { available: true, reason: null } }),
    dispatch: (work, profile, _agents, snapshot) => { const worker = recordedRuns({ running: true }); return dispatchWork(root, work, profile, { allWork: [work], prepare: async () => {
      claims++;
      return { epoch: 1, path: root, base: 'c'.repeat(40) };
    }, release: async () => {}, observedAt: snapshot.now, headless: worker.exec, startupMs: 0, verificationMaps: async () => [], remoteHost: async () => null, probe: probe() }).finally(() => worker.forget()); },
    masterSession: { launch: async () => { assert.fail('the master is already visible'); }, wake: async (_target, text) => { prompts.push(text); } },
  });
  /** One pass at the clock's current minute, then the clock moves on (by nothing when `minutes` is 0). */
  const cycle = async (minutes = 5) => { await runCycle(config, state, effects, () => now); now += minutes * 60_000; };
  const skip = (minutes: number) => { now += minutes * 60_000; };
  const dispatchWakes = () => prompts.filter(text => /GY-9001 dispatch:/.test(text));
  const action = () => state.actions[dispatchKey(item)]!;

  // AC-1: five passes, the same refusal each time: the item waits for a slot and nobody is woken.
  let firstSince: string | undefined;
  for (let pass = 0; pass < 5; pass += 1) {
    await cycle();
    assert.equal(action().state, 'waiting', action().detail);
    assert.match(action().detail, new RegExp(`^Dispatch of GY-9001 waits for a worker slot \\(${hint.source}\\), retried on the first cycle one frees: no eligible account for worker: `));
    for (const reason of [/claude-a is at its session limit \(3 of 3 live\)/, /claude-c is at its session limit \(3 of 3 live\)/, /claude-x quota is exhausted until \d{4}-\d{2}-\d{2}T[\d:.]+Z \(Usage limit reached/, new RegExp(`claude-b is broken: its live request failed \\(${brokenCheck}\\); checked again within 30 minutes`)]) assert.match(action().detail, reason);
    // The hint lead status shows is the earliest slot or reset the registry's own reason names.
    const reason = action().detail.slice(action().detail.indexOf('one frees: ') + 'one frees: '.length);
    assert.equal(action().detail.match(/\((free when[^)]*)\)/)![1], capacityWaitHint(reason));
    firstSince ??= action().since;
    assert.equal(action().since, firstSince, 'the wait keeps the time it began');
    assert.deepEqual(state.launchBackoff, {}, 'a slot wait is no launch failure');
    assert.equal(claims, 0, 'nothing is launched while every account is busy');
  }
  assert.equal(action().attempts, 5, 'each pass retries the dispatch');
  assert.deepEqual(dispatchWakes(), [], 'no wake names the dispatch across the passes');
  assert.ok(prompts.every(text => /heartbeat/.test(text)), `only heartbeats reach the master: ${prompts.join('\n')}`);

  // AC-1: lead status lists the item as waiting for a slot with the earliest expected free slot or reset.
  const status = async () => {
    await writeFile(daemonStatePath(config), JSON.stringify(state));
    return masterStatusReport(root, config, async (path: string) => path.startsWith('work-snapshot') ? { work: [item], now: new Date(now).toISOString() } : ok(path, coordinator),
      async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [{ name: config.masterAgentName, pane_id: 'master-pane', agent_status: 'working' }] }) : 'Idle.') : `${'b'.repeat(40)}\n`);
  };
  const report = await status();
  const line = report.items.find(entry => entry.key === 'GY-9001')!;
  assert.equal(line.stage, 'Not started', 'a ready item nobody has taken is not started');
  assert.match(String(line.waiting), new RegExp(`^waits for a worker slot \\(${hint.source}\\)$`));
  // The registry's own view still names the role nothing can launch on, with the reason and the first reset.
  assert.ok(report.attention.some(entry => /^Stopped: role worker cannot launch — no eligible account for worker: .*claude-a is at its session limit \(3 of 3 live\)/.test(entry.text) && /wait for the first quota reset at/.test(entry.text)), report.attention.map(entry => entry.text).join('\n'));

  // GY-5194 AC-1, AC-2: a signed-out account has its own attention line, so it is ignored when judging the wait: the
  // usable accounts are all at their session limit, so the dispatch keeps waiting, wakes nobody and is never backed off.
  claudeB = 'Not logged in';
  skip(31); // its live check is due again 30 minutes after the last one
  for (let pass = 0; pass < 3; pass += 1) {
    await cycle();
    assert.equal(action().state, 'waiting', action().detail);
    assert.match(action().detail, /^Dispatch of GY-9001 waits for a worker slot \(free when a live session ends; earliest reset [^)]*\), retried on the first cycle one frees: /);
    assert.match(action().detail, /claude-b is not logged in: Not logged in; checked again within 30 minutes/);
    assert.match(action().detail, /claude-x quota is exhausted until/);
    assert.equal(action().since, firstSince, 'the wait keeps the time it began');
    assert.deepEqual(state.launchBackoff, {}, 'a slot wait is no launch failure');
  }
  assert.deepEqual(dispatchWakes(), [], 'a signed-out account beside full ones wakes nobody');
  assert.match(String((await status()).items.find(entry => entry.key === 'GY-9001')!.waiting), /^waits for a worker slot \(free when a live session ends/);

  // The account is broken again on its next live check: the dispatch waits once more and wakes nobody.
  const woke = dispatchWakes().length;
  claudeB = brokenCheck;
  skip(31);
  await cycle();
  assert.equal(action().state, 'waiting', action().detail);
  await cycle();
  assert.equal(dispatchWakes().length, woke, 'the standing wait wakes nobody');
  assert.match(action().detail, new RegExp(`^Dispatch of GY-9001 waits for a worker slot \\(${hint.source}\\), retried on`));
  const since = action().since!;

  // AC-2: a wait longer than two hours wakes the master once with the reason, and not again while it stands.
  let wokeAt: number | null = null;
  for (let pass = 0; pass < 27 && wokeAt === null; pass += 1) {
    const at = now;
    await cycle();
    assert.equal(action().state, 'waiting', action().detail);
    assert.equal(action().since, since, 'the wait keeps the time it began');
    if (dispatchWakes().length > woke) wokeAt = at;
  }
  assert.ok(wokeAt !== null, 'the two-hour wait wakes the master');
  assert.ok(wokeAt! - Date.parse(since) > capacityWaitWakeMs && wokeAt! - Date.parse(since) <= capacityWaitWakeMs + 5 * 60_000, `the wake comes on the first past two hours, ${(wokeAt! - Date.parse(since)) / 60_000} min in`);
  assert.equal(dispatchWakes().length, woke + 1, dispatchWakes().join('\n'));
  assert.match(dispatchWakes().at(-1)!, /GY-9001 dispatch: .*waits for a worker slot .*no eligible account for worker: .*claude-a is at its session limit \(3 of 3 live\)/);
  for (let pass = 0; pass < 10; pass += 1) await cycle();
  assert.equal(dispatchWakes().length, woke + 1, 'a standing wait past two hours wakes once');
  assert.equal(claims, 0);

  // A slot frees: the next pass launches on it, the wait is over and nothing is woken for the launch.
  await occupied[0].release!('fixture slot released');
  await cycle();
  assert.equal(claims, 1, 'the freed slot launches the waiting item');
  assert.equal(action().state, 'done', action().detail);
  assert.equal(dispatchWakes().length, woke + 1, 'a launch wakes nobody');
  assert.doesNotMatch(String((await status()).items.find(entry => entry.key === 'GY-9001')!.waiting), /worker slot/, 'lead status no longer lists a slot wait');
  const after = await ok('agent-registry/document', coordinator) as AgentRegistry;
  assert.equal(after.sessions.filter(session => session.account === 'claude-a' && !session.endedAt).length, 3, 'the freed session is taken by the launch');
  for (const session of after.sessions.filter(session => !session.endedAt)) await ok(`agent-registry/sessions/${session.id}/end`, coordinator, { reason: 'fixture completed' });

});

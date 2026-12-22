import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { runCycle } from '../src/daemon/cycle.js';
import { daemonEffects, type DaemonEffects } from '../src/daemon/effects.js';
import { actionLine, daemonStatePath, emptyDaemonState } from '../src/daemon/state.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { type MasterConfig, type WorkerProfile } from '../src/master/profiles.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import type { Principal, Work } from '../src/model.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';

// GY-5832: on 12-12 the loop closed P0 GY-5823 as superseded by GY-5709 because its blocker said
// "Once tests/master.test.ts is fixed on main"; free text cannot tell "is fixed" from "once fixed".
// The loop never closes an item from its Builder's blocker text: the blocker goes to the Lead as
// attention, and the Lead closes a real fix with master close. Driven through the loop's own cycle,
// with its production control-plane writes, against a temporary control plane.
const proof = 'e2e:blocker-text-never-closes';
const repository = 'owner/blocker-text';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'builder', role: 'worker' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `blocker-text-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
const loopId = 'blocker-text-loop-operator';
const criteria = () => [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }];
let engine: Engine, close: (() => Promise<void>) | undefined, url: string, checkout: string, config: MasterConfig;

const call = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
  apiOk(url, bearer, path, { method, body, headers: path.startsWith('work-snapshot') ? { [coordinationViewHeader]: 'coordination' } : {} as Record<string, string> });
const reload = async (id: string): Promise<Work> => call(token(operator.id), 'GET', `work/${id}`);
const snapshot = async () => ({ work: (await call(token(coordinator.id), 'GET', 'work-snapshot')).work as Work[], now: new Date().toISOString() });

/** A ready item its Builder claimed and then blocked on, through the routes a Builder uses. */
async function blocked(title: string, reason: string): Promise<Work> {
  const item = await call(token(operator.id), 'POST', 'work', { why: 'w', simplest: 's', title, type: 'bug', priority: 0, criteria: criteria(), policy: { checks: ['test'], review: true } }) as Work;
  await call(token(operator.id), 'POST', `work/${item.id}/ready`, {});
  const claimed = await call(token(worker.id), 'POST', `work/${item.id}/claim`, {}) as Work;
  return call(token(worker.id), 'POST', `work/${item.id}/blocked`, { epoch: claimed.epoch, reason }) as Promise<Work>;
}

useTestStore('blocker-text-never-closes', { leaseSeconds: 300, repository }, async ctx => {
  const root = await realpath(await temporaryDirectory('blocker-text'));
  ({ root: checkout } = await gitRepo({ root: join(root, 'checkout'), files: { 'README.md': '# Fixture\n' }, origin: true }));
  ({ engine } = ctx); engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  const secrets = await realpath(await temporaryDirectory('blocker-text-secrets'));
  const agentToken = `loop-agent-${randomUUID()}`, credentialFile = join(secrets, 'operator.token');
  await mkdir(secrets, { recursive: true }); await writeFile(credentialFile, agentToken); await chmod(credentialFile, 0o600);
  const profile = { name: 'one', principal: 'builder', agentName: 'agent-one', mode: 'launch', kind: 'claude', credentialFile: '/srv/one.token', agentArgs: [], approvals: 'auto', environment: {} } as WorkerProfile;
  ({ url, close } = await listen(server(engine, credentials)));
  config = loopConfig({ url, credentialFile: join(secrets, 'coordinator.token'), cliPath: '/outside/mainworks.mjs', repository, hostId: 'h', masterAgentName: 'm',
    operatorAgent: { id: loopId, credentialFile }, workers: [profile], run: { masterHeartbeatMinutes: 240 } });
  await call(token(operator.id), 'POST', 'operator-agents', { id: loopId, displayName: 'Loop', capabilities: [], scope: { repositories: [repository], workItems: ['*'] }, token: agentToken, reason: 'the loop applies its decisions' });
});
after(async () => { await close?.(); });

test(`${proof} — two cycles leave both blocked items open with their blockers, log no closing, and lead status lists both blockers under attention`, { timeout: 120_000 }, async () => {
  // A delivered fix: an item a Builder built and submitted, merged on main through the merge writer's ledger.
  const fix = await lifecycle(engine, operator, { type: 'bug', title: 'Known red on main: tests/x.test.ts', criteria: criteria() },
    { claim: worker, workspace: { host: 'test', path: '/tmp/blocker-text/fix', branch: 'mainworks/gy-1-1' }, submit: { pr: 1 } });
  git(checkout, 'checkout', '-q', '-b', 'mainworks/gy-1-1'); await writeFile(join(checkout, 'fix.txt'), 'fix\n');
  git(checkout, 'add', '-A'); git(checkout, 'commit', '-q', '-m', `Fix ${fix.key}`);
  git(checkout, 'checkout', '-q', 'main'); git(checkout, 'merge', '-q', '--no-ff', '-m', `Merge ${fix.key}`, 'mainworks/gy-1-1'); git(checkout, 'push', '-q', 'origin', 'main');
  const observed = await engine.observe(fix.id, (await engine.store.workItem(fix.id))!.revision,
    itemObservation(fix, 'a'.repeat(40), 'b'.repeat(40), { reviews: [{ reviewer: 'independent', sha: 'a'.repeat(40), state: 'APPROVED', body: 'Approved.' }] }));
  assert.equal((await deliverThroughLedger(engine, observed.id, git(checkout, 'rev-parse', 'HEAD'))).stage, 'done');
  // Another open item, still in flight.
  const other = await lifecycle(engine, operator, { type: 'bug', title: 'Known red on main: tests/master.test.ts', criteria: criteria() },
    { claim: worker, workspace: { host: 'test', path: '/tmp/blocker-text/other', branch: 'mainworks/gy-2-1' }, submit: { pr: 2 } });

  const waiting = await blocked('Diagnostic failure on main: waits on another fix', `Once tests/x.test.ts is fixed on main, sync and complete; ${other.key} fixes it.`);
  const fixed = await blocked('Diagnostic failure on main: says main fixes it', `Already fixed on main by ${fix.key}.`);
  const items = [waiting, fixed];
  for (const item of items) assert.deepEqual([item.stage, item.ready, item.lease, !!item.blocker], ['ready', true, null, true], `${item.key} sits in ready, held by its blocker`);

  // The loop with every production control-plane write it has; it launches nothing, since each open item is blocked or submitted.
  const production = daemonEffects(checkout, () => config, { snapshot, mutate: async (path, data) => call(token(coordinator.id), 'POST', path, data) }) as DaemonEffects & Record<string, unknown>;
  const writes = Object.fromEntries(Object.entries(production).filter(([name]) => ['close', 'unblock'].includes(name)));
  const effects = loopEffects({ ...writes, snapshot, credentials: async () => ({}), dispatchTick: async () => {},
    dispatch: async () => { assert.fail('every open item is blocked or submitted, so nothing is launched'); } });
  const state = emptyDaemonState(config), log: string[] = [];
  for (let pass = 0; pass < 2; pass++) {
    const result = await runCycle(config, state, effects, Date.now, undefined, line => { log.push(line); });
    for (const action of result.actions) log.push(actionLine(result.metrics.cycle, action));
  }

  for (const item of items) {
    const held = await reload(item.id);
    assert.deepEqual([held.stage, held.closure ?? null, held.blocker], ['ready', null, item.blocker], `${item.key} is still open with its blocker`);
  }
  assert.deepEqual(log.filter(line => /closed as superseded/.test(line)), [], `the loop log has no closing: ${log.join('\n')}`);
  assert.deepEqual(Object.values(state.actions).filter(action => /closed as superseded/.test(action.detail)), []);

  // Lead status: both blockers stand under attention, with the Lead's next action.
  await writeFile(daemonStatePath(config), JSON.stringify(state));
  const { root } = await gitRepo({ label: 'blocker-text-status' });
  const status = await masterStatusReport(root, config, (path: string) => call(token(coordinator.id), 'GET', path),
    async () => `${'b'.repeat(40)}\n`);
  for (const item of items) {
    const line = status.attention.find((entry: { subject?: string }) => entry.subject === item.key);
    assert.ok(line && line.text.includes(item.blocker!), `lead status lists ${item.key}'s blocker under attention: ${JSON.stringify(status.attention)}`);
  }
});

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import { registryApplyFixture } from './helpers/registry-fixture.js';
import { patchEnv } from './helpers/env.js';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { commitServed } from '../src/daemon/hold-release.js';
import { registryCommand } from '../src/cli/master-registry.js';
import { masterStatus } from '../src/cli/master-status.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import type { Principal, Work } from '../src/model.js';
import type { AgentRegistry } from '../src/model/registry.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';

// GY-5611: a registry stopgap names the fix that ends it; the loop puts the previous setting back on
// the first cycle after that fix's merge is in the served commit, and not before.
const repository = 'owner/registry-stopgap';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'builder', role: 'worker' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `stopgap-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
let engine: Engine, close: (() => Promise<void>) | undefined, url: string, checkout: string;

const call = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
  apiOk(url, bearer, path, { method, body, headers: path === 'work-snapshot' ? { [coordinationViewHeader]: 'coordination' } : {} as Record<string, string> });
/** The real `mainworks lead registry` subcommand against the control plane. */
const lead = (...args: string[]) => registryCommand({ hostId: 'fixture-host' } as Parameters<typeof registryCommand>[0], args,
  { read: path => call(token(operator.id), 'GET', path), write: (path, data) => call(token(operator.id), 'POST', path, data) }, { smoke: async () => ({ ok: true, error: null }) });
const registry = (): Promise<AgentRegistry> => call(token(operator.id), 'GET', 'agent-registry/document');

useTestStore('registry-stopgap-restores-when-live', { leaseSeconds: 300, repository }, async ctx => {
  const root = await realpath(await temporaryDirectory('registry-stopgap'));
  ({ root: checkout } = await gitRepo({ root: join(root, 'checkout'), files: { 'README.md': '# Fixture\n' }, origin: true }));
  ({ engine } = ctx); engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  ({ url, close } = await listen(server(engine, credentials)));
});
after(async () => { await close?.(); });

test('unit:registry-stopgap-restores-when-live — each --until-live stopgap is restored once its item is served, listed in lead status meanwhile, and a manual change cancels it', { timeout: 120_000 }, async t => {
  await call(token(operator.id), 'POST', 'agent-registry/apply', registryApplyFixture({ accounts: ['pi-d', 'claude-a'],
    roles: { worker: { accounts: ['pi-d', 'claude-a'], concurrency: 2 }, reviewer: { accounts: ['claude-a', 'pi-d'], concurrency: 10 } } }));
  const criteria = [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }];
  const fix = (title: string, branch: string, pr: number) => lifecycle(engine, operator, { type: 'bug', title, criteria },
    { claim: worker, workspace: { host: 'test', path: `/tmp/${branch}`, branch }, submit: { pr } });
  const first = await fix('Hotfix: pi-d crashes its sessions', 'mainworks/stopgap-1', 1);
  const second = await fix('Hotfix: reviews overload the machine', 'mainworks/stopgap-2', 2);

  // The stopgaps, through the real CLI: pi-d off until the first fix is live, reviewers cut to 6 until the second,
  // and pi-d out of the worker role until the first — which a later manual change of that role's accounts cancels.
  await lead('account', 'set', 'pi-d', '--disable', '--until-live', first.key, '--reason', 'pi-d crashes until its fix is live');
  await lead('role', 'set', 'reviewer', '--concurrency', '6', '--until-live', second.key, '--reason', 'Reviews overload the machine');
  await lead('role', 'set', 'worker', 'claude-a', '--until-live', first.key, '--reason', 'Builders off pi-d');
  let current = await registry();
  assert.equal(current.accounts.find(account => account.name === 'pi-d')!.enabled, false);
  assert.equal(current.roles.find(role => role.name === 'reviewer')!.concurrency, 6);
  assert.deepEqual(current.stopgaps?.map(stopgap => [stopgap.name, stopgap.field, stopgap.previous, stopgap.untilLive]), [
    ['pi-d', 'enabled', true, first.key], ['reviewer', 'concurrency', 10, second.key], ['worker', 'accounts', ['pi-d', 'claude-a'], first.key]]);
  // A change to another field of the same role leaves its stopgap; a manual change to the same field cancels it.
  await lead('role', 'set', 'worker', '--concurrency', '3', '--reason', 'More builders');
  assert.equal((await registry()).stopgaps?.length, 3);
  await lead('role', 'set', 'worker', 'claude-a,pi-d', '--reason', 'pi-d builds again, by hand');
  current = await registry();
  assert.deepEqual(current.stopgaps?.map(stopgap => stopgap.name), ['pi-d', 'reviewer']);

  // Lead status lists both pending restores with their items.
  const statusRoot = await realpath(await temporaryDirectory('registry-stopgap-status'));
  const repo = join(statusRoot, 'repo'), configDir = join(statusRoot, 'config');
  await mkdir(join(configDir, 'masters'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const credentialFile = join(configDir, 'masters', 'master.token');
  await writeFile(credentialFile, 't'.repeat(40), { mode: 0o600 });
  patchEnv({ HOME: statusRoot, MAINWORKS_CONFIG_HOME: configDir, MAINWORKS_CONFINEMENT: 'master' }, t);
  const master = loopConfig({ url, repository, hostId: 'fixture-host', credentialFile }) as MasterConfig;
  const status = await masterStatus(repo, master, async path => path.startsWith('agent-registry') ? call(token(coordinator.id), 'GET', path)
    : path.startsWith('work-snapshot') ? { work: [], now: new Date().toISOString() } : path === 'not-moving' ? { notMoving: [], held: [] } : {}) as { stopgaps: string[] };
  assert.equal(status.stopgaps.length, 2);
  assert.match(status.stopgaps[0]!, new RegExp(`pi-d.*disabled.*${first.key}`));
  assert.match(status.stopgaps[1]!, new RegExp(`reviewer concurrency is 6 until ${second.key} is live, then 10`));

  // The loop: it reads the registry and restores through the control plane, as production does.
  let served = git(checkout, 'rev-parse', 'HEAD');
  const effects = loopEffects({
    snapshot: async () => ({ work: (await call(token(coordinator.id), 'GET', 'work-snapshot')).work as Work[], now: new Date().toISOString() }),
    registry: () => call(token(coordinator.id), 'GET', 'agent-registry/document'),
    restoreStopgap: (stopgap, reason) => call(token(coordinator.id), 'POST', 'agent-registry/stopgaps/restore', { id: stopgap.id, reason }),
    deployed: sha => commitServed(sha, served, [gitRunnerFor(checkout)]),
  });
  const config = loopConfig({ url, repository, hostId: 'fixture-host' });
  const state = emptyDaemonState(config);
  const settings = async () => { const now = await registry(); return [now.accounts.find(account => account.name === 'pi-d')!.enabled, now.roles.find(role => role.name === 'reviewer')!.concurrency]; };

  // Neither fix merged: nothing is restored.
  await runCycle(config, state, effects);
  assert.deepEqual(await settings(), [false, 6]);

  // The first fix merges, but production still serves the old commit: nothing is restored.
  const merge = async (item: Work, branch: string, file: string) => {
    git(checkout, 'checkout', '-q', '-b', branch); await writeFile(join(checkout, file), 'fix\n'); git(checkout, 'add', '-A'); git(checkout, 'commit', '-q', '-m', file);
    git(checkout, 'checkout', '-q', 'main'); git(checkout, 'merge', '-q', '--no-ff', '-m', `Merge ${item.key}`, branch);
    const mergeSha = git(checkout, 'rev-parse', 'HEAD');
    const observed = await engine.observe(item.id, (await engine.store.workItem(item.id))!.revision,
      itemObservation(item, 'a'.repeat(40), 'b'.repeat(40), { reviews: [{ reviewer: 'independent', sha: 'a'.repeat(40), state: 'APPROVED', body: 'Approved.' }] }));
    assert.equal((await deliverThroughLedger(engine, observed.id, mergeSha)).stage, 'done');
    return mergeSha;
  };
  const firstMerge = await merge(first, 'mainworks/stopgap-1', 'one.txt');
  await runCycle(config, state, effects);
  assert.deepEqual(await settings(), [false, 6]);

  // Its merge is served: the next cycle turns pi-d back on; the reviewer cut waits for the second fix.
  served = firstMerge;
  await runCycle(config, state, effects);
  assert.deepEqual(await settings(), [true, 6]);
  assert.deepEqual((await registry()).stopgaps?.map(stopgap => stopgap.name), ['reviewer']);

  const secondMerge = await merge(second, 'mainworks/stopgap-2', 'two.txt');
  await runCycle(config, state, effects);
  assert.deepEqual(await settings(), [true, 6]);
  served = secondMerge;
  await runCycle(config, state, effects);
  assert.deepEqual(await settings(), [true, 10]);
  assert.deepEqual((await registry()).stopgaps ?? [], []);
  // The restore is in the registry's history, naming the item that ended it.
  const history = await call(token(operator.id), 'GET', 'agent-registry/history?limit=20') as { kind: string; change: { reason: string } }[];
  assert.ok(history.some(entry => entry.kind === 'stopgap.restore' && entry.change.reason.includes(second.key)), 'the restore names its item');
});

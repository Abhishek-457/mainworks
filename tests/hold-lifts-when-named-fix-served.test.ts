import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { commitServed } from '../src/daemon/hold-release.js';
import type { MasterConfig, WorkerProfile } from '../src/master/profiles.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { runAutonomyCommand } from '../src/master/autonomy.js';
import type { Principal, Work } from '../src/model.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';

// GY-4933: on 12-04, 38 items stayed held on "waits for GY-4882" for 3 h after GY-4882 went live.
// A hold whose reason names an item now records that item as its condition, and the loop lifts it
// once the item's merge commit is in the served commit — not when it merges, not before.
const repository = 'owner/named-fix-hold';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'builder', role: 'worker' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `named-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
const loopId = 'named-fix-hold-operator';
let engine: Engine, close: (() => Promise<void>) | undefined, url: string, checkout: string, origin: string, config: MasterConfig, agentToken: string;

const call = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
  apiOk(url, bearer, path, { method, body, headers: path === 'work-snapshot' ? { [coordinationViewHeader]: 'coordination' } : {} as Record<string, string> });
const reload = async (id: string): Promise<Work> => call(token(operator.id), 'GET', `work/${id}`);
/** The real `mainworks lead` subcommand, authenticated as the loop's operator-agent identity. */
const lead = (id: string, ...args: string[]) => runAutonomyCommand(checkout, config, id, args, {
  coordinator: path => call(token(coordinator.id), 'GET', path), readSecret: async () => '', agents: () => [], daemonLock: async () => null });

useTestStore('hold-lifts-when-named-fix-served', { leaseSeconds: 300, repository }, async ctx => {
  const root = await realpath(await temporaryDirectory('named-fix-hold'));
  ({ root: checkout, origin } = await gitRepo({ root: join(root, 'checkout'), files: { 'README.md': '# Fixture\n' }, origin: true }));
  ({ engine } = ctx); engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  const secrets = await realpath(await temporaryDirectory('named-fix-hold-secrets'));
  agentToken = `loop-agent-${randomUUID()}`; const credentialFile = join(secrets, 'operator.token');
  await mkdir(secrets, { recursive: true }); await writeFile(credentialFile, agentToken); await chmod(credentialFile, 0o600);
  const profile = { name: 'one', principal: 'worker-one', agentName: 'agent-one', mode: 'launch', kind: 'claude', credentialFile: '/srv/one.token', agentArgs: [], approvals: 'auto', environment: {} } as WorkerProfile;
  ({ url, close } = await listen(server(engine, credentials)));
  config = loopConfig({ url, credentialFile: '/outside/c.token', cliPath: '/outside/mainworks.mjs', repository, hostId: 'h', masterAgentName: 'm', autoMerge: true, mergeMethod: 'merge',
    operatorAgent: { id: loopId, credentialFile }, workers: [profile] });
  await call(token(operator.id), 'POST', 'operator-agents', { id: loopId, displayName: 'Loop', capabilities: [], scope: { repositories: [repository], workItems: ['*'] }, token: agentToken, reason: 'the loop applies its decisions' });
});
after(async () => { await close?.(); });

test('integration:hold-lifts-when-named-fix-served e2e:hold-lifts-when-named-fix-served — a hold naming a fix lifts once the fix\'s merge is served, not before', async () => {
  const criteria = [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }];
  const file = (title: string) => call(token(operator.id), 'POST', 'work', { why: 'w', simplest: 's', title, type: 'chore', description: 'A fixture item', criteria, policy: { checks: ['test'], review: true } }) as Promise<Work>;
  // The fix, built and submitted by a worker; the test items that wait on it.
  const fix = await lifecycle(engine, operator, { type: 'bug', title: 'Hotfix: the trial step stays open', criteria },
    { claim: worker, workspace: { host: 'test', path: '/tmp/named-fix-hold', branch: 'mainworks/named-fix-1' }, submit: { pr: 1 } });
  const waiters = [await file('Test item one'), await file('Test item two')];
  for (const item of waiters) await lead('release', item.key, 'Ready to build');

  // A hold naming the fix records it as the condition; the owner's words stay its reason.
  const held = await lead('hold', waiters[0]!.key, `Waits for ${fix.key} to go live`);
  assert.deepEqual(held.holdUntil, { kind: 'item', key: fix.key });
  assert.equal(held.holdReason, `Waits for ${fix.key} to go live`);
  assert.deepEqual((await lead('hold', waiters[1]!.key, '--until-item', fix.key, 'Needs the fix')).holdUntil, { kind: 'item', key: fix.key });

  const base = git(checkout, 'rev-parse', 'HEAD');
  let served = base;
  const effects = loopEffects({
    snapshot: async () => ({ work: (await call(token(coordinator.id), 'GET', 'work-snapshot')).work as Work[], now: new Date().toISOString() }),
    release: (work, reason) => call(agentToken, 'POST', `work/${work.id}/ready`, { expectedRevision: work.revision, reason, by: 'loop' }),
    // GY-5021: the loop's checkout first, then the checkout that built the served commit.
    deployed: sha => commitServed(sha, served, [gitRunnerFor(checkout), gitRunnerFor(serving)]),
  });
  // The deploy's own clone of origin, where the served build is checked out.
  const serving = join(await realpath(await temporaryDirectory('named-fix-hold-serving')), 'serving');
  execFileSync('git', ['clone', '-q', origin, serving]);
  const state = emptyDaemonState(config);
  const heldKeys = async () => (await Promise.all(waiters.map(item => reload(item.id)))).filter(item => item.hold).map(item => item.key);

  // AC-2: the fix is unmerged — both stay held.
  await runCycle(config, state, effects);
  assert.deepEqual(await heldKeys(), waiters.map(item => item.key));

  // The fix merges on main through the merge writer's ledger, but production still serves the base.
  git(checkout, 'checkout', '-q', '-b', 'mainworks/named-fix-1');
  await writeFile(join(checkout, 'fix.txt'), 'fix\n'); git(checkout, 'add', '-A'); git(checkout, 'commit', '-q', '-m', 'the fix');
  git(checkout, 'checkout', '-q', 'main'); git(checkout, 'merge', '-q', '--no-ff', '-m', `Merge ${fix.key}`, 'mainworks/named-fix-1');
  const mergeSha = git(checkout, 'rev-parse', 'HEAD');
  const head = 'a'.repeat(40), approvedBase = 'b'.repeat(40);
  let delivered = await engine.observe(fix.id, (await engine.store.workItem(fix.id))!.revision,
    itemObservation(fix, head, approvedBase, { reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED', body: 'Approved.' }] }));
  delivered = await deliverThroughLedger(engine, delivered.id, mergeSha);
  assert.equal(delivered.stage, 'done'); assert.equal(delivered.delivery?.mergeSha, mergeSha);

  // AC-2: merged but not yet served — both stay held.
  await runCycle(config, state, effects);
  assert.deepEqual(await heldKeys(), waiters.map(item => item.key));

  // AC-2: a served commit no checkout holds — the loop notes it once per item and revision and keeps both held.
  served = 'c'.repeat(40);
  await runCycle(config, state, effects); await runCycle(config, state, effects);
  assert.deepEqual(await heldKeys(), waiters.map(item => item.key));
  for (const item of waiters) {
    const notes = Object.entries(state.actions).filter(([key]) => key.startsWith(`hold-check:${item.id}:`));
    assert.equal(notes.length, 1, `one note for ${item.key}`);
    assert.match(notes[0]![1].detail ?? '', new RegExp(`${item.key}.*${mergeSha.slice(0, 12)}.*${served.slice(0, 12)}.*(bad object|Not a valid|not a valid)`, 's'));
  }

  // AC-1: a later merge, not the fix's own, is served, and only the deploy's clone holds it — the next reconcile lifts both, naming the fix and the served commit.
  git(checkout, 'push', '-q', 'origin', 'main');
  git(serving, 'fetch', '-q', 'origin'); git(serving, 'checkout', '-q', '-b', 'later', 'origin/main');
  await writeFile(join(serving, 'later.txt'), 'later\n'); git(serving, 'add', '-A'); git(serving, 'commit', '-q', '-m', 'later');
  git(serving, 'checkout', '-q', '--detach', 'origin/main'); git(serving, 'merge', '-q', '--no-ff', '-m', 'Merge a later item', 'later');
  served = git(serving, 'rev-parse', 'HEAD');
  assert.throws(() => git(checkout, 'cat-file', '-e', `${served}^{commit}`), 'the loop\'s checkout lacks the served commit');
  assert.notEqual(served, mergeSha);
  await runCycle(config, state, effects);
  assert.deepEqual(await heldKeys(), []);
  for (const item of waiters) {
    const released = await reload(item.id);
    assert.equal(released.releasedBy, 'loop'); assert.equal(released.holdUntil, undefined);
    assert.match(released.releaseReason!, new RegExp(`Hold cleared: ${fix.key}'s merge ${mergeSha.slice(0, 12)} is in the served commit ${served.slice(0, 12)}`));
  }
  assert.ok(Object.values(state.actions).some(action => new RegExp(`Released ${waiters[0]!.key}: .*${fix.key}.*${served.slice(0, 12)}`).test(action.detail ?? '')), 'the loop\'s history names the fix and the served commit');

  // A hold naming no item stays a plain hold.
  const plain = await lead('hold', waiters[0]!.key, 'An outage blocks every attempt');
  assert.equal(plain.holdUntil, undefined);
});

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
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

// GY-4917: `lead hold` takes --until-item, --until-deployed or --until; the loop releases a typed hold
// once its condition holds, plain holds stay put, and a plain hold older than 24h raises the stall alarm.
const repository = 'owner/typed-hold';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const credentials = [operator, coordinator].map(principal => ({ ...principal, token: `typed-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
const loopId = 'typed-hold-operator';
let engine: Engine, close: (() => Promise<void>) | undefined, url: string, checkout: string, config: MasterConfig, agentToken: string;

const call = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
  apiOk(url, bearer, path, { method, body, headers: path === 'work-snapshot' ? { [coordinationViewHeader]: 'coordination' } : {} as Record<string, string> });
const reload = async (id: string): Promise<Work> => call(token(operator.id), 'GET', `work/${id}`);
/** The real `mainworks lead` subcommand, authenticated as the loop's operator-agent identity. */
const lead = (id: string, ...args: string[]) => runAutonomyCommand(checkout, config, id, args, {
  coordinator: path => call(token(coordinator.id), 'GET', path), readSecret: async () => '', agents: () => [], daemonLock: async () => null });

useTestStore('typed-hold-auto-release', { leaseSeconds: 300, repository }, async ctx => {
  const root = await realpath(await temporaryDirectory('typed-hold-auto-release'));
  ({ root: checkout } = await gitRepo({ root: join(root, 'checkout'), files: { 'README.md': '# Fixture\n' }, origin: true }));
  ({ engine } = ctx); engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  const secrets = await realpath(await temporaryDirectory('typed-hold-secrets'));
  agentToken = `loop-agent-${randomUUID()}`; const credentialFile = join(secrets, 'operator.token');
  await mkdir(secrets, { recursive: true }); await writeFile(credentialFile, agentToken); await chmod(credentialFile, 0o600);
  const profile = { name: 'one', principal: 'worker-one', agentName: 'agent-one', mode: 'launch', kind: 'claude', credentialFile: '/srv/one.token', agentArgs: [], approvals: 'auto', environment: {} } as WorkerProfile;
  ({ url, close } = await listen(server(engine, credentials)));
  config = loopConfig({ url, credentialFile: '/outside/c.token', cliPath: '/outside/mainworks.mjs', repository, hostId: 'h', masterAgentName: 'm', autoMerge: true, mergeMethod: 'merge',
    operatorAgent: { id: loopId, credentialFile }, workers: [profile] });
  await call(token(operator.id), 'POST', 'operator-agents', { id: loopId, displayName: 'Loop', capabilities: [], scope: { repositories: [repository], workItems: ['*'] }, token: agentToken, reason: 'the loop applies its decisions' });
});
after(async () => { await close?.(); });

test('integration:typed-hold-auto-release e2e:typed-hold-auto-release — typed holds are stored and released by the loop once their condition holds; plain holds stay and alarm after 24h', async () => {
  const file = (title: string) => call(token(operator.id), 'POST', 'work', { why: 'w', simplest: 's', title, type: 'chore', description: 'A fixture item',
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:typed-hold-auto-release', 'e2e:fixture'] }], policy: { checks: ['test'], review: true } }) as Promise<Work>;
  const dependency = await file('The item another waits on');
  const onItem = await file('Waits on an item'), onDeploy = await file('Waits on a deploy'), onTime = await file('Waits on a time'), plain = await file('Held by hand');
  for (const item of [onItem, onDeploy, onTime, plain]) await lead('release', item.key, 'Ready to build');

  // The commit to wait on, and the one the deploy serves before it lands.
  const before = git(checkout, 'rev-parse', 'HEAD');
  await writeFile(join(checkout, 'fix.txt'), 'fix\n'); git(checkout, 'add', '-A'); git(checkout, 'commit', '-q', '-m', 'the fix');
  const fix = git(checkout, 'rev-parse', 'HEAD');
  const at = new Date(Date.now() + 3_600_000).toISOString();

  // AC-1: each flag is stored as a structured holdUntil; a plain hold keeps only its reason.
  const heldOnItem = await lead('hold', onItem.key, '--until-item', dependency.key, 'Needs', 'the', 'dependency');
  assert.deepEqual(heldOnItem.holdUntil, { kind: 'item', key: dependency.key }); assert.equal(heldOnItem.holdReason, 'Needs the dependency');
  assert.deepEqual((await lead('hold', onDeploy.key, 'Needs the fix live', '--until-deployed', fix)).holdUntil, { kind: 'deployed', sha: fix });
  assert.deepEqual((await lead('hold', onTime.key, '--until', at, 'Wait an hour')).holdUntil, { kind: 'time', at });
  const heldPlain = await lead('hold', plain.key, 'An outage blocks every attempt');
  assert.equal(heldPlain.hold, true); assert.equal(heldPlain.holdUntil, undefined); assert.equal(heldPlain.holdReason, 'An outage blocks every attempt');
  assert.ok(Date.parse(heldPlain.heldAt!), 'the hold records when it was placed');
  // Refusals: an unknown item, a malformed time, and two conditions at once.
  await assert.rejects(lead('hold', plain.key, '--until-item', 'GY-999999', 'nope'), /Unknown work item GY-999999/);
  const spare = await file('Refused holds'); await lead('release', spare.key, 'Ready');
  await assert.rejects(lead('hold', spare.key, '--until', 'tomorrow', 'nope'), /datetime|Invalid/i);
  await assert.rejects(lead('hold', spare.key, '--until', at, '--until-deployed', fix, 'nope'), /one release condition/);
  assert.equal((await reload(spare.id)).hold, undefined, 'a refused hold writes nothing');

  // The loop, releasing with its operator-agent identity as production does.
  let clock = Date.now(), served = before;
  const effects = loopEffects({
    snapshot: async () => { const snapshot = await call(token(coordinator.id), 'GET', 'work-snapshot'); return { work: snapshot.work as Work[], now: new Date(clock).toISOString() }; },
    release: (work, reason) => call(agentToken, 'POST', `work/${work.id}/ready`, { expectedRevision: work.revision, reason, by: 'loop' }),
    deployed: sha => commitServed(sha, served, [gitRunnerFor(checkout)]),
  });
  const state = emptyDaemonState(config);
  const heldKeys = async () => (await Promise.all([onItem, onDeploy, onTime, plain].map(item => reload(item.id)))).filter(item => item.hold).map(item => item.key);

  // AC-2: nothing is released while no condition holds.
  await runCycle(config, state, effects);
  assert.deepEqual(await heldKeys(), [onItem.key, onDeploy.key, onTime.key, plain.key]);

  // The dependency is done: only its waiter is released, by the loop, naming why.
  await call(agentToken, 'POST', `work/${dependency.id}/close`, { reason: 'Not needed any more' });
  await runCycle(config, state, effects);
  const released = await reload(onItem.id);
  assert.equal(released.hold, undefined); assert.equal(released.holdUntil, undefined); assert.equal(released.releasedBy, 'loop');
  assert.match(released.releaseReason!, new RegExp(`Hold cleared: ${dependency.key} is done`));
  assert.deepEqual(await heldKeys(), [onDeploy.key, onTime.key, plain.key]);

  // A descendant of the fix is served: the deploy waiter is released.
  await writeFile(join(checkout, 'later.txt'), 'later\n'); git(checkout, 'add', '-A'); git(checkout, 'commit', '-q', '-m', 'later');
  served = git(checkout, 'rev-parse', 'HEAD');
  await runCycle(config, state, effects);
  assert.match((await reload(onDeploy.id)).releaseReason!, /Hold cleared: .* is deployed/);
  assert.deepEqual(await heldKeys(), [onTime.key, plain.key]);

  // The instant passes: the time waiter is released. A plain hold under 24h raises no alarm.
  clock = Date.parse(at) + 1000;
  await runCycle(config, state, effects);
  assert.match((await reload(onTime.id)).releaseReason!, /Hold cleared: .* has passed/);
  assert.deepEqual(await heldKeys(), [plain.key], 'a plain hold is never released by the loop');
  assert.doesNotMatch(state.actions['stall-alarm']?.detail ?? '', /no release condition/);

  // Past 24h the plain hold raises the stall alarm, naming it; releasing it clears the alarm.
  clock = Date.parse(heldPlain.heldAt!) + 25 * 3_600_000;
  await runCycle(config, state, effects);
  assert.match(state.actions['stall-alarm']?.detail ?? '', new RegExp(`1 held item\\(s\\) with no release condition for over 24h: ${plain.key}\\.`));
  assert.equal((await reload(plain.id)).hold, true);
  await lead('release', plain.key, 'The outage is over');
  await runCycle(config, state, effects);
  assert.doesNotMatch(state.actions['stall-alarm']?.detail ?? '', /no release condition/);
});

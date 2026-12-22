import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { Store } from '../src/store.js';
import { runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { WorkerRun } from '../src/master/dispatch.js';
import { type MasterConfig, type WorkerProfile } from '../src/master/profiles.js';
import type { Principal, Work } from '../src/model.js';
import { api, apiOk } from './helpers/api.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';

// GY-5621: one deterministic reservation refusal burned 89 attempts on GY-5600 and 63 on GY-5609 in
// six hours. Three attempts in a row that end before their session starts, with the same refusal,
// stop the relaunch: the item is blocked on that refusal verbatim and the Lead is woken once. Driven
// through the loop's own cycle against a real control plane: each launch claims and releases the
// item with its refusal over the API, as the worker launcher does.

const proof = 'e2e:launch-refusal-stops-relaunch';
const repository = 'owner/launch-refusal';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `refusal-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
const refusal = 'Reserving mainworks/gy-5600-1 or releasing an earlier attempt\'s hold on it failed: {"error":"Invalid input","issues":[{"code":"custom","path":["branch"],"message":"Invalid Mainworks branch name"}]}';

let store: Store, url: string;
const ok = (bearer: string, path: string, body: unknown = {}) => apiOk(url, bearer, path, { body });
const snapshot = () => api(url, token(coordinator.id), 'work-snapshot', { headers: { 'X-Mainworks-View': 'coordination' } }).then(result => result.body as { work: Work[]; now: string });
const reload = async (id: string) => (await snapshot()).work.find(item => item.id === id)!;

useTestStore('launch-refusal-stops-relaunch', { leaseSeconds: 7200, repository, credentials }, ctx => { ({ store, url } = ctx); });

const criteria = [{ id: 'AC-1', text: 'Works', proofs: ['unit:works', proof] }];
async function filed(title: string) {
  const item = await ok(token(operator.id), 'work', { title, why: 'w', simplest: 's', type: 'chore', priority: 1, criteria, policy: { checks: ['test'], review: true } }) as Work;
  await ok(token(operator.id), `work/${item.id}/ready`);
  return item;
}

const profile = { name: 'w1', principal: worker.id, agentName: 'agent-w1', mode: 'launch', kind: 'claude', credentialFile: '/outside/w1.token', agentArgs: [], environment: {} } as unknown as WorkerProfile;

/**
 * The loop over this control plane. Each launch claims the item and releases it with the refusal
 * `refusals` gives for that launch, as the worker launcher does, then fails; a launch `started` names
 * first records its session through the loop's own onRun, as a runtime that started does.
 */
async function world(refusals: (launch: number) => string, started: (launch: number) => boolean = () => false) {
  const config: MasterConfig = loopConfig({ credentialFile: join(await temporaryDirectory('launch-refusal'), 'coordinator.token'), cliPath: '/bin/mainworks', repository, hostId: 'refusal-host', masterAgentName: 'master', workers: [profile] });
  const state = emptyDaemonState(config);
  const host = { cliCommit: 'a'.repeat(40) };
  const launches: number[] = [], prompts: string[] = [];
  const effects = loopEffects({
    snapshot, credentials: async () => ({ w1: { available: true, reason: null } }),
    herdr: undefined, agents: () => [{ name: 'master', pane_id: 'pM', agent_status: 'working' }],
    recordSession: (work, handle) => ok(token(coordinator.id), `work/${work.id}/session`, handle),
    dispatch: async (item, _profile, _agents, _snapshot, options) => {
      const launch = launches.push(Date.now());
      const claimed = await ok(token(worker.id), `work/${item.id}/claim`) as Work;
      if (started(launch)) await (options as { onRun: (run: WorkerRun) => Promise<unknown> }).onRun({ epoch: claimed.epoch, run: `run-${launch}`, runtime: 'claude', account: null, outcome: null, runtimeStartedAt: new Date().toISOString() });
      const cause = refusals(launch);
      await ok(token(worker.id), `work/${item.id}/release`, { epoch: claimed.epoch, failure: { message: cause } });
      throw new Error(`Git worktree creation failed: ${cause}`);
    },
    environmentReadings: async () => ({ slotsFree: true, cliCommit: host.cliCommit, serverCommit: host.cliCommit, writable: () => true }),
    unblock: (work, reason) => ok(token(operator.id), `work/${work.id}/unblock`, { expectedRevision: work.revision, reason }),
    masterSession: {
      wake: async (_target, text) => { prompts.push(text); },
      launch: async text => { prompts.push(text); return { agentName: 'master', pane: 'pM', runtime: 'codex', account: 'account', session: 'registered-master' }; },
    },
  });
  const cycle = async (times = 1) => { for (let i = 0; i < times; i++) { state.launchBackoff = {}; await runCycle(config, state, effects, Date.now, undefined, () => {}); } };
  return { cycle, launches, prompts, host };
}
const wakesFor = (prompts: string[], item: Work) => prompts.filter(prompt => prompt.includes(`${item.key}: ${refusal}`));

test(`${proof} — three attempts ending before their session with the same refusal stop the relaunch, block the item on it verbatim and wake the Lead once; unblock, new requirements, a rework or a new release let it launch again`, async () => {
  await store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');
  const item = await filed('Refused at reservation');
  const { cycle, launches, prompts, host } = await world(() => refusal);
  await cycle(2);
  assert.equal(launches.length, 2);
  assert.equal((await reload(item.id)).blocker, null, 'two equal refusals do not stop it');
  assert.equal(wakesFor(prompts, item).length, 0, 'nor wake the Lead');
  await cycle();
  assert.equal(launches.length, 3);
  const blocked = await reload(item.id);
  assert.equal(blocked.blocker, refusal, 'the third records the refusal verbatim as the blocker');
  assert.ok(blocked.blockedAt);
  await cycle(3);
  assert.equal(launches.length, 3, 'no further attempt is launched');
  assert.equal(wakesFor(prompts, item).length, 1, `the Lead is woken once naming the item and the refusal: ${JSON.stringify(prompts)}`);

  // Unblock: it launches again.
  await ok(token(operator.id), `work/${item.id}/unblock`, { reason: 'repaired the branch name' });
  await cycle();
  assert.equal(launches.length, 4, 'an unblock lets it launch again');

  // A requirements revision: it launches again.
  assert.equal((await reload(item.id)).blocker, refusal, 'the same refusal again holds it');
  const revisable = await reload(item.id);
  await ok(token(operator.id), `work/${item.id}/requirements`, { why: 'w', simplest: 's', expectedPolicyRevision: revisable.policyRevision, reason: 'narrowed', criteria, dependencies: [], exclusiveResources: [] });
  assert.equal((await reload(item.id)).blocker, null, 'new requirements clear the refusal');
  await cycle();
  assert.equal(launches.length, 5, 'new requirements let it launch again');

  // A rework decision: it launches again.
  assert.equal((await reload(item.id)).blocker, refusal);
  await ok(token(operator.id), `work/${item.id}/rework`, { reason: 'take another approach', previousWorkerStopped: true });
  assert.equal((await reload(item.id)).blocker, null, 'a rework decision clears the refusal');
  await cycle();
  assert.equal(launches.length, 6, 'a rework decision lets it launch again');

  // A new release: the loop clears the refusal itself, and it launches again.
  assert.equal((await reload(item.id)).blocker, refusal);
  await cycle();
  assert.equal(launches.length, 6, 'held under the release it was refused on');
  host.cliCommit = 'b'.repeat(40);
  await cycle(2);
  assert.equal(launches.length, 7, 'a new release lets it launch again');
});

test(`${proof} — attempts that end with different refusals, or that start a session, never stop the relaunch`, async () => {
  await store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');
  const differing = await filed('Different refusals');
  const varied = await world(launch => launch % 2 ? refusal : 'Worker launch failed: the sandbox write probe was refused');
  await varied.cycle(5);
  assert.equal(varied.launches.length, 5, 'every cycle launches it again');
  assert.equal((await reload(differing.id)).blocker, null, 'different refusals never block');
  assert.equal(wakesFor(varied.prompts, differing).length, 0);

  await store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');
  const starting = await filed('A session started');
  const started = await world(() => refusal, launch => launch === 2);
  await started.cycle(4);
  assert.equal(started.launches.length, 4, 'an attempt whose session started breaks the run');
  assert.equal((await reload(starting.id)).blocker, null);
  await started.cycle();
  assert.equal((await reload(starting.id)).blocker, refusal, 'three unstarted refusals after it block');
});

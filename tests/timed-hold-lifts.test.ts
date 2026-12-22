import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Store } from '../src/store.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { masterGuide } from '../src/master/guide.js';
import type { MasterConfig, WorkerProfile } from '../src/master/profiles.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { runAutonomyCommand } from '../src/master/autonomy.js';
import type { Principal, Work } from '../src/model.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';

// GY-5108: GY-4772 sat ready and undispatched for 22 hours because its hold named a resume time only
// in its reason. A hold with a resume time is placed with `lead hold GY-N --until ISO REASON`: the loop
// lifts it once that instant passes and dispatches the item on that pass. A hold with no condition
// older than 12 hours is one attention line in `lead status`, naming the item and the reason.
const repository = 'owner/timed-hold';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const builder: Principal = { id: 'builder', role: 'worker' };
const credentials = [operator, coordinator, builder].map(principal => ({ ...principal, token: `timed-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
const loopId = 'timed-hold-operator';
let engine: Engine, store: Store, close: (() => Promise<void>) | undefined, url: string, checkout: string, config: MasterConfig, agentToken: string;

/** One control-plane request; the loop's own reads ask for the coordination view, as the loop does. */
const call = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
  apiOk(url, bearer, path, { method, body, headers: path === 'work-snapshot' ? { [coordinationViewHeader]: 'coordination' } : {} as Record<string, string> });
const reload = async (id: string): Promise<Work> => call(token(operator.id), 'GET', `work/${id}`);
/** The real `mainworks lead` subcommand, authenticated as the loop's operator-agent identity. */
const lead = (id: string, ...args: string[]) => runAutonomyCommand(checkout, config, id, args, {
  coordinator: path => call(token(coordinator.id), 'GET', path), readSecret: async () => '', agents: () => [], daemonLock: async () => null });
const file = (title: string) => call(token(operator.id), 'POST', 'work', { why: 'w', simplest: 's', title, type: 'chore', description: 'A fixture item',
  criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:timed-hold-lifts', 'e2e:fixture'] }], policy: { checks: ['test'], review: true } }) as Promise<Work>;

useTestStore('timed-hold-lifts', { leaseSeconds: 300, repository }, async ctx => {
  const root = await realpath(await temporaryDirectory('timed-hold-lifts'));
  ({ root: checkout } = await gitRepo({ root: join(root, 'checkout'), files: { 'README.md': '# Fixture\n' } }));
  ({ store, engine } = ctx); engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  const secrets = await realpath(await temporaryDirectory('timed-hold-secrets'));
  agentToken = `loop-agent-${randomUUID()}`; const credentialFile = join(secrets, 'operator.token');
  await mkdir(secrets, { recursive: true }); await writeFile(credentialFile, agentToken); await chmod(credentialFile, 0o600);
  const profile = { name: 'one', principal: builder.id, agentName: 'agent-one', mode: 'launch', kind: 'claude', credentialFile: '/srv/one.token', agentArgs: [], approvals: 'auto', environment: {} } as WorkerProfile;
  ({ url, close } = await listen(server(engine, credentials)));
  config = loopConfig({ url, credentialFile: '/outside/c.token', cliPath: '/outside/mainworks.mjs', repository, hostId: 'h', masterAgentName: 'm', autoMerge: true, mergeMethod: 'merge',
    operatorAgent: { id: loopId, credentialFile }, workers: [profile] });
  await call(token(operator.id), 'POST', 'operator-agents', { id: loopId, displayName: 'Loop', capabilities: [], scope: { repositories: [repository], workItems: ['*'] }, token: agentToken, reason: 'the loop applies its decisions' });
});
after(async () => { await close?.(); });

/** The real `lead status` page over the control plane, its clock set by the snapshot's `now`, as the page reads it. */
async function leadStatus(now: Date) {
  return masterStatusReport(checkout, config, async path => {
    const body = await apiOk(url, token(coordinator.id), path);
    return path.startsWith('work-snapshot') ? { ...body, now: now.toISOString() } : body;
  }, async () => { throw new Error('no git in the fixture'); });
}

test('unit:timed-hold-lifts — the loop lifts a hold once its time has passed and dispatches the item on that pass; until then the hold keeps the item out of dispatch', async () => {
  const reason = 'Its only proof is the next diagnostics run; nothing can be built before then';
  const overdue = await file('Waited for a run that is over'), waiting = await file('Waits for the next diagnostics run');
  await lead('release', overdue.key, 'Ready to build'); await lead('release', waiting.key, 'Ready to build');
  // One time has passed, as GY-4772's had after its diagnostics run; the other is still two minutes away.
  const past = new Date(Date.now() - 60_000).toISOString(), at = new Date(Date.now() + 120_000).toISOString();
  assert.deepEqual((await lead('hold', overdue.key, '--until', past, reason)).holdUntil, { kind: 'time', at: past });
  const held = await lead('hold', waiting.key, '--until', at, reason);
  assert.deepEqual(held.holdUntil, { kind: 'time', at }); assert.equal(held.holdReason, reason);
  // The master is told to name the instant, never to leave it in the reason.
  assert.match(masterGuide, /lead hold GY-N --until ISO REASON`/);

  // The loop, as production runs it: the snapshot's clock is its clock, a release is the loop's own
  // write under its operator-agent identity, and a dispatch claims the item for its worker.
  let clock = Date.now();
  const dispatched: string[] = [];
  const effects = loopEffects({
    snapshot: async () => { const snapshot = await call(token(coordinator.id), 'GET', 'work-snapshot'); return { work: snapshot.work as Work[], now: new Date(clock).toISOString() }; },
    release: (work, why) => call(agentToken, 'POST', `work/${work.id}/ready`, { expectedRevision: work.revision, reason: why, by: 'loop' }),
    dispatch: async (target, chosen) => {
      const claimed = await call(token(builder.id), 'POST', `work/${target.id}/claim`, {}) as Work;
      dispatched.push(`${target.key}@${chosen.name}`);
      return { pane: `pane-${target.key}`, epoch: claimed.epoch };
    },
  });
  const state = emptyDaemonState(config);

  // One pass: the hold whose time passed is lifted by the loop and its item dispatched; the other hold stands.
  await runCycle(config, state, effects);
  assert.deepEqual(dispatched, [`${overdue.key}@one`], 'the item is dispatched on the pass that lifted the hold');
  const released = await reload(overdue.id);
  assert.equal(released.hold, undefined); assert.equal(released.holdUntil, undefined); assert.equal(released.heldAt, undefined);
  assert.equal(released.releasedBy, 'loop'); assert.match(released.releaseReason!, new RegExp(`Hold cleared: ${past} has passed`));
  assert.equal(released.lease?.owner, builder.id, 'the worker claimed it'); assert.equal(released.stage, 'build');
  const release = Object.entries(state.actions).find(([key]) => key.startsWith(`hold-release:${overdue.id}:`))?.[1];
  assert.equal(release?.state, 'done'); assert.match(release?.detail ?? '', new RegExp(`Released ${overdue.key}: Hold cleared: ${past} has passed`));
  const stillHeld = await reload(waiting.id);
  assert.equal(stillHeld.hold, true); assert.deepEqual(stillHeld.holdUntil, { kind: 'time', at });
  assert.equal(stillHeld.releasedBy, loopId, 'the Lead released it; the loop has not touched it');
  assert.ok(!Object.keys(state.actions).some(key => key.startsWith(`hold-release:${waiting.id}:`)), 'no release is recorded for it');

  // The loop's clock passes the second instant: that hold is lifted the same way, on that pass.
  clock = Date.parse(at) + 1000;
  await runCycle(config, state, effects);
  assert.deepEqual(dispatched, [`${overdue.key}@one`, `${waiting.key}@one`]);
  const lifted = await reload(waiting.id);
  assert.equal(lifted.hold, undefined); assert.equal(lifted.releasedBy, 'loop');
  assert.match(lifted.releaseReason!, new RegExp(`Hold cleared: ${at} has passed`)); assert.equal(lifted.lease?.owner, builder.id);

  // The next pass, at the worker's own clock: a live lease keeps each item with its worker, so neither is dispatched again.
  clock = Date.now();
  await runCycle(config, state, effects);
  assert.deepEqual(dispatched, [`${overdue.key}@one`, `${waiting.key}@one`]);
  assert.equal((await reload(waiting.id)).lease?.owner, builder.id);
});

test('unit:timed-hold-lifts — a hold with no condition older than 12 hours raises one attention line in lead status naming the item and its reason; a younger one, a conditioned one and a released one raise none, and a hold that recorded no time of its own counts from its stage entry', async () => {
  const reason = 'An outage blocks every attempt';
  const plain = await file('Held by hand'), conditioned = await file('Waits for a deploy');
  await lead('release', plain.key, 'Ready to build'); await lead('release', conditioned.key, 'Ready to build');
  const plainHeld = await lead('hold', plain.key, reason);
  const dayAfter = new Date(Date.parse(plainHeld.heldAt!) + 86_400_000).toISOString();
  assert.deepEqual((await lead('hold', conditioned.key, '--until', dayAfter, reason)).holdUntil, { kind: 'time', at: dayAfter });
  const { heldAt } = plainHeld;
  const hoursAfter = (at: string, hours: number) => new Date(Date.parse(at) + hours * 3_600_000);
  const subjects = [plain.key, conditioned.key];
  const lines = async (now: Date) => (await leadStatus(now)).attention.filter(line => subjects.includes(line.subject));

  // Under 12 hours, and at exactly 12 hours: no line.
  assert.deepEqual(await lines(hoursAfter(heldAt, 0)), [], 'a fresh plain hold raises nothing');
  assert.deepEqual(await lines(hoursAfter(heldAt, 11)), [], 'a plain hold under 12 hours raises nothing');
  assert.deepEqual(await lines(hoursAfter(heldAt, 12)), [], 'a plain hold at exactly 12 hours raises nothing');

  // Past 12 hours: exactly one line, naming the item, how long, and its reason. A hold with a
  // condition raises nothing, however old: the loop lifts that one itself.
  const raised = await lines(hoursAfter(heldAt, 13));
  assert.deepEqual(raised.map(line => line.subject), [plain.key], `one line, for the plain hold alone: ${JSON.stringify(raised)}`);
  assert.equal(raised[0]!.text, `${plain.key} has been held for 13h with no release condition: ${reason}`);
  assert.equal(raised[0]!.next, `Resume it with mainworks lead release ${plain.key} REASON; to keep waiting, release it, then mainworks lead hold ${plain.key} --until ISO REASON so the loop lifts it at that instant`);

  // Releasing it — the line's own next command — ends the line, at the same clock and later.
  await lead('release', plain.key, 'The outage is over');
  assert.deepEqual(await lines(hoursAfter(heldAt, 13)), [], 'a released hold raises nothing');
  assert.deepEqual(await lines(hoursAfter(heldAt, 14)), [], 'and stays gone');

  // A hold placed before holds recorded their own time (GY-4917) carries none: its age counts from its stage entry.
  const untimed = await file('Held before holds kept their time');
  await lead('release', untimed.key, 'Ready to build'); await lead('hold', untimed.key, reason);
  await store.pool.query(`UPDATE work_items SET document = document - 'heldAt' WHERE id = $1`, [untimed.id]);
  const { stageEnteredAt: entered } = await reload(untimed.id);
  assert.equal((await reload(untimed.id)).heldAt, undefined); assert.equal((await reload(untimed.id)).hold, true);
  subjects.push(untimed.key);
  assert.deepEqual(await lines(hoursAfter(entered, 12)), [], 'no line at 12 hours since its stage entry');
  const aged = await lines(hoursAfter(entered, 13));
  assert.deepEqual(aged.map(line => [line.subject, line.text]), [[untimed.key, `${untimed.key} has been held for 13h with no release condition: ${reason}`]]);
});

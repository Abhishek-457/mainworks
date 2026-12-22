import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runCycle } from '../src/daemon/cycle.js';
import { sessionName } from '../src/session-name.js';
import { closeStep } from '../src/daemon/cycle-close.js';
import { dispatchStep } from '../src/daemon/cycle-dispatch.js';
import { masterSession } from '../src/daemon/cycle-master.js';
import type { DaemonAction, DaemonState } from '../src/daemon/state.js';
import type { WorkerProfile } from '../src/master/profiles.js';
import type { Work } from '../src/model/work.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5080: the close, dispatch and Lead-session steps left src/daemon/cycle.ts for cycle-close.ts,
// cycle-dispatch.ts and cycle-master.ts, beside the merge writer and batch gate; the cycle keeps the
// pass ordering only, and one cycle still closes, dispatches and tends the Lead exactly as before.

const source = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');
const lines = (text: string) => text.split('\n').length - (text.endsWith('\n') ? 1 : 0);

test('unit:daemon-cycle-split — cycle.ts keeps only the pass ordering under 500 lines: closeStep, dispatchStep and the Lead session are declared in cycle-close.ts, cycle-dispatch.ts and cycle-master.ts', () => {
  const cycle = source('src/daemon/cycle.ts');
  assert.ok(lines(cycle) < 500, `src/daemon/cycle.ts is ${lines(cycle)} lines`);
  for (const [path, step, exported] of [['src/daemon/cycle-close.ts', 'closeStep', closeStep], ['src/daemon/cycle-dispatch.ts', 'dispatchStep', dispatchStep], ['src/daemon/cycle-master.ts', 'masterSession', masterSession]] as const) {
    assert.match(source(path), new RegExp(`^export async function ${step}\\(`, 'm'), `${path} declares ${step}`);
    assert.equal(typeof exported, 'function', `${step} is exported from ${path}`);
  }
  // The pass ordering stays: the close and dispatch steps are called from the cycle, and nothing of their bodies or the Lead session's remains there.
  assert.match(cycle, /await step\('close', \(\) => closeStep\(cycle\)\)/);
  assert.match(cycle, /await step\('dispatch', \(\) => dispatchStep\(cycle\)\)/);
  assert.doesNotMatch(cycle, /\bfunction\s+(?:closeStep|dispatchStep|masterSession)\b/, 'no step body is declared in cycle.ts');
  assert.doesNotMatch(cycle, /masterSession/, 'the Lead session runs inside the dispatch step, not from the cycle');
  // Zero unmigrated helpers and call sites across the whole scope: every helper the three steps own, and every effect only a step calls, is gone from cycle.ts.
  const owned = ['submitMasterLaunch', 'collectMasterCauses', 'dispatchWrites', 'releasableBacklog', 'failCanary', 'activeMergeEntries', 'recordAction', 'tryNote', 'closePane', 'isControlPlaneUnreachable', 'recordSessionPatch', 'sessionEpoch', 'masterKey'];
  const left = owned.filter(name => new RegExp(`\\b${name}\\b`).test(cycle));
  assert.deepEqual(left, [], `helpers still named in cycle.ts: ${left.join(', ')}`);
  const stepEffects = ['closeSession', 'endSilentLaunch', 'endAttemptBound', 'reclaimLease', 'removeWorktree', 'releaseRegistrySession', 'masterSession', 'personalMasterSession', 'dispatch', 'resubmit', 'askHumanProof', 'dispatchTick', 'release', 'rework'];
  const called = stepEffects.filter(name => new RegExp(`\\beffects\\.${name}\\b`).test(cycle));
  assert.deepEqual(called, [], `step effects still called from cycle.ts: ${called.join(', ')}`);
});

const start = Date.parse('2030-04-01T00:00:00Z');
const iso = (at: number) => new Date(at).toISOString();
const worker = { name: 'w1', principal: 'w1-principal', agentName: 'agent-w1', mode: 'launch', kind: 'claude', credentialFile: '/outside/w1.token', agentArgs: [], environment: {} } as unknown as WorkerProfile;
const gates = (passed: string[]) => ['ready', 'build', 'review', 'test', 'merge'].map(name => ({ name, passed: passed.includes(name), reasons: passed.includes(name) ? [] : [`${name} refused`] }));
const item = (fields: Record<string, unknown>) => workFixture({ priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }],
  createdAt: iso(start), updatedAt: iso(start), stageEnteredAt: iso(start - 60_000), sessions: [], gates: gates(['ready']), ...fields });
/** An item Done with its worker session still open: the close step ends it. */
const delivered = () => item({ key: 'GY-3', title: 'Delivered', stage: 'done', epoch: 1,
  sessions: [{ id: 'w1-principal:1', kind: 'implementation', principal: 'w1-principal', epoch: 1, runtime: 'claude', host: 'machine-a', workspace: null, tab: null, pane: 'p3', agentName: 'agent-w1', role: null, head: null, attach: null, transcript: null, subject: 'GY-3: Delivered', startedAt: iso(start), updatedAt: iso(start), endedAt: null, state: 'running', outcome: null }] });
const steps = ['snapshot', 'close', 'dispatch', 'merge writer', 'persist'];
const done = (state: DaemonState, kind: DaemonAction['kind']) => Object.values(state.actions).filter(action => action.kind === kind && action.state === 'done').map(action => action.detail);

test('unit:daemon-cycle-split — one cycle closes the ended session, dispatches the claimable item and launches the absent Lead through the extracted steps; the next wakes the visible Lead on its heartbeat; a failed launch is recorded and retried, never thrown', async () => {
  const config = loopConfig({ cliPath: '/bin/mainworks', workers: [worker] });
  const work: Work[] = [item({ key: 'GY-1', title: 'Claimable' }), delivered()];
  const closed: string[] = [], dispatched: string[] = [], recorded: { key: string; id: string; state: string | undefined }[] = [], handovers: string[] = [], wakes: { target: string; text: string }[] = [], lines: string[] = [];
  let visible: { name: string; pane_id: string; agent_status: string }[] = [], launchError: Error | null = null, now = start, persisted: DaemonState | null = null;
  const effects = loopEffects({
    snapshot: async () => ({ work, now: iso(now) }),
    herdr: () => ({ agents: visible, available: true }),
    credentials: async () => ({ w1: { available: true, reason: null } }),
    closeSession: pane => { closed.push(pane); },
    recordSession: async (target, handle) => { recorded.push({ key: target.key, id: handle.id, state: handle.state }); },
    dispatch: async (target, profile) => { dispatched.push(`${target.key}:${profile.name}`); return { pane: 'p1', epoch: 1 }; },
    masterSession: {
      launch: async handover => { handovers.push(handover); if (launchError) throw launchError; return { agentName: config.masterAgentName, pane: 'pm', runtime: 'claude', account: null, session: null }; },
      wake: async (target, text) => { wakes.push({ target, text }); },
    },
    persist: async state => { persisted = structuredClone(state); },
  });
  const state = loopState(config);

  // Cycle 1: no Lead pane in Herdr, so the dispatch step's end launches it after the close and dispatch steps ran.
  const first = await runCycle(config, state, effects, () => now, undefined, line => lines.push(line));
  assert.deepEqual(first.metrics.steps, steps);
  assert.deepEqual(closed, ['p3'], 'the Done item\'s session pane is closed');
  assert.deepEqual(recorded.filter(entry => entry.key === 'GY-3'), [{ key: 'GY-3', id: 'w1-principal:1', state: 'finished' }], 'its handle is recorded finished');
  assert.deepEqual(dispatched, ['GY-1:w1'], 'the claimable item is dispatched to the free worker profile');
  assert.equal(handovers.length, 1, 'the absent Lead is launched once');
  assert.match(handovers[0]!, /- Your open items: GY-1: Claimable \[priority 1; ready;/);
  assert.doesNotMatch(handovers[0]!, /GY-3/, 'the Done item is not handed over');
  assert.equal(state.master.pane, 'pm');
  assert.equal(state.master.agentName, config.masterAgentName);
  assert.equal(state.master.startedAt, iso(start));
  assert.equal(state.actions['master:launch']?.state, 'done');
  assert.equal(state.actions['master:launch']?.detail, `Launched the master session ${config.masterAgentName} in pane pm`);
  assert.ok(done(state, 'close').some(detail => detail.startsWith('Closed w1-principal:1 (pane p3)')));
  assert.ok(done(state, 'dispatch').some(detail => detail.startsWith('Dispatched GY-1 to w1')));

  // Cycle 2, an hour on: the launched Lead is visible and idle, so it is woken on its heartbeat; the settled close and dispatch are not repeated.
  // (GY-5304: six hours on it would be past its rotation interval and relaunched instead; tests/lead-login-expired-relaunch-e2e.test.ts covers that.)
  visible = [{ name: config.masterAgentName, pane_id: 'pm', agent_status: 'idle' }];
  now = start + 3_600_000;
  const second = await runCycle(config, state, effects, () => now);
  assert.deepEqual(second.metrics.steps, steps);
  assert.deepEqual(wakes.map(wake => wake.target), ['pm']);
  assert.match(wakes[0]!.text, /^Mainworks coordinator heartbeat: open in-scope work remains\./);
  assert.equal(state.master.lastWake?.heartbeat, true);
  assert.equal(state.actions['master:wake']?.state, 'done');
  assert.equal(handovers.length, 1, 'the visible Lead is not relaunched');
  assert.deepEqual(closed, ['p3']);
  assert.deepEqual(dispatched, ['GY-1:w1']);
  const cursor = persisted as DaemonState | null;
  assert.equal(cursor?.cycle, 2, 'the cursor is persisted after each cycle');
  assert.equal(cursor?.master.lastWake?.heartbeat, true, 'the persisted cursor carries the wake');
  assert.equal(cursor?.actions['master:launch']?.state, 'done');

  // Cycle 3: the Lead pane is gone again and its launch fails: the failure is one recorded action, and the cycle still completes.
  visible = [];
  launchError = new Error('no account can run the master');
  now = start + 7 * 3_600_000;
  const third = await runCycle(config, state, effects, () => now);
  assert.deepEqual(third.metrics.steps, steps, 'a failed Lead launch fails no step');
  assert.equal(state.actions['master:launch']?.state, 'failed');
  assert.equal(state.actions['master:launch']?.detail, 'The master session could not be launched; the next cycle tries again: no account can run the master');
  assert.equal(state.cycle, 3);

  // Cycle 4: the launch works again and the new session replaces the recorded one.
  launchError = null;
  now = start + 8 * 3_600_000;
  await runCycle(config, state, effects, () => now);
  assert.equal(handovers.length, 3, 'the failed launch and its retry each reach the launch effect');
  assert.equal(state.actions['master:launch']?.state, 'done');
  assert.equal(state.master.pane, 'pm');
  assert.deepEqual(lines.filter(line => /step failed/.test(line)), [], 'no step failed in any cycle');
});

test('unit:daemon-cycle-split — each person\'s dispatch scope runs the extracted dispatch and Lead-session steps under its own master key and state', async () => {
  const config = loopConfig({ cliPath: '/bin/mainworks', workers: [worker], people: ['alice'] });
  const work: Work[] = [item({ key: 'GY-7', title: 'Alice\'s item', owner: 'alice' })];
  const handovers = new Map<string, string>(), woken: string[] = [], dispatched: string[] = [];
  let now = start;
  const effects = loopEffects({
    snapshot: async () => ({ work, now: iso(now) }),
    herdr: () => ({ agents: [{ name: config.masterAgentName, pane_id: 'p0', agent_status: 'idle' }, ...(handovers.size ? [{ name: sessionName(config.masterAgentName, 'alice'), pane_id: 'pane-alice', agent_status: 'idle' }] : [])], available: true }),
    credentials: async () => ({ w1: { available: true, reason: null } }),
    dispatch: async (target, profile) => { dispatched.push(`${target.key}:${profile.name}`); return { pane: 'p1', epoch: 1 }; },
    masterSession: { wake: async target => { woken.push(`install:${target}`); }, launch: async () => { assert.fail('the install Lead is visible and is not launched'); } },
    personalMasterSession: scope => ({
      launch: async handover => { handovers.set(scope.forPerson!, handover); return { agentName: scope.masterAgentName, pane: 'pane-alice', runtime: 'claude', account: null, session: null }; },
      wake: async target => { woken.push(target); },
    }),
  });
  const state = loopState(config);
  // GY-5304: under its rotation interval, so the install Lead is neither rotated nor, with no movable work, woken.
  state.master = { ...state.master, agentName: config.masterAgentName, pane: 'p0', startedAt: iso(start - 3_600_000) };

  await runCycle(config, state, effects, () => now);
  assert.deepEqual(dispatched, ['GY-7:w1'], 'alice\'s item is dispatched under her scope');
  assert.match(handovers.get('alice') ?? '', /- Your open items: GY-7: Alice's item \[priority 1; ready;/);
  assert.equal(state.personalMasters.alice?.pane, 'pane-alice');
  assert.equal(state.actions['master:launch:alice']?.state, 'done', 'the launch is recorded under her master key');
  assert.ok(!state.actions['master:launch'], 'the visible install Lead is not launched');
  assert.equal(state.master.pane, 'p0', 'her launch leaves the install Lead\'s state alone');

  now = start + 3_600_000;
  await runCycle(config, state, effects, () => now);
  assert.deepEqual(woken, ['pane-alice'], 'her visible Lead is woken on its heartbeat and the install Lead, with no movable work, is not');
  assert.equal(state.personalMasters.alice?.lastWake?.heartbeat, true);
  assert.equal(state.actions['master:wake:alice']?.state, 'done');
  assert.equal(handovers.size, 1, 'her visible Lead is not relaunched');
});

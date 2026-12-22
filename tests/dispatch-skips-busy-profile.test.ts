import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { DispatchReservedError } from '../src/master/dispatch-reservation.js';
import { clearRuns, endRun, liveRun, registerRun } from '../src/runner/registry.js';
import { daemonEffectsFixture, dispatchMasterConfig, dispatchWorkerProfile, dispatchWorkItem } from './helpers/dispatch-fixture.js';

// GY-5295: a launch profile whose agent name already runs a worker (a live run in this process,
// which the cycle's start-of-cycle inventory may not list yet) is skipped when the loop picks a
// profile, instead of being dispatched to, refused by dispatchWork and recorded as a failure.

const observedAt = '2030-01-01T12:00:00.000Z';
const profiles = ['first', 'second'].map(name => dispatchWorkerProfile(name, { principal: `principal-${name}`, agentName: `worker-${name}`, kind: 'claude', credentialFile: `/srv/credentials/${name}.token` }));
const item = dispatchWorkItem('GY-1', { id: 'work-GY-1', priority: 0, criteria: [{ id: 'AC-1', text: 'Specified work', proofs: ['e2e:fixture'] }], stage: 'build', createdAt: observedAt, updatedAt: observedAt });

function busy(agentName: string) {
  registerRun({ name: agentName, role: 'worker', work: 'GY-9', subject: 'running', run: {
    id: `run-${agentName}`, events: [], onEvent: () => () => {}, cancel: () => {}, result: async () => ({ ok: false as const, failure: { reason: 'no-payload' as const, detail: 'fixture' }, payloads: [] }),
  } as never });
}

function loop() {
  const config = dispatchMasterConfig({ credentialFile: '/srv/mainworks/coordinator.token', cliPath: '/srv/mainworks/bin/mainworks.mjs', hostId: 'host', workers: profiles });
  const state = emptyDaemonState(config), dispatched: string[] = [];
  const effects = daemonEffectsFixture({
    herdr: () => ({ agents: [], available: true }),
    snapshot: async () => ({ work: [item], now: observedAt }),
    // The production dispatch's own refusal (src/master/dispatch.ts): a profile whose agent name runs a worker.
    dispatch: async (_work, profile) => {
      if (liveRun(profile.agentName)) throw new DispatchReservedError('profile', profile.name, `Launch profile agent name ${profile.agentName} is already running a worker; pick another profile`);
      dispatched.push(profile.name);
      return {};
    },
  });
  const run = async () => { await runCycle(config, state, effects, () => Date.parse(observedAt)); };
  return { state, dispatched, run };
}

after(() => clearRuns());

test('integration:dispatch-skips-busy-profile — the loop launches on the free profile when the first runs a worker, and waits without a failure when all do', async () => {
  clearRuns();
  busy('worker-first');
  const one = loop();
  await one.run();
  for (let wait = 0; wait < 50 && !one.dispatched.length; wait++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(one.dispatched, ['second'], 'the item launches on the profile whose agent name runs no worker');
  const failed = Object.values(one.state.actions).filter(action => action.state === 'failed');
  assert.deepEqual(failed, [], 'no dispatch failure is recorded');

  busy('worker-second');
  const all = loop();
  await all.run();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(all.dispatched, [], 'with every profile busy nothing launches');
  assert.deepEqual(Object.values(all.state.actions).filter(action => action.state === 'failed'), [], 'and the loop waits without a failure line');

  endRun('worker-first', null as never);
  endRun('worker-second', null as never);
});

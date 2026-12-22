import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCycle } from '../src/daemon/cycle.js';
import { masterLaunchKey } from '../src/daemon/cycle-master.js';
import { herdrJson } from '../src/master/herdr.js';
import { loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';

const clock = Date.parse('2026-12-10T12:00:00Z');

/** Herdr's own refusal of the rename, as herdrJson builds it from Herdr's JSON answer. */
const nameTaken = (name: string) => herdrJson(['agent', 'rename', 'pNew', name], (async () => JSON.stringify({ error: { code: 'agent_name_taken', message: `agent name ${name} is already taken` } })) as never)
  .then(() => { throw new Error('herdrJson accepted a refusal'); }, (error: unknown) => Object.assign(error as Error, { account: 'a' }));

async function fixture(label: string, refusals: number) {
  const { config } = await loopConfigWithToken(label, { cliPath: '/bin/mainworks' });
  const name = config.masterAgentName, state = loopState(config);
  const closed: string[] = [], launched: string[] = [];
  // The stale pane holding the master's name, beside a worker's pane and another install's master.
  let agents = [{ name: 'worker-1', pane_id: 'pW', agent: 'claude', agent_status: 'working' }, { name: `${name}-other`, pane_id: 'pO', agent: 'claude', agent_status: 'idle' }];
  const stale = { name, pane_id: 'pS', agent: null, agent_status: 'unknown' };
  let left = refusals;
  const effects = loopEffects({
    snapshot: async () => ({ work: [], now: new Date(clock).toISOString() }),
    // The cycle's snapshot does not show the stale name; Herdr does once asked again.
    herdr: () => ({ agents, available: true }), agents: () => [...agents, stale],
    closeSession: pane => { closed.push(pane); },
    dispatch: async () => { throw new Error('no dispatch'); },
    masterSession: {
      launch: async () => {
        launched.push('x');
        if (left-- > 0) throw await nameTaken(name);
        agents = [...agents, { name, pane_id: 'pN', agent: 'claude', agent_status: 'working' }];
        return { agentName: name, pane: 'pN', runtime: 'claude', account: 'a', session: 'session-b' };
      },
    },
  });
  return { config, state, effects, closed, launched, action: () => state.actions[masterLaunchKey] };
}

test('unit:tests/cycle-master-name-taken.test.ts — AC-1: agent_name_taken closes only the pane holding the master\'s name and the launch is retried once in the same cycle', async () => {
  const run = await fixture('master-name-taken', 1);
  await runCycle(run.config, run.state, run.effects, () => clock);
  assert.deepEqual(run.closed, ['pS'], 'only the stale pane holding the master\'s own name is closed');
  assert.equal(run.launched.length, 2, 'the launch is retried once in the same cycle');
  assert.equal(run.state.master.pane, 'pN');
  assert.equal(run.action()?.state, 'done');
  assert.match(run.action()!.detail, /pS/, 'the action history names the closed pane');
});

test('unit:tests/cycle-master-name-taken.test.ts — AC-2: a second refusal records one failed launch naming both refusals, and the next cycle retries', async () => {
  const run = await fixture('master-name-taken-twice', 2);
  await runCycle(run.config, run.state, run.effects, () => clock);
  assert.deepEqual(run.closed, ['pS'], 'one close per cycle, never a loop of closes');
  assert.equal(run.launched.length, 2);
  const failed = run.action()!;
  assert.equal(failed.state, 'failed');
  assert.equal(failed.attempts, 1, 'one failed launch is recorded');
  assert.equal(failed.detail.match(/agent_name_taken|already taken/g)?.length, 2, `both refusals are named: ${failed.detail}`);
  assert.match(failed.detail, /pS/);
  await runCycle(run.config, run.state, run.effects, () => clock + 60_000);
  assert.equal(run.launched.length, 3, 'the next cycle launches again');
  assert.equal(run.state.master.pane, 'pN');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import type { Work } from '../src/model.js';
import { runCycle } from '../src/daemon/cycle.js';
import { daemonStateSchema, emptyDaemonState } from '../src/daemon/state.js';
import { failureHeld, repeatedFailureCause } from '../src/daemon/repeated-failure.js';
import { coordinationSnapshot } from '../src/server/work-view.js';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { allowDispatchE2ePolicy } from './helpers/dispatch-fixture.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';

allowDispatchE2ePolicy();
const operator = { id: 'operator', role: 'admin', sessionKind: 'human' } as const;
const worker = { id: 'worker', role: 'worker', sessionKind: 'ai' } as const;
const coordinator = { id: 'loop', role: 'coordinator', sessionKind: 'ai' } as const;
let store: Store, engine: Engine;
useTestStore('lease-loss-alarm-skips-submitted', { principals: [operator, worker, coordinator] }, ctx => { ({ store, engine } = ctx); });

test('integration:lease-loss-alarm-skips-submitted — delayed old losses do not hold a later current candidate; absent or reworked candidates still alarm', async () => {
  const expiring = new Engine(store, 0, 'owner/project');
  expiring.principals = engine.principals;
  const config = loopConfig({ hostId: 'host', masterAgentName: 'master' });
  let state = emptyDaemonState(config);
  const wakes: string[] = [];
  const effects = loopEffects({
    agents: () => [{ name: 'master', pane_id: 'master-pane', agent_status: 'working' }], herdr: undefined,
    sessionScreen: () => 'Lease missing, expired, or superseded',
    snapshot: async () => coordinationSnapshot({ work: await store.list(), now: new Date().toISOString() }),
    masterSession: { wake: async (_target, text) => { wakes.push(text); }, launch: async () => assert.fail('master is already running') },
    recordSession: async (item, handle) => { await engine.execute(coordinator, 'session', item.id, handle, randomUUID()); },
  });
  const cycle = () => runCycle(config, state, effects, Date.now);
  const reload = async (item: Work) => (await store.list()).find(entry => entry.id === item.id)!;
  const lose = async (item: Work) => {
    const claimed = await expiring.execute(worker, 'claim', item.id, {}, randomUUID());
    await engine.reconcile();
    await assert.rejects(engine.execute(worker, 'heartbeat', item.id, { epoch: claimed.epoch }, randomUUID()), /Lease missing, expired, or superseded/);
    return claimed.epoch;
  };
  // Session observations may reach the loop after the next worker has already handed in.
  const observeExit = async (item: Work, epoch: number) => {
    await engine.execute(coordinator, 'session', item.id, { id: `${item.key}:${epoch}`, kind: 'implementation', principal: worker.id,
      runtime: 'codex', host: 'host', subject: item.title, state: 'finished', outcome: 'Lease missing, expired, or superseded' }, randomUUID());
    await cycle();
  };
  for (const submitted of [false, true]) {
    let item = await lifecycle(engine, operator, { title: submitted ? 'Later candidate' : 'No candidate', type: 'chore',
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] });
    // Each exit reaches the loop before the next claim, as in production.
    const first = await lose(item);
    await observeExit(item, first);
    const second = await lose(item);
    await observeExit(item, second);
    assert.ok(second > first);
    const held = () => failureHeld(state.failureRuns[item.id]);
    const decision = () => repeatedFailureCause(state.failureRuns[item.id]);
    assert.equal(held(), true, 'two lease losses stop dispatch');
    assert.ok(decision(), 'two lease losses raise the decision');
    if (submitted) {
      item = await engine.execute(worker, 'claim', item.id, {}, randomUUID());
      item = await engine.execute(worker, 'workspace', item.id, { epoch: item.epoch, host: 'host', path: `/tmp/${item.key}`, branch: `mainworks/${item.key}-${item.epoch}` }, randomUUID());
      const head = 'a'.repeat(40);
      item = await engine.execute(worker, 'submit', item.id, { epoch: item.epoch, head }, randomUUID(), {
        observation: observationFixture({ sha: head, baseSha: 'b'.repeat(40) }, { source: 'control-plane' }),
      });
      assert.ok(item.submission!.epoch > second);
      assert.equal((await reload(item)).candidate!.sha, head, 'candidate is persisted');
      // A late duplicate observation of an old exit must not revive the alarm either.
      await observeExit(item, second);
    }
    await cycle();
    assert.equal(held(), !submitted, 'only an item without a later current candidate stops dispatch');
    assert.equal(!!decision(), !submitted, 'only an item without a later current candidate raises a decision');
    state = daemonStateSchema.parse(JSON.parse(JSON.stringify(state)));
    await cycle();
    assert.equal(held(), !submitted, 'restart preserves the result');
    if (submitted) {
      item = await engine.execute(operator, 'rework', item.id, { reason: 'Change the implementation', previousWorkerStopped: true }, randomUUID());
      const third = await lose(item);
      await observeExit(item, third);
      const fourth = await lose(item);
      await observeExit(item, fourth);
      assert.equal(held(), true, 'new losses after rework still stop dispatch');
      assert.ok(decision(), 'the old candidate does not hide new failures');
    }
    assert.equal((await store.events(item.id)).filter(event => event.kind === 'lease.expired').length, submitted ? 4 : 2);
  }
});

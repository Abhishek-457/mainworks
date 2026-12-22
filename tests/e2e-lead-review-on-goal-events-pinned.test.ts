import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiOk } from './helpers/api.js';
import { goalLastItem, reactiveFix, spikeReview } from './helpers/lead-review-fixture.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { filedAndDelivered } from './helpers/merge-ledger.js';
import { useTestStore } from './helpers/test-store.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';
import { loopPresenceHeader } from '../src/model/loop-presence.js';
import { coordinationViewHeader } from '../src/server/work-view.js';

// GY-5714: e2e:lead-review-on-goal-events failed on main 57f083c at "one reactive-spike review: 0 !== 1". The Lead's plan
// review counts a merge as a reactive fix when the flow numbers mark it so (a fault, a repair, a hotfix or priority 0),
// where it had counted every item of type bug, and the case's spike item was an ordinary bug at its filed priority: no
// reactive review, so no wake. GY-5694 titled the spike a hotfix. The case and this pin file the same two items
// (tests/helpers/lead-review-fixture.ts) — here through the plane's own create and merge-record handlers, over a real
// temporary Postgres — and the Lead's loop reads them through its own open-only read and is woken through the case's
// seam. It fails while the fixture files a fix that rule does not count: the wake naming the spike never comes.

const token = `lead-review-pinned-coordinator-${'x'.repeat(32)}`, adminToken = `lead-review-pinned-admin-${'y'.repeat(32)}`;
const operator: Principal = { id: 'operator', role: 'admin' };
const worker: Principal = { id: 'worker', role: 'worker' };
let engine: Engine, url: string;
useTestStore('lead-review-pinned', { credentials: [{ id: 'coordinator', role: 'coordinator', token }, { ...operator, token: adminToken }] }, ctx => { ({ engine, url } = ctx); });

test('unit:e2e-lead-review-on-goal-events-pinned — the fix the case files for its reactive spike is one the plan review counts, so one wake carries the spike review and no later cycle repeats it', async () => {
  const criteria = [{ id: 'AC-1', text: 'Works', proofs: ['unit:declared', 'e2e:fixture'] }];
  await filedAndDelivered(engine, operator, worker, { title: goalLastItem.title, criteria, ...goalLastItem.options }, 'a'.repeat(40));
  await filedAndDelivered(engine, operator, worker, { title: reactiveFix.title, criteria, ...reactiveFix.options }, 'b'.repeat(40));

  // The Lead's loop as the case runs it: the live loop's own read of the board, a Lead already on screen, and the wake as the seam.
  const config = loopConfig({ url }), state = emptyDaemonState(config), wakes: string[] = [];
  const lead = () => runCycle(config, state, loopEffects({
    snapshot: async () => apiOk(url, token, 'work-snapshot', { headers: { [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '60' } }),
    agents: () => [{ name: config.masterAgentName, pane_id: 'pLead', agent_status: 'idle' }],
    herdr: () => ({ agents: [{ name: config.masterAgentName, pane_id: 'pLead', agent_status: 'idle' }], available: true }),
    masterSession: {
      wake: async (_target: string, text: string) => { wakes.push(text); },
      launch: async () => { throw new Error('the Lead is live; nothing launches'); },
    },
  } as unknown as DaemonEffects), Date.now);
  await lead();
  assert.equal(wakes.filter(text => spikeReview.test(text)).length, 1, `one reactive-spike review: ${JSON.stringify(wakes)}`);
  await lead();
  assert.equal(wakes.filter(text => spikeReview.test(text)).length, 1, `the spike wakes the Lead once per episode: ${JSON.stringify(wakes)}`);
});

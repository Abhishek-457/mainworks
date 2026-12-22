import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import type { Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { runCycle } from '../src/daemon/cycle.js';
import { builderCheckRefusal } from '../src/model/landability.js';
import { reworkStation } from '../src/model/rework-ground.js';
import { appliedReworkBrief, reworkBriefSection } from '../src/master/rework-brief.js';

// GY-5791: on 12-11, 31 submitted heads sat 5-6 h with 'next: nobody' because GY-5609's build
// refusal for a missing Builder trial check mapped to a rework only the Lead applied by hand.
// The loop owes that one rework itself, exactly as it returns a conflicting head.

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'worker', role: 'worker', runtime: 'claude' };
let store: Store, engine: Engine;
useTestStore('builder-check-missing-returns-to-builder', { leaseSeconds: 600, principals: [operator, worker], builderCheck: 'required' }, ctx => { ({ store, engine } = ctx); });

test('unit:tests/builder-check-missing-returns-to-builder.test.ts — one loop dispatch returns a head refused only for a missing Builder trial check to a Builder, naming the check', { timeout: 120_000 }, async () => {
  const base = 'b'.repeat(40), head = 'a'.repeat(40);
  let item = await lifecycle(engine, operator, {
    type: 'bug',
    title: 'A head whose Builder trial check is missing',
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:item-works', 'e2e:work-item-intake'] }],
  }, { claim: worker, submit: {} });
  item = await engine.observe(item.id, item.revision, itemObservation(item, head, base, { source: 'control-plane' }));
  assert.equal(item.passedTrialCheck, undefined, 'the submitted head carries no passing Builder trial check');
  assert.deepEqual(item.gates.find(gate => gate.name === 'build')!.reasons, [builderCheckRefusal(head)], 'the build gate refuses it only for the missing check');

  // One real loop dispatch over the item the control plane holds: its rework effect is the master's
  // own operator-agent route, as the loop applies every routine rework.
  const clock = Date.parse(item.updatedAt) + 60_000;
  const config = loopConfig(), state = loopState(config);
  const effects = loopEffects({
    snapshot: async () => ({ work: [structuredClone(item)], now: new Date(clock).toISOString() }),
    persist: async () => {},
    rework: async (target, reason, binding) => { await engine.execute(operator, 'rework', target.id, { reason, previousWorkerStopped: true, ...(binding ? { binding } : {}) }, randomUUID()); },
  });
  await runCycle(config, state, effects, () => clock, undefined, () => {});

  const after = (await store.list()).find(entry => entry.id === item.id)!;
  assert.equal(after.reworkRequested, true, 'the loop returns the head to a Builder with no master rework');
  assert.equal(after.stage, 'build');
  assert.match(after.lastRework?.reason ?? '', /No passing Builder trial check/, 'the reason names the check the Builder must run');
  assert.match(after.lastRework?.reason ?? '', /check trial/i);
  assert.equal(reworkStation(after.lastRework!), 'builder check', 'the round names the control plane, not a reviewer');
  const brief = reworkBriefSection(after, appliedReworkBrief(after));
  assert.match(brief, /from .*control plane.*No passing Builder trial check/);
  assert.match(brief, /Run check trial on this head; if it passes, submit the same head/, 'the brief asks for the check on this head, never a needless new commit');
  assert.doesNotMatch(brief, /Answer every point it names with a new commit/);
  // A new attempt is released: the next worker claim takes epoch 2, not the submitted epoch.
  const pulled = await engine.pullAssignment(worker, { work: after.id }, randomUUID());
  assert.equal(pulled.assigned?.id, after.id, JSON.stringify(pulled.refused));
  assert.equal(pulled.assigned?.lease?.epoch, 2, 'a new attempt is released to its Builder');
});

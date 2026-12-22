import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { plannerE2eWorld } from './helpers/planner-fixture.js';
import type { Principal } from '../src/model.js';

const operator: Principal = { id: 'operator', role: 'admin' };

// GY-3865: on a running test install with two ready items and free slots, a planner session launches once.
test('e2e:planner-low-water — running test install with two ready items and free slots launches one planner session', { timeout: 120_000 }, async () => {
  const plannerOutput = JSON.stringify([
    { title: 'Replenish queue item one', why: 'Keeps builders fed.', simplest: 'Smallest change one.' },
    { title: 'Replenish queue item two', why: 'Avoids idle gaps.', simplest: 'Smallest change two.' },
  ]);
  const p = await plannerE2eWorld('planner-low-water', {
    brief: '## Problem\nKeep Builders fed without 30-minute idle gaps.',
    lockAgoMinutes: 0,
    stallAgoMinutes: null,
    plannerOutput,
  });
  try {
    // Seed two real ready items on the running test install.
    for (const title of ['Ready item one', 'Ready item two']) {
      const created = await p.world.engine.execute(
        operator,
        'create',
        null,
        { type: 'chore', title, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:declared', 'e2e:fixture'] }] },
        randomUUID(),
      );
      await p.world.engine.execute(operator, 'ready', created.id, {}, randomUUID());
    }

    // First cycle with two ready items and free slots: launches planner once.
    await p.cycle(p.now);
    // Second cycle within the 2-hour cooldown: must not launch a second time.
    await p.cycle(p.now + 60_000);

    const launches = p.prompts.length;
    assert.equal(launches, 1, 'planner session launched once');
    const snapshot = await p.masterApi('work-snapshot');
    const drafts = snapshot.work.filter((item: { origin?: string }) => item.origin === 'planner');
    assert.equal(drafts.length, 2, 'planner filed its unreleased drafts on the running test install');
    for (const draft of drafts) {
      assert.equal(draft.ready, false, `${draft.key} is unreleased`);
      assert.deepEqual(draft.criteria, [], `${draft.key} has no criteria`);
    }
  } finally {
    await p.close();
  }
});

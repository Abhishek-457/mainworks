import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannerE2eWorld } from './helpers/planner-fixture.js';

// GY-3911: on a running test install the planner prompt contains a recently closed draft and its reason.
test('e2e:planner-sees-rejected — on a running test install the planner prompt contains a recently closed draft and its reason', { timeout: 120_000 }, async () => {
  const p = await plannerE2eWorld('planner-sees-rejected', { openOnlySnapshot: true });
  try {
    // File a planner-origin draft and close it with a reason, just like the Lead does.
    const draftTitle = 'Split merge-writer trial cache by shard';
    const closeReason = 'Not needed; cache hit rate is already above 95%';
    const created = await p.masterApi('work', {
      title: draftTitle,
      why: 'Faster trial cache lookups reduce merge latency.',
      simplest: 'Partition the cache directory by shard number.',
      type: 'chore',
      priority: 2,
      criteria: [],
      origin: 'planner',
      reason: 'Empty-board planner draft.',
    });
    assert.ok(created?.id && created?.key, 'planner draft was created');

    const closed = await p.masterApi(`work/${encodeURIComponent(created.id)}/close`, {
      kind: 'obsolete',
      reason: closeReason,
    });
    assert.equal(closed.stage, 'done', 'closed draft moved to done');
    assert.equal(closed.closure?.reason, closeReason, 'closed draft recorded its reason');

    await p.cycle();

    const { prompts } = p;
    assert.equal(prompts.length, 1, 'planner session launched once');
    const prompt = prompts[0]!;
    assert.match(prompt, /closed in the last 24 hours/i, 'planner prompt lists closed drafts under their own heading');
    assert.ok(prompt.includes(`${created.key}: ${draftTitle}`), 'planner prompt contains the recently closed draft key and title');
    assert.ok(prompt.includes(closeReason), 'planner prompt contains the close reason');
  } finally {
    await p.close();
  }
});

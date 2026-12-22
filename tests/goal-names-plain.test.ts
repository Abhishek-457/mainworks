import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { apiOk } from './helpers/api.js';
import { adminToken, coordinatorToken, pipelineWorld } from './helpers/pipeline-world.js';
import { runPlanner } from '../src/master/planner.js';
import { save, StaleWrite } from '../src/store.js';
import type { Work } from '../src/model.js';

// GY-4828: the brief's `Current bets` is a numbered list, and the word "bet" is the heading's alone.
// The planner copied it into each draft's goal, in three spellings (Bet 4, Bet 5, Bet 5: Shrink the code
// base), so one goal showed as separate Work groups under a label the owner never chose. A draft's goal
// is now the plain title of the brief entry it serves, and one startup migration renames the goals
// already stored the same way, so the groups merge.

const proof = 'integration:goal-names-plain';

/** The brief as the Lead writes it: each bet titled before its first colon. */
const brief = [
  '## Problem', 'Building software with AI agents still needs a person to coordinate.',
  '## Users', '- The owner, glancing in from a laptop or phone.',
  '## What success looks like', '- 4 to 6 merged changes an hour, sustained.',
  '## Current bets',
  '1. Keep the line fed: keep 4 to 6 sharp items released.',
  '2. Host faults are host faults: a build machine missing its image is skipped.',
  '3. Cut rework at the source: review reasons that name the finding.',
  '4. Make each trial cheaper: the slowest files and browser tests that hold under load.',
  '5. Shrink the code base: prefer deletions (GY-4185).',
  '',
  '## Open questions', '1. Does a real first item stay under ten minutes?',
].join('\n');

test(`${proof} — the startup migration and the planner each turn Bet N and Bet N: Title goals into the brief entry's plain title, so Work shows one group per goal and never the word Bet`, { timeout: 120_000 }, async () => {
  const world = await pipelineWorld('goal-names-plain');
  try {
    // The brief reaches the plane the way `master brief set` publishes it.
    const published = { markdown: brief, updatedAt: new Date().toISOString(), by: 'mainworks-master', why: 'the standing brief', history: [] };
    assert.equal((await apiOk(world.url, coordinatorToken, 'product-brief', { body: published })).saved, true);

    // The owner's Work page on 12-04: three spellings of two goals, beside goals that are already plain
    // or unrelated. Every item is filed through the real route.
    const create = (title: string, goal?: string) => apiOk(world.url, adminToken, 'work', { body: { title, why: 'Moves merges per hour.', simplest: 'A small change.', ...(goal ? { goal } : {}) } }) as Promise<Work>;
    const seeded = [
      await create('Cut the trial fixtures', 'Bet 5'),
      await create('Delete the unused export helpers', 'Bet 5: Shrink the code base'),
      await create('Shard the browser specs', 'Bet 4'),
      await create('Keep planner drafts small', 'Shrink the code base'),
      await create('Answer the owner from the item page', 'Onboarding'),
    ];
    const goals = async () => Object.fromEntries((await world.work()).map(item => [item.key, item.goal]));
    const byKey = Object.fromEntries(seeded.map(item => [item.title, item.key]));
    assert.deepEqual(await goals(), Object.fromEntries(seeded.map(item => [item.key, item.goal])), 'the board holds what was filed');
    const stored = await world.work(), at = (key: string) => stored.find(item => item.key === key)!;
    const before = at(byKey['Cut the trial fixtures']), untouched = at(byKey['Keep planner drafts small']);

    // A database this release has not migrated: the real startup migration runs, as a deploy runs it.
    await world.store.pool.query('COMMENT ON TABLE mainworks_schema IS NULL');
    await world.store.init();
    assert.deepEqual(await goals(), {
      [byKey['Cut the trial fixtures']]: 'Shrink the code base',
      [byKey['Delete the unused export helpers']]: 'Shrink the code base',
      [byKey['Shard the browser specs']]: 'Make each trial cheaper',
      [byKey['Keep planner drafts small']]: 'Shrink the code base',
      [byKey['Answer the owner from the item page']]: 'Onboarding',
    }, 'the migration renames each Bet N goal to its entry\'s plain title and leaves a plain goal alone');
    const migrated = await world.work();
    assert.equal(migrated.find(item => item.id === before.id)!.revision, before.revision + 1, 'a renamed document\'s revision advances, as every save advances it');
    assert.equal(migrated.find(item => item.key === untouched.key)!.revision, untouched.revision, 'an untouched document keeps its revision');
    await world.store.init();
    assert.deepEqual(await world.work(), migrated, 'a second startup leaves every document unchanged');

    // A write that read the document before the migration (a heartbeat over the old goal) is refused as stale
    // when it saves after, so it never writes the old goal back; the renamed item still takes its next write.
    const writer = await world.store.pool.connect();
    try {
      await writer.query('BEGIN');
      await assert.rejects(save(writer, { ...before }, 'coordinator', 'heartbeat', new Date()), StaleWrite);
      await writer.query('ROLLBACK');
    } finally { writer.release(); }
    const moved = await world.engine.execute({ id: 'operator', role: 'admin' }, 'priority', before.id, { priority: 1, reason: 'Ship the shrink first' }, randomUUID());
    assert.equal(moved.goal, 'Shrink the code base', 'the renamed goal survives the item\'s next write');
    assert.equal(moved.revision, before.revision + 2);

    // The planner files its drafts through the operator agent it files with in production.
    const operatorAgentToken = `goal-names-operator-agent-${'z'.repeat(32)}`;
    await apiOk(world.url, adminToken, 'operator-agents', { body: {
      id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [],
      scope: { repositories: [world.config.repository], workItems: ['*'] }, token: operatorAgentToken, reason: 'File the planner\'s drafts for the goal-names test',
    } });
    const outcome = await runPlanner(world.checkout, world.config, { brief, openTitles: migrated.map(item => `${item.key}: ${item.title}`), freeSlots: 4 }, {
      flow: async () => null,
      workSnapshot: async () => ({ work: await world.work(), now: new Date().toISOString() }),
      select: async () => ({ account: { name: 'planner-acct', kind: 'claude', environment: {} } as never, health: null, skipped: [], release: async () => true }),
      // One pass, every spelling the planner has used, beside a plain goal, an unrelated goal and a number the brief lacks.
      headless: async () => JSON.stringify([
        { title: 'Fold two fixture builders into one', why: 'Fewer lines to keep.', simplest: 'Keep the one every spec reads.', goal: 'Bet 5' },
        { title: 'Drop the exports nothing imports', why: 'Less code to read.', simplest: 'Delete them.', goal: 'Bet 5: Shrink the code base' },
        { title: 'Wait once for the browser in every spec', why: 'Shorter trials.', simplest: 'One shared wait.', goal: 'bet 4 — Make each trial cheaper' },
        { title: 'Write the onboarding checklist', why: 'A new engineer ships sooner.', simplest: 'One page.', goal: 'Onboarding' },
        { title: 'Answer the first open question', why: 'The Lead learns faster.', simplest: 'Measure one item.', goal: 'Bet 9' },
      ]),
      createWork: async payload => apiOk(world.url, operatorAgentToken, 'work', { body: payload }),
    });
    assert.ok('filed' in outcome, `the planner filed its drafts: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.filed.length, 5, outcome.result);
    const filed = (await world.work()).filter(item => outcome.filed.includes(item.key));
    assert.deepEqual(Object.fromEntries(filed.map(item => [item.title, item.goal])), {
      'Fold two fixture builders into one': 'Shrink the code base',
      'Drop the exports nothing imports': 'Shrink the code base',
      'Wait once for the browser in every spec': 'Make each trial cheaper',
      'Write the onboarding checklist': 'Onboarding',
      'Answer the first open question': undefined,
    }, 'a draft\'s goal is the plain title of its entry, whatever spelling the planner used');

    // The Work page's groups: one per goal, merged across the spellings, and never the heading's word.
    const board = await apiOk(world.url, coordinatorToken, 'work-snapshot?view=dashboard');
    assert.deepEqual(board.counts.goals, {
      'Shrink the code base': { shipped: 0, total: 5, verifiedLive: 0, state: 'open', review: null },
      'Make each trial cheaper': { shipped: 0, total: 2, verifiedLive: 0, state: 'open', review: null },
      'Onboarding': { shipped: 0, total: 2, verifiedLive: 0, state: 'open', review: null },
    });
    assert.doesNotMatch(JSON.stringify([board.counts.goals, ...board.work.map((item: Work) => item.goal)]), /\bbet\b/i, 'the word Bet appears nowhere on the board');
  } finally { await world.close(); }
});

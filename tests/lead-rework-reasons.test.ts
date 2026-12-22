import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { readFlow } from '../src/server/flow.js';
import { plannerPrompt } from '../src/daemon/planner.js';
import type { Principal } from '../src/model.js';

// GY-4842: Lead-triggered rework (no review, trial or proof ground) is grouped by its recorded
// reason, with item keys and commit ids folded out, largest group first, each with up to three keys.
let engine: Engine;
let store: Store;
useTestStore('lead-rework-reasons', { repository: 'owner/game', credentials: [] }, ctx => {
  ({ engine, store } = ctx);
  engine.operatorAuthorizer = async (_db, _now, actor) => actor;
});

const lead: Principal = { id: 'mainworks-master-game-operator', role: 'operator-agent', scope: { repositories: ['owner/game'], workItems: ['*'] } };
const tail = '. The verdict stands against the current head, so the item returns to a worker for the next round.';

async function readyItem(title: string) {
  const work = await engine.execute(lead, 'create', null, { reason: 'fixture', title, type: 'bug', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:lead-rework-reasons', 'e2e:smoke'] }] }, randomUUID());
  return engine.execute(lead, 'ready', work.id, { reason: 'fixture', expectedRevision: work.revision }, randomUUID());
}
const rework = (id: string, reason: string, binding?: string) =>
  engine.execute(lead, 'rework', id, { previousWorkerStopped: true, reason, ...(binding ? { binding } : {}) }, randomUUID());

test('integration:lead-rework-reasons — the flow groups real Lead reworks by recorded reason (item keys and commits folded), largest first, with up to three item keys; review rework stays out', async () => {
  const items = [];
  for (let index = 0; index < 5; index += 1) items.push(await readyItem(`Item ${index}`));
  const [a, b, c, d, e] = items;
  const sha = (n: number) => `${n}`.repeat(12).slice(0, 12);
  // Largest group: one reason naming each item's own key and a different commit, four times on four items.
  for (const [index, work] of [a, b, c, d].entries())
    await rework(work.id, `${work.key}: the trial host faulted on ${sha(index + 1)}${'0'.repeat(28)}; resubmit head ${sha(index + 5)} unchanged.`);
  // Second group: two reworks on one item that differ only by commit and a cited other item.
  await rework(e.id, `Scope note: keep ${a.key} out of this change; split the docs edit off ${sha(7)}.`);
  await rework(e.id, `Scope note: keep ${b.key} out of this change; split the docs edit off ${sha(8)}.`);
  // Third group: one reason.
  await rework(a.id, 'Diagnosis: the bound proof never ran; add it to the smoke case.');
  // A review verdict is not Lead rework.
  await rework(b.id, `${b.key}: reviewer requested changes on ${sha(9)}: BLOCKING: src/x.ts:1 - missing test${tail}`, `${'a'.repeat(40)}:verdict:reviewer`);

  const before = (await store.pool.query('SELECT count(*)::int AS n FROM events', [])).rows[0].n;
  const works = await Promise.all(items.map(async work => (await store.workItem(work.id))!));
  const report = await readFlow(store.pool, works, Date.now() + 1_000);
  const after = (await store.pool.query('SELECT count(*)::int AS n FROM events', [])).rows[0].n;
  assert.equal(after, before, 'reading the flow writes nothing');

  const day = report['24h'];
  assert.equal(day.rework.lead, 7);
  assert.equal(day.rework.review, 1);
  const groups = day.leadReasons ?? [];
  assert.deepEqual(groups.map(group => group.count), [4, 2, 1], 'largest group first');
  const [hostFault, scope, diagnosis] = groups;
  assert.equal(hostFault.reason, '<item>: the trial host faulted on <commit>; resubmit head <commit> unchanged.');
  assert.equal(hostFault.keys.length, 3, 'up to three item keys');
  for (const key of hostFault.keys) assert.ok([a.key, b.key, c.key, d.key].includes(key), key);
  assert.equal(new Set(hostFault.keys).size, 3, 'distinct item keys');
  assert.deepEqual(scope, { reason: 'Scope note: keep <item> out of this change; split the docs edit off <commit>.', count: 2, keys: [e.key] });
  assert.deepEqual(diagnosis, { reason: 'Diagnosis: the bound proof never ran; add it to the smoke case.', count: 1, keys: [a.key] });
  assert.deepEqual(report['6h'].leadReasons, day.leadReasons);

  // The Lead's planner prompt carries the groups beside the rework causes.
  const prompt = plannerPrompt({ brief: 'Cut rework at the source.', flow6h: report['6h'], flow24h: day, openTitles: [], now: Date.now() });
  assert.match(prompt, /Lead rework reasons \(24h\): <item>: the trial host faulted on <commit>; resubmit head <commit> unchanged\. \(4: GY-\d+, GY-\d+, GY-\d+\); Scope note/);
});

test('integration:lead-rework-reasons — reading the groups adds no gate and no stored field: the rework rows keep exactly their recorded payload', async () => {
  const work = await readyItem('Payload unchanged');
  await rework(work.id, `${work.key}: resubmit unchanged.`);
  const payload = async () => (await store.pool.query(`SELECT payload->'details' AS details FROM events WHERE work_id = $1 AND kind = 'rework'`, [work.id])).rows.map(row => row.details);
  const recorded = await payload();
  const report = await readFlow(store.pool, [(await store.workItem(work.id))!], Date.now() + 1_000);
  assert.deepEqual(report['6h'].leadReasons, [{ reason: '<item>: resubmit unchanged.', count: 1, keys: [work.key] }]);
  assert.deepEqual(await payload(), recorded);
  assert.deepEqual(Object.keys(recorded[0]).filter(field => /group|lead/i.test(field)), [], 'no new stored field');
  const status = (await store.workItem(work.id))! as unknown as { gates?: { name: string }[] };
  if (status.gates) assert.ok(!status.gates.some(gate => /lead|reason/i.test(gate.name)), 'no new gate');
});

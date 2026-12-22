import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { delivered, insertInto, open } from './helpers/locked-read-bench.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';

// GY-5348: the dashboard's reads on a populated ledger. The first snapshot holds open items only, slim;
// the Goals list comes from its per-goal summary; an opened goal reads its own done items; and an opened
// item's context is the open items, never every item ever created.
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const token = 'goal-summary-owner-' + 'x'.repeat(32);
let engine: Engine, url: string;
useTestStore('work-snapshot-goal-summary', { credentials: [{ ...operator, token }] }, ctx => { ({ engine, url } = ctx); });

const read = async (suffix = '') => {
  const response = await fetch(`${url}/api/work-snapshot${suffix}`, { headers: { Authorization: `Bearer ${token}`, 'X-Mainworks-View': 'dashboard' } });
  const text = await response.text(); assert.equal(response.status, 200, text.slice(0, 300));
  return { bytes: Buffer.byteLength(text), body: JSON.parse(text) as { work: Work[]; counts: { goals: Record<string, { total: number; shipped: number; state?: string | null; review?: string | null }> } } };
};

test('integration:work-snapshot-goal-summary — 540 delivered and 30 open items with full histories: slim open snapshot, Goals from its summary, a goal and an item read only their own', async () => {
  // The template is a real filed item; the ledger's documents carry the live ledger's histories (tests/helpers/locked-read-bench.ts).
  const template = await engine.execute(operator, 'create', null, { type: 'chore', title: 'Goal summary template', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] }, randomUUID());
  const recent = new Date().toISOString();
  const done = Array.from({ length: 540 }, (_, n) => ({ ...delivered(template, n), goal: n < 500 ? 'Archive goal' : 'Fast dashboard', ...(n >= 500 ? { stageEnteredAt: recent } : {}) }) as Work);
  for (const w of done.slice(500)) w.delivery = { ...w.delivery!, mergedAt: recent };
  const live = Array.from({ length: 30 }, (_, n) => ({ ...open(template, 1000 + n), goal: 'Fast dashboard' }) as Work);
  await insertInto(engine.store, [...done, ...live]);
  const openIds = [template.id, ...live.map(w => w.id)].sort();

  const first = await read();
  assert.deepEqual(first.body.work.map(w => w.id).sort(), openIds, 'the first snapshot holds the open items only');
  assert.ok(first.bytes < 500_000, `the first snapshot is ${first.bytes} bytes`);
  for (const w of first.body.work) {
    assert.equal(w.stage === 'done', false);
    assert.deepEqual(w.actionQueue?.history ?? [], [], 'no action history');
    assert.deepEqual(w.autoDispatch?.history ?? [], [], 'no dispatch history');
    assert.equal((w.observation as unknown as { files?: unknown } | undefined)?.files, undefined, 'no observation files');
    assert.ok(!w.sessions?.some(s => 'outcome' in s), 'no session outcomes');
  }
  // The Goals list: every goal's counts and list state, without one done item on the wire.
  assert.deepEqual(first.body.counts.goals['Fast dashboard'], { total: 70, shipped: 40, verifiedLive: 0, state: 'open', review: null });
  assert.deepEqual(first.body.counts.goals['Archive goal'], { total: 500, shipped: 500, verifiedLive: 0, state: null, review: 'Milestone review waits for the deploy' });

  // An opened goal reads its own 40 done items, not the 540.
  const goal = await read(`?view=closed&goal=${encodeURIComponent('Fast dashboard')}`);
  assert.equal(goal.body.work.length, 40);
  assert.ok(goal.body.work.every(w => w.goal === 'Fast dashboard' && w.stage === 'done'));
  assert.equal((await read('?view=closed')).body.work.length, 540, 'the unfiltered closed read is unchanged');

  // An opened item's context: the open items and the deliveries merged inside the recent-changes window, never the archive.
  const details = await read('?view=details');
  assert.ok(!details.body.work.some(w => w.goal === 'Archive goal'), 'the archive stays on the server');
  assert.ok(openIds.every(id => details.body.work.some(w => w.id === id)));
  assert.ok(details.bytes < 1_000_000, `the details read is ${details.bytes} bytes`);
  // The item itself still loads whole.
  const whole = await (await fetch(`${url}/api/work/${done[0]!.key}`, { headers: { Authorization: `Bearer ${token}` } })).json() as Work;
  assert.equal(whole.actionQueue!.history.length, 80);
});

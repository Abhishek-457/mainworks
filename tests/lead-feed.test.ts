import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Work } from '../src/model';
import { workFixture } from './helpers/work-fixture.js';
import { decisionFrom, goalOrder, leadFeed, pausesFrom, type LedgerRow, type RegistryRow } from '../web/lead-feed';

// GY-3602: the Lead's conversation is one time-ordered feed of what people typed and the cards the
// control plane's own records reply with — approvals, audited decisions, incidents and filings.

const minute = 60_000;
const start = Date.parse('2026-11-22T09:00:00Z');
const iso = (at: number) => new Date(at).toISOString();
const item = (id: string, key: string, priority: number, createdAt = start): Work => workFixture({ id, key, title: `Title of ${key}`, priority, createdAt: iso(createdAt), updatedAt: iso(createdAt), stageEnteredAt: iso(createdAt), criteria: [], sessions: [], gates: [], epoch: 1, revision: 4 });
const row = (kind: string, work: string | null, at: number, details: Record<string, unknown> = {}): LedgerRow => ({ seq: String(at), work_id: work, actor: 'mainworks-master', kind, created_at: iso(at), details });

test('unit:lead-feed — one time-ordered feed, newest last, across messages, filings, decisions, approvals and incidents', () => {
  const work = [item('a', 'GY-1', 1), item('b', 'GY-2', 2)];
  const feed = leadFeed({
    typed: [{ who: 'operator', at: iso(start - 2 * minute), text: 'Why is the release stuck?' }, { who: 'steerer', at: iso(start + 2 * minute), text: 'Looks fine from here.' }],
    requests: [{ request: { id: 'r1', kind: 'money-or-accounts', reason: 'r', needed: 'n', requestedBy: 'w', epoch: 1, at: iso(start) }, rule: 'human-request', work: 'GY-1', id: 'a', title: 't', waitedMs: 0, decision: 'spend', refusal: '', answer: {} as never } as never],
    ledger: [row('create', 'a', start - minute), row('priority', 'b', start + minute, { priority: 0, oldPriority: 2, newPriority: 0, reason: 'release first' })],
    registry: [],
    incidents: [{ id: 'i', workId: 'b', key: 'GY-2', status: 'missing', reason: 'not served', since: iso(start - 3 * minute) }],
    work,
  });
  assert.deepEqual(feed.map(entry => [entry.kind, entry.at]), [
    ['incident', start - 3 * minute],
    ['message', start - 2 * minute],
    ['task', start - minute],
    ['approval', start],
    ['decision', start + minute],
    ['message', start + 2 * minute],
  ]);
  assert.equal((feed[0] as { incident: { key: string } }).incident.key, 'GY-2');
  assert.equal((feed[1] as { who: string }).who, 'operator');
  assert.equal((feed[2] as { item: { key: string } }).item.key, 'GY-1');
});

test('unit:lead-feed — Undo only on a priority change, a hold or a pause, each calling its reversing command', () => {
  const held = item('c', 'GY-3', 1), other = item('e', 'GY-5', 1);
  const priority = decisionFrom(row('priority', 'c', start, { priority: 1, oldPriority: 2, reason: 'the owner asked' }), [held]);
  const hold = decisionFrom(row('hold', 'c', start, { reason: 'waiting on the owner' }), [held]);
  const rework = decisionFrom(row('rework', 'e', start, { reason: 'the review found a gap' }), [other]);
  const unblock = decisionFrom(row('unblock', 'e', start, { reason: 'cleared the account' }), [other]);
  const message = decisionFrom(row('message', 'e', start, { text: 'stay on the release fix' }), [other]);
  assert.deepEqual(priority!.undo, { target: 'work', workId: 'c', command: 'priority', data: { priority: 2, reason: 'Owner undid the priority change for GY-3 from the Lead page' } });
  assert.deepEqual(hold!.undo, { target: 'work', workId: 'c', command: 'ready', data: { expectedRevision: 4, reason: 'Owner undid the hold on GY-3 from the Lead page' } });
  assert.equal(rework!.undo, null);
  assert.equal(unblock!.undo, null);
  assert.equal(message!.undo, null);
  // The owner's own dashboard priority change is their steering, not the Lead's reply.
  assert.equal(decisionFrom(row('priority', 'c', start, { priority: 1, oldPriority: 2, reason: 'Priority changed from P2 to P1 from the dashboard' }), [held]), null);
  // A hold with no item to release names no undo: the command could not name its target.
  assert.equal(decisionFrom(row('hold', null, start, { reason: 'waiting' }), [])!.undo, null);
});

test('unit:lead-feed — a registry pause reads its previous concurrency and its undo restores it', () => {
  const rows: RegistryRow[] = [
    { seq: '3', at: iso(start + 2 * minute), actor: 'mainworks-master', kind: 'role.set', change: { role: { name: 'worker', accounts: ['claude-a'], concurrency: 0 }, reason: 'spend approval first' } },
    { seq: '2', at: iso(start + minute), actor: 'mainworks-master', kind: 'role.set', change: { role: { name: 'worker', concurrency: 2 }, reason: 'the fleet at the start' } },
    { seq: '1', at: iso(start), actor: 'mainworks-master', kind: 'apply', change: { roles: [{ name: 'worker', concurrency: 4 }], reason: 'initial' } },
  ];
  const pauses = pausesFrom(rows);
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0]!.what, 'The worker role paused');
  assert.deepEqual(pauses[0]!.undo, { target: 'registry', body: { role: { name: 'worker', accounts: ['claude-a'], concurrency: 2 }, reason: 'Owner unpaused the worker role from the Lead page' } });
  // A pause with no earlier concurrency in the read cannot name its reverse, so it offers none.
  assert.equal(pausesFrom([rows[0]!])[0]!.undo, null);
  assert.equal(pausesFrom([{ seq: '4', at: iso(start + 3 * minute), actor: 'a', kind: 'role.set', change: { role: { name: 'reviewer', concurrency: 3 }, reason: 'r' } }]).length, 0);
});

test('unit:lead-feed — a line stored with its bracketed-paste markers reads as its words alone; markers alone are no message (GY-5478)', () => {
  const feed = leadFeed({
    typed: [
      { who: 'operator', at: iso(start), text: '[200~Ship the checkout goal first, then the reports[201~' },
      { who: 'operator', at: iso(start + minute), text: '\x1b[200~and the reports\x1b[201~' },
      { who: 'operator', at: iso(start + 2 * minute), text: '[200~[201~' },
    ],
    requests: [], ledger: [], work: [],
  });
  assert.deepEqual(feed.map(entry => (entry as { text: string }).text), ['Ship the checkout goal first, then the reports', 'and the reports']);
});

test('unit:lead-feed — the side rail: goal order by priority', () => {
  const work = [item('a', 'GY-1', 2), item('b', 'GY-2', 1), item('c', 'GY-3', 1, start + minute), item('d', 'GY-4', 0), item('e', 'GY-5', 0, start + 5 * minute)];
  assert.deepEqual(goalOrder(work).map(goal => goal.key), ['GY-4', 'GY-5', 'GY-2']);
});

test('unit:lead-feed — the status line never says connecting when the terminal is refused', async () => {
  const { leadStatus } = await import('../web/pages/master');
  assert.deepEqual(leadStatus({ session: null, mode: 'refused', reason: 'Sign in to see the terminal.' }, start), { words: 'Sign in to see the terminal.', age: null, state: 'refused' });
  assert.equal(leadStatus({ session: null, mode: 'connecting', reason: '' }, start).state, 'connecting');
  const working = leadStatus({ session: { state: 'working', since: iso(start - 5 * minute) }, mode: 'control', reason: '' }, start);
  assert.equal(working.words, 'Lead is working'); assert.equal(working.state, 'working'); assert.match(working.age ?? '', /5m/);
});

// GY-4822: the Lead page says when the Lead is not attached, and queues the owner's messages until it is.
test('unit:lead-unattached — a Lead session is missing while no answer or no pane reaches the page, never on a refusal or a pane with a reason', async () => {
  const { leadMissing, unattachedStatus } = await import('../web/pages/master');
  assert.equal(leadMissing({ session: null, mode: 'connecting', reason: '' }), true, 'no answer yet');
  assert.equal(leadMissing({ session: { state: 'absent' }, mode: 'control', reason: '' }), true, 'the pane is gone');
  assert.equal(leadMissing({ session: { state: 'reconnecting', pane: null }, mode: 'reconnecting', reason: '' }), true);
  assert.equal(leadMissing({ session: null, mode: 'refused', reason: 'herdr is not installed' }), false, 'a refusal keeps its cause');
  assert.equal(leadMissing({ session: { state: 'working', pane: 'w1:master' }, mode: 'control', reason: '' }), false, 'attached');
  assert.equal(leadMissing({ session: { state: 'limited until 2026-12-04T10:00:00Z', pane: null }, mode: 'control', reason: '' }), false, 'a reason of its own keeps its words');
  assert.equal(leadMissing({ session: { state: 'working', pane: 'w1:master' }, mode: 'observe', reason: '' }), false, 'a watcher still has the Lead');
  // The one line: the Lead is not attached here, and when it last was, as the loop last named a pane.
  assert.deepEqual(unattachedStatus(iso(start - 3 * minute), start), { words: 'Lead is not attached here', age: 'last attached 3m ago', state: 'unattached' });
  assert.deepEqual(unattachedStatus(iso(start - 26 * 60 * minute), start), { words: 'Lead is not attached here', age: 'last attached 26h ago', state: 'unattached' });
  assert.deepEqual(unattachedStatus(iso(start - 50 * 60 * minute), start), { words: 'Lead is not attached here', age: 'last attached 2d 2h ago', state: 'unattached' });
  assert.deepEqual(unattachedStatus(iso(start - 20_000), start), { words: 'Lead is not attached here', age: 'last attached just now', state: 'unattached' });
  assert.deepEqual(unattachedStatus(null, start), { words: 'Lead is not attached here', age: null, state: 'unattached' }, 'never seen attached: no time is invented');
  assert.deepEqual(unattachedStatus('not a date', start), { words: 'Lead is not attached here', age: null, state: 'unattached' });
});

test('unit:lead-unattached — a message sent with no Lead session is queued with its sender, kept across reloads, and once typed it hides the history line it became', async () => {
  const { readQueue, writeQueue, shownHistory, queuedLines } = await import('../web/lead-queue');
  const store = new Map<string, string>();
  const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
  assert.deepEqual(readQueue(storage), [], 'nothing is queued on a fresh browser');
  const queued = { id: 'q1', who: 'operator', text: 'What do you need from me?', at: iso(start) };
  writeQueue([queued], storage);
  assert.deepEqual(readQueue(storage), [queued], 'the unsent message survives a reload');
  // The feed shows the queued message as its sender's line, marked Queued, and every history line as it was.
  const history = [{ who: 'operator', at: iso(start - minute), text: 'Earlier line' }];
  assert.deepEqual(shownHistory(history, readQueue(storage)), history);
  assert.deepEqual(queuedLines([queued]), [{ who: 'operator', at: iso(start), text: queued.text, mark: 'Queued' }]);
  // The pane takes it: the line is the oldest with its who and text (none stood before), so that one is hidden and the entry shows Delivered.
  const delivered = { ...queued, delivered: { baseline: 0 } };
  const typed = [{ who: 'operator', at: iso(start + minute), text: queued.text }, ...history];
  assert.deepEqual(shownHistory(typed, [delivered]), history, 'the history line the entry became is not shown twice');
  assert.deepEqual(queuedLines([delivered]), [{ who: 'operator', at: iso(start), text: queued.text, mark: 'Delivered' }]);
  // The same words sent twice: the second entry hides the second-oldest line, and the first line stands.
  const again = { id: 'q2', who: 'operator', text: queued.text, at: iso(start + 2 * minute), delivered: { baseline: 1 } };
  const twice = [{ who: 'operator', at: iso(start + 3 * minute), text: queued.text }, ...typed];
  assert.deepEqual(shownHistory(twice, [delivered, again]), history);
  // Both typed in one flush take their own place: the same words twice become two lines, each hidden by its own entry.
  const { queueKey, deliveredEntries } = await import('../web/lead-queue');
  assert.equal(queueKey, 'mainworks-lead-queue', 'the browser key says the product’s name');
  const pair = deliveredEntries([queued, { ...queued, id: 'q2', at: iso(start + minute) }], history);
  assert.deepEqual(pair.map(entry => entry.delivered), [{ baseline: 0 }, { baseline: 1 }]);
  assert.deepEqual(shownHistory(twice, pair).filter(line => line.text === queued.text), [], 'neither typed line shows twice');
  assert.deepEqual(deliveredEntries([queued], twice).map(entry => entry.delivered), [{ baseline: 2 }], 'lines already recorded count first');
  // Another person's same words are their own line.
  assert.deepEqual(shownHistory([{ who: 'steerer', at: iso(start), text: queued.text }], [delivered]), [{ who: 'steerer', at: iso(start), text: queued.text }]);
  // A delivered entry a day old steps aside for its history line; an unsent one never ages out.
  const old = { ...delivered, at: iso(start - 25 * 60 * minute) };
  store.set(queueKey, JSON.stringify([old, queued]));
  assert.deepEqual(readQueue(storage, start + 26 * 60 * minute), [queued]);
  assert.deepEqual(readQueue({ getItem: () => '{not json', setItem: () => {} }), [], 'an unreadable queue queues nothing');
  assert.deepEqual(readQueue({ getItem: () => { throw new Error('refused'); }, setItem: () => {} }), [], 'a browser that refuses its storage queues nothing');
  assert.deepEqual(writeQueue([queued]), [queued]);
});

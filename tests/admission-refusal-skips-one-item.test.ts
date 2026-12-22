import './helpers/temp-dirs.js';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { Engine } from '../src/engine.js';
import { mergeRecordKey, type MergeRecordEvent } from '../src/merge-writer/executor.js';
import type { Principal, Work } from '../src/model.js';
import { recordMergeEvent } from '../src/server/merge-record.js';
import type { Services } from '../src/server/routes.js';
import type { Store } from '../src/store.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { base, candidateOf, cycleConfig, iso, mergeWriterReadsFixture, sha } from './helpers/merge-writer-cycle.js';
import { useTestStore } from './helpers/test-store.js';
import { workFixture } from './helpers/work-fixture.js';

const start = Date.parse('2031-05-01T00:00:00Z');
const config = cycleConfig();
const coordinator: Principal = { id: 'writer', role: 'coordinator' };

let store: Store, engine: Engine;
useTestStore('admission-refusal-skips-one-item', { repository: 'fixture/admission-skip' }, ctx => {
  ({ store, engine } = ctx);
  engine.gitRunner = async () => ({ status: 0, stdout: '', stderr: '' });
});

async function seedApprovedItem(key: string, ageMinutes: number, dependencies: string[] = []): Promise<Work> {
  const head = sha(`head:${key}:${randomUUID()}`);
  const candidate = candidateOf(key, head, base);
  const at = iso(start);
  const work = workFixture({
    id: randomUUID(),
    key,
    title: `Item ${key}`,
    type: 'chore',
    priority: 1,
    dependencies,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }],
    stage: 'review',
    epoch: 1,
    submission: { epoch: 1, pr: 7 },
    workspaces: [{ host: 'test', path: `/fixture/${key}`, branch: candidate.branch, epoch: 1, owner: 'worker' }],
    candidate,
    observation: {
      source: 'control-plane',
      candidate,
      checks: [],
      reviews: [{ id: 1, reviewer: 'independent', sha: head, baseSha: base, policyRevision: 1, state: 'APPROVED', source: 'control-plane' }],
      merged: false,
      mergeSha: null,
      mergeable: true,
      protected: true,
      files: ['src/app.ts'],
      at,
      baseTip: base,
      mergeBase: base,
      baseTipContained: true,
    } as never,
    gates: ['ready', 'build', 'review', 'acceptance'].map(name => ({ name, passed: true, reasons: [] })),
    createdAt: iso(start - ageMinutes * 60_000),
    updatedAt: at,
    stageEnteredAt: iso(start - ageMinutes * 60_000),
  });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  return work;
}

async function seedOpenDependency(key: string): Promise<Work> {
  const dep = workFixture({ id: randomUUID(), key, title: `Dependency ${key}`, stage: 'ready', ready: true, createdAt: iso(start), updatedAt: iso(start), stageEnteredAt: iso(start) });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [dep.id, JSON.stringify(dep)]);
  return dep;
}

const realRecord = (work: Pick<Work, 'id'> & { mergeLedger?: Work['mergeLedger']; mergeAttempt?: { id: string; write: number } | null }, event: MergeRecordEvent) =>
  recordMergeEvent({ engine } as Services, coordinator, work.id, event, mergeRecordKey(work, event));

test('integration:admission-refusal-skips-one-item — a landing refused admission (unfinished dependency) is recorded on that item and the other approved item lands in the same cycle', async () => {
  const dep = await seedOpenDependency('GY-9001');
  const blocked = await seedApprovedItem('GY-9002', 30, [dep.id]);
  const other = await seedApprovedItem('GY-9003', 10);

  let tip = base;
  const held = new Set<string>([base]);
  const trials: string[] = [], pushed: string[] = [];
  const reads = mergeWriterReadsFixture({
    parallel: 1,
    now: () => start,
    fetch: async () => tip,
    merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src/app.ts'] }),
    trial: async (_mergeSha, _files, target) => { trials.push(target.key); throw new Error('a head lands without a trial'); },
    push: async (commit, expected) => { if (tip !== expected) return 'rejected'; tip = commit; held.add(commit); pushed.push(commit); return 'pushed'; },
    holds: async commit => held.has(commit),
    record: realRecord,
  });

  const loadWork = async () => (await Promise.all([dep.id, blocked.id, other.id].map(id => store.workDocument(id)))).filter((item): item is Work => !!item);
  const state = emptyDaemonState(config);
  const logs: string[] = [];
  const effects = loopEffects({ snapshot: async () => ({ work: await loadWork(), now: iso(start) }), mergeWriter: reads, persist: async () => {} });

  const first = await runCycle(config, state, effects, () => start, undefined, line => logs.push(line));
  await mergeWriterIdle(state);
  assert.equal(state.stepFailures['merge writer'], undefined, `merge writer step must not fail: ${JSON.stringify(state.stepFailures)}`);
  assert.ok(!logs.some(line => /the merge writer step failed/.test(line)), `unexpected step failure log: ${logs.join('\n')}`);
  assert.ok(first.actions.some(action => action.work === blocked.key && action.state === 'failed' && /refused admission: .*Dependency GY-9001 is unfinished/.test(action.detail)),
    `expected an admission refusal action for ${blocked.key}, got ${JSON.stringify(first.actions)}`);
  assert.ok(state.mergeWriter.refusals.some(refusal => refusal.key === blocked.key && /Dependency GY-9001 is unfinished/.test(refusal.reason)),
    `expected the refusal recorded on ${blocked.key}`);
  assert.ok(!state.mergeWriter.queue.some(entry => entry.key === blocked.key), 'the refused item is dropped from this cycle');
  assert.deepEqual(trials, [], 'no head is trialled');
  assert.ok(pushed.includes(sha(`merge:${other.candidate!.sha}`)), 'the other approved item lands in the same cycle');
  assert.equal((await store.workDocument(other.id))?.stage, 'done', 'the other item lands and finishes');
  assert.notEqual((await store.workDocument(blocked.id))?.stage, 'done', 'the refused item stays unmerged');
});

test('integration:admission-refusal-skips-one-item — reconcile-intents admission refusal (unfinished dependency) holds that item and the other approved item lands in the same cycle, then it reconciles once its dependency finishes', async () => {
  const dep = await seedOpenDependency('GY-9011');
  const blocked = await seedApprovedItem('GY-9012', 30, [dep.id]);
  const other = await seedApprovedItem('GY-9013', 10);

  // Blocked item has an open intent whose merge commit is already on main (the 12-02 GY-4681 state).
  const blockedHead = blocked.candidate!.sha;
  const blockedMerge = sha(`merge:${blockedHead}`);
  await realRecord(blocked, { kind: 'intent', head: blockedHead, baseTip: base, mergeSha: blockedMerge, risk: 'normal', at: iso(start) });

  let tip = blockedMerge;
  const held = new Set<string>([base, blockedMerge]);
  const trials: string[] = [];
  const reads = mergeWriterReadsFixture({
    parallel: 1,
    now: () => start,
    fetch: async () => tip,
    merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src/app.ts'] }),
    trial: async (_mergeSha, _files, target) => { trials.push(target.key); throw new Error('a head lands without a trial'); },
    push: async (commit, expected) => { if (tip !== expected) return 'rejected'; tip = commit; held.add(commit); return 'pushed'; },
    holds: async commit => held.has(commit),
    record: realRecord,
  });

  const loadWork = async () => (await Promise.all([dep.id, blocked.id, other.id].map(id => store.workDocument(id)))).filter((item): item is Work => !!item);
  const state = emptyDaemonState(config);
  const logs: string[] = [];
  const effects = loopEffects({
    snapshot: async () => ({ work: await loadWork(), now: iso(start) }),
    mergeWriter: reads,
    persist: async () => {},
  });

  const first = await runCycle(config, state, effects, () => start, undefined, line => logs.push(line));
  assert.equal(state.stepFailures['merge writer'], undefined, `merge writer step must not fail: ${JSON.stringify(state.stepFailures)}`);
  assert.ok(!logs.some(line => /the merge writer step failed/.test(line)), `unexpected step failure log: ${logs.join('\n')}`);
  assert.ok(first.actions.some(action => action.work === blocked.key && action.state === 'failed' && /Dependency GY-9011 is unfinished/.test(action.detail)),
    `expected refusal action for ${blocked.key}, got ${JSON.stringify(first.actions)}`);
  assert.ok(state.mergeWriter.refusals.some(refusal => refusal.key === blocked.key && /Dependency GY-9011 is unfinished/.test(refusal.reason)));

  await mergeWriterIdle(state);
  assert.deepEqual(trials, [], 'no head is trialled');
  assert.equal((await store.workDocument(other.id))?.stage, 'done', 'the other item lands in the same cycle despite the held open intent');
  assert.notEqual((await store.workDocument(blocked.id))?.stage, 'done', 'the refused item stays unmerged while dependency is unfinished');

  // Inverse: once the dependency finishes, the next cycle reconciles the previously refused item cleanly.
  const depDoc = (await store.workDocument(dep.id))!;
  depDoc.stage = 'done';
  await store.pool.query('UPDATE work_items SET document = $2 WHERE id = $1', [dep.id, JSON.stringify(depDoc)]);
  await runCycle(config, state, effects, () => start + 2000, undefined, line => logs.push(line));
  assert.equal(state.stepFailures['merge writer'], undefined);
  assert.equal((await store.workDocument(blocked.id))?.stage, 'done', 'once its dependency finishes, the item reconciles and finishes');
});

test('integration:admission-refusal-skips-one-item — transient 500 on merge-record still fails the step and queues an unconfirmed write', async () => {
  const item = await seedApprovedItem('GY-9021', 20);
  const head = item.candidate!.sha, mergeSha = sha(`merge:${head}`);
  await realRecord(item, { kind: 'intent', head, baseTip: base, mergeSha, risk: 'normal', at: iso(start) });

  const reads = mergeWriterReadsFixture({
    parallel: 1,
    now: () => start,
    fetch: async () => mergeSha,
    holds: async commit => commit === mergeSha,
    record: async () => { throw Object.assign(new Error('Mainworks refused work/merge-record (500): transient failure'), { status: 500 }); },
  });
  const state = emptyDaemonState(config);
  const effects = loopEffects({
    snapshot: async () => ({ work: [(await store.workDocument(item.id))!], now: iso(start) }),
    mergeWriter: reads,
    persist: async () => {},
  });

  await runCycle(config, state, effects, () => start, undefined, () => {});
  assert.ok(state.stepFailures['merge writer'], 'transient 500 must still report step failure');
  assert.ok(state.mergeWriter.unconfirmed?.some(entry => entry.key === item.key), 'transient 500 must queue an unconfirmed write for replay');
});

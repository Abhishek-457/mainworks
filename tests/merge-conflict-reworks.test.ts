import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun } from '../src/child-runner.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle, mergeWriterReads, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { Engine } from '../src/engine.js';
import { mergeRecordKey, type MergeRecordEvent } from '../src/merge-writer/executor.js';
import type { Principal, Work } from '../src/model.js';
import { recordMergeEvent } from '../src/server/merge-record.js';
import type { Services } from '../src/server/routes.js';
import type { Store } from '../src/store.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { cycleConfig } from './helpers/merge-writer-cycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';

const repository = 'owner/project';
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'worker-1', role: 'worker', runtime: 'claude' };
const writer: Principal = { id: 'merge-writer', role: 'coordinator', sessionKind: 'ai' };

let store: Store, engine: Engine;
useTestStore('merge-conflict-reworks', { repository, principals: [operator, worker, writer] }, ctx => { ({ store, engine } = ctx); });

async function setupConflictFixture(label: string) {
  const directory = await temporaryDirectory(label), other = join(directory, 'other');
  const { root: checkout, origin, head: baseTip } = await gitRepo({ root: join(directory, 'checkout'), files: { 'src/shared.ts': 'export const value = 1;\n' }, origin: true });
  git(directory, 'clone', '-q', origin, other);

  const created = await lifecycle(engine, operator, {
    type: 'bug',
    title: `Conflicting item (${label})`,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works', 'e2e:smoke'] }],
  }, { claim: worker, submit: {} });

  git(checkout, 'checkout', '-qb', `mainworks/${created.key.toLowerCase()}-1`);
  await writeFile(join(checkout, 'src/shared.ts'), 'export const value = 2;\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-qm', `${created.key} change`);
  const head = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'checkout', '-q', '--detach', baseTip);

  const moveMain = async (path: string, content: string) => {
    await writeFile(join(other, path), content);
    git(other, 'add', '.');
    git(other, 'commit', '-qm', `land ${path}`);
    git(other, 'push', '-q', 'origin', 'main');
    return git(other, 'rev-parse', 'HEAD');
  };

  const submitted = await engine.observe(created.id, created.revision, itemObservation(created, head, baseTip, {
    source: 'control-plane',
    files: ['src/shared.ts'],
    scopeFiles: [{ path: 'src/shared.ts', status: 'modified', sha: null, additions: 1, deletions: 1, binary: false }],
    reviews: [{ id: 1, reviewer: 'reviewer-1', state: 'APPROVED', sha: head, baseSha: baseTip, submittedAt: new Date().toISOString() }],
  }));
  assert.equal(submitted.stage, 'test', 'item starts in test awaiting its merge trial');

  const config = cycleConfig({ run: { mergeWriter: { deployKeyFile: join(directory, 'unused-key') } } });
  const record: MergeWriterReads['record'] = (item, event: MergeRecordEvent) =>
    recordMergeEvent({ engine } as unknown as Services, writer, item.id, event, mergeRecordKey(item, event));
  let trialCalls = 0;
  const reads = mergeWriterReads(config, checkout, defaultChildRun, {
    base: join(directory, 'managed'),
    trial: async () => { trialCalls++; throw new Error('a conflicting head must not enter trial'); },
    record,
  });
  reads.itemPreviews = undefined;
  const state = emptyDaemonState(config);
  const reworkOnPlane = (target: Work, reason: string, binding?: string) =>
    engine.execute(operator, 'rework', target.id, { reason, previousWorkerStopped: true, ...(binding ? { binding } : {}) }, randomUUID());
  let clock = Date.now();
  const runCycle = async (reworkImpl = reworkOnPlane) => {
    clock += 1000;
    const current = (await store.workItem(created.id))!;
    await mergeWriterStep({
      state,
      config,
      effects: { mergeWriter: reads, persist: async () => {}, rework: reworkImpl },
      now: () => clock,
      snapshot: { work: [current] },
      performed: [],
    } as unknown as Cycle);
    await mergeWriterIdle(state);
    return (await store.workItem(created.id))!;
  };
  return { origin, head, baseTip, workId: created.id, key: created.key, state, reads, record, moveMain, runCycle, reworkOnPlane, trialCalls: () => trialCalls };
}

test('integration:merge-conflict-reworks — a head conflicting with main moves to build within one cycle naming the conflicting file', { timeout: 60_000 }, async () => {
  const f = await setupConflictFixture('merge-conflict-reworks-one-cycle');
  const mainTip = await f.moveMain('src/shared.ts', 'export const value = 99;\n');

  const after = await f.runCycle();

  assert.equal(after.stage, 'build', 'a trial refusal for a merge conflict moves the item to build within one cycle');
  assert.equal(after.reworkRequested, true, 'rework is requested without any Lead action');
  assert.equal(after.mergeLedger?.state, 'refused');
  assert.equal(after.mergeLedger?.refusal?.cause, 'conflict');
  assert.match(after.lastRework?.reason ?? '', /src\/shared\.ts/, 'rework reason names the conflicting file');
  assert.match(after.lastRework?.reason ?? '', new RegExp(`sync ${f.key}`), 'rework reason instructs Builder to sync');
  assert.equal(f.trialCalls(), 0, 'no trial runs on a conflicting merge');
  assert.equal(git(f.origin, 'rev-parse', 'main'), mainTip, 'nothing is pushed to main');
});

test('integration:merge-conflict-reworks — a kept passing trial that conflicts after main moves also returns to build within one cycle', { timeout: 60_000 }, async () => {
  const f = await setupConflictFixture('merge-conflict-reworks-kept-trial');
  const current = (await store.workItem(f.workId))!;
  const mergeSha = f.head;
  await f.record(current, { kind: 'intent', head: f.head, baseTip: f.baseTip, mergeSha, risk: 'normal', at: new Date().toISOString() });
  await f.record(current, {
    kind: 'trial', head: f.head, baseTip: f.baseTip, mergeSha, outcome: 'verdict',
    build: 'pass', tests: { passed: 1, failed: [], files: 1 }, files: ['tests/item.test.ts'],
    proofs: { 'unit:item-works': { executed: 1, failed: 0 }, 'e2e:smoke': { executed: 1, failed: 0 } }, durationMs: 1, attempts: [],
  });
  await f.record(current, { kind: 'refused', head: f.head, reason: 'trial passed ahead of review', cause: 'ahead-of-review' });

  const mainTip = await f.moveMain('src/shared.ts', 'export const value = 42;\n');
  const after = await f.runCycle();

  assert.equal(after.stage, 'build', 'pushPassedTrial conflict moves the item to build within one cycle');
  assert.equal(after.reworkRequested, true);
  assert.equal(after.mergeLedger?.refusal?.cause, 'conflict');
  assert.match(after.lastRework?.reason ?? '', /src\/shared\.ts/, 'rework reason names the conflicting file');
  assert.equal(git(f.origin, 'rev-parse', 'main'), mainTip);
});

test('integration:merge-conflict-reworks — a transient rework failure retries and still moves the item to build on the next cycle', { timeout: 60_000 }, async () => {
  const f = await setupConflictFixture('merge-conflict-reworks-retry');
  await f.moveMain('src/shared.ts', 'export const value = 7;\n');

  const first = await f.runCycle(async () => { throw new Error('transient 503'); });
  assert.equal(first.stage, 'test', 'item stays in test while rework failed transiently');
  assert.equal(first.reworkRequested, false);

  const second = await f.runCycle();
  assert.equal(second.stage, 'build', 'next cycle retries the owed rework and moves the item to build');
  assert.equal(second.reworkRequested, true);
  assert.match(second.lastRework?.reason ?? '', /src\/shared\.ts/);
});

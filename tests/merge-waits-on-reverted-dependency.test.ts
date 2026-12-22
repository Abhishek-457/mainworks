import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bootstrapGate, runGate } from '../src/batch-gate.js';
import { buildBoard } from '../src/model/board.js';
import { defaultChildRun } from '../src/child-runner.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle, mergeWriterReads, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { Engine } from '../src/engine.js';
import { mergeRecordKey, type MergeRecordEvent, type MergeTrialRun } from '../src/merge-writer/executor.js';
import type { RelandInput } from '../src/merge-writer/serve-revert.js';
import type { Principal, Work } from '../src/model.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { recordMergeEvent } from '../src/server/merge-record.js';
import type { Services } from '../src/server/routes.js';
import type { Store } from '../src/store.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { cycleConfig, mergeTrialRunFixture } from './helpers/merge-writer-cycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';

// GY-5282: a submitted item whose dependency the batch gate reverted stays out of the merge queue
// until that dependency merges again (here, through the re-land the gate files).

const repository = 'owner/project';
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'worker-1', role: 'worker', runtime: 'claude' };
const writer: Principal = { id: 'merge-writer', role: 'coordinator', sessionKind: 'ai' };

let store: Store, engine: Engine;
useTestStore('merge-waits-on-reverted-dependency', { repository, principals: [operator, worker, writer] }, ctx => { ({ store, engine } = ctx); });

test('integration:merge-waits-on-reverted-dependency — with B depending on A, approved B is not pushed while the batch gate\'s revert of A stands and names A; once A merges again through its re-land, B is pushed in the next pass', { timeout: 120_000 }, async () => {
  const directory = await temporaryDirectory('reverted-dependency');
  const { root: checkout, origin, head: baseTip } = await gitRepo({ root: join(directory, 'checkout'), origin: true, files: {
    'mainworks.json': JSON.stringify({ featureMap: [], gate: { core: [] } }), 'e2e/cases/case-a.json': '{}', 'e2e/cases/case-b.json': '{}', 'src/shared.ts': 'export const value = 1;\n',
  } });
  engine.gitRunner = gitRunnerFor(checkout);

  /** Commits `files` on `from` and observes the result as `id`'s approved, control-plane head. */
  const observeHead = async (id: string, from: string, files: Record<string, string>) => {
    const created = (await store.workItem(id))!;
    git(checkout, 'checkout', '-qb', `mainworks/${created.key.toLowerCase()}-${created.epoch}`, from);
    for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(checkout, path)), { recursive: true }); await writeFile(join(checkout, path), text); }
    git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', `${created.key} change`);
    const head = git(checkout, 'rev-parse', 'HEAD'), base = git(origin, 'rev-parse', 'main');
    git(checkout, 'checkout', '-q', '--detach', from);
    await engine.observe(created.id, created.revision, itemObservation(created, head, base, {
      source: 'control-plane', files: Object.keys(files),
      scopeFiles: Object.keys(files).map(path => ({ path, status: 'added' as const, sha: null, additions: 1, deletions: 0, binary: false })),
      reviews: [{ id: 1, reviewer: 'reviewer-1', state: 'APPROVED', sha: head, baseSha: base, submittedAt: new Date().toISOString() }],
    }));
    return head;
  };
  const file = (input: Record<string, unknown>) => lifecycle(engine, operator, { type: 'bug', ...input }, { claim: worker, submit: {} });

  const config = cycleConfig({ run: { mergeWriter: { deployKeyFile: join(directory, 'unused-key') } } });
  const record: MergeWriterReads['record'] = (item, event: MergeRecordEvent) =>
    recordMergeEvent({ engine } as unknown as Services, writer, item.id, event, mergeRecordKey(item, event));
  const reads = mergeWriterReads(config, checkout, defaultChildRun, { base: join(directory, 'managed'), record, trial: async () => { throw new Error('a head lands without a trial'); } });
  reads.itemPreviews = undefined;
  const state = emptyDaemonState(config);
  const ids: string[] = [];
  /** One loop pass of the merge writer over every item filed so far. */
  const pass = async () => {
    const work = await Promise.all(ids.map(async id => (await store.workItem(id))!));
    await mergeWriterStep({ state, config, effects: { mergeWriter: reads, persist: async () => {} }, now: Date.now, snapshot: { work }, performed: [] } as unknown as Cycle);
    await mergeWriterIdle(state);
    return Promise.all(ids.map(async id => (await store.workItem(id))!));
  };

  // A (Map 1/5) lands.
  const a = await file({ title: 'Map 1/5', criteria: [{ id: 'AC-1', text: 'a works', proofs: ['e2e:case-a'] }] });
  ids.push(a.id);
  const aHead = await observeHead(a.id, baseTip, { 'src/a.ts': 'broken\n' });
  assert.equal((await pass())[0]!.stage, 'done', 'A lands');

  // B (Map 3/5) depends on A; its head contains A's. It is approved, then the batch gate reverts A.
  const b = await file({ title: 'Map 3/5', dependencies: [a.id], criteria: [{ id: 'AC-1', text: 'b works', proofs: ['e2e:case-b'] }] });
  ids.push(b.id);
  const bHead = await observeHead(b.id, aHead, { 'src/b.ts': 'ok\n' });
  let relandInput: RelandInput | null = null, relandId = '';
  const gateReads = { ...reads, git: reads.git!,
    trial: (async (commit, _files, item) => {
      const broken = git(checkout, 'ls-tree', '--name-only', commit, 'src/').split('\n').includes('src/a.ts') && git(checkout, 'show', `${commit}:src/a.ts`) === 'broken';
      return mergeTrialRunFixture({ e2e: item.criteria.flatMap(criterion => criterion.proofs).map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: proof === 'e2e:case-a' && broken ? 1 : 0 })) } as unknown as MergeTrialRun);
    }) as MergeWriterReads['trial'],
    // The gate files the re-land as the control plane would: a real item depending on A.
    createWork: async (input: RelandInput) => { relandInput = input; const filed = await file({ title: input.title, dependencies: input.dependencies, criteria: input.criteria }); relandId = filed.id; return { key: filed.key }; } };
  const outcome = await runGate(batchGatePorts(gateReads, [(await store.workItem(a.id))!]), bootstrapGate(repository, baseTip));
  assert.equal(outcome.outcome === 'reverted' && outcome.culprit, a.key, 'the batch gate reverts A');
  const reverted = git(origin, 'rev-parse', 'main');
  assert.deepEqual(git(origin, 'ls-tree', '--name-only', reverted, 'src/').split('\n'), ['src/shared.ts'], 'main no longer holds A');
  assert.ok(relandInput && relandId, 'the gate files A\'s re-land');

  // B is approved and due, but A is reverted: the merge writer does not push it and names A.
  const [, held] = await pass();
  assert.equal(git(origin, 'rev-parse', 'main'), reverted, 'nothing is pushed while A stays reverted');
  assert.notEqual(held!.stage, 'done');
  assert.equal(held!.mergeLedger?.state ?? null, null, 'B gets no merge intent');
  const waiting = state.mergeWriter.queue.find(entry => entry.key === b.key);
  assert.ok(waiting, 'B stays listed in the merge queue');
  assert.match(waiting!.waiting ?? '', new RegExp(`\\b${a.key}\\b`), 'the queue names A as what B waits for');
  assert.equal(git(origin, 'rev-parse', 'main'), reverted);
  // GY-5459: so does the board the pages read — B is Held behind A until A lands again, never overdue.
  const boardEntry = async (key: string) => Object.values(buildBoard(await Promise.all(ids.map(async id => (await store.workItem(id))!)) as Work[], Date.now()).groups).flat().find(entry => entry.key === key)!;
  assert.deepEqual((await boardEntry(b.key)).held, { key: a.key }, 'the board names the reverted dependency that keeps B out of the queue');
  assert.equal((await boardEntry(b.key)).does, `Held: ${a.key} was reverted; merges after ${a.key} lands again`);

  // A merges again through its re-land (fixed); that pass lands it, and B waits for the next.
  ids.push(relandId);
  await observeHead(relandId, reverted, { 'src/a.ts': 'fixed\n' });
  const [, stillHeld, reland] = await pass();
  assert.equal(reland!.stage, 'done', 'the re-land of A is not held by its own dependency on A');
  assert.notEqual(stillHeld!.stage, 'done');
  // GY-5459: A is back on main, so the board holds nothing back any more.
  assert.equal((await boardEntry(b.key)).held, undefined, 'the board no longer holds B once A landed again');

  // The next pass pushes B.
  const [, landed] = await pass();
  assert.equal(landed!.stage, 'done', 'B is pushed once A merged again');
  const main = git(origin, 'rev-parse', 'main');
  assert.deepEqual(git(origin, 'ls-tree', '--name-only', main, 'src/').split('\n').sort(), ['src/a.ts', 'src/b.ts', 'src/shared.ts']);
  assert.equal(git(checkout, 'merge-base', '--is-ancestor', bHead, main) === '', true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bootstrapGate, runGate } from '../src/batch-gate.js';
import { defaultChildRun } from '../src/child-runner.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle, mergeWriterReads, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { Engine } from '../src/engine.js';
import { mergeRecordKey, type MergeRecordEvent, type MergeTrialRun } from '../src/merge-writer/executor.js';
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

// The per-head merge trial is gone: an approved head lands on main's tip in the cycle that finds it,
// and the batch gate on main's tip is the only test of merged code.

const repository = 'owner/project';
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'worker-1', role: 'worker', runtime: 'claude' };
const writer: Principal = { id: 'merge-writer', role: 'coordinator', sessionKind: 'ai' };

let store: Store, engine: Engine;
useTestStore('approved-head-lands-without-trial', { repository, principals: [operator, worker, writer] }, ctx => { ({ store, engine } = ctx); });

const baseFiles = {
  'mainworks.json': JSON.stringify({ featureMap: [], gate: { core: [] } }),
  'e2e/cases/case-a.json': '{}', 'e2e/cases/case-b.json': '{}', 'e2e/cases/case-c.json': '{}',
  'src/shared.ts': 'export const value = 1;\n',
};

async function world(label: string) {
  const directory = await temporaryDirectory(label), other = join(directory, 'other');
  const { root: checkout, origin, head: baseTip } = await gitRepo({ root: join(directory, 'checkout'), files: baseFiles, origin: true });
  git(directory, 'clone', '-q', origin, other);
  git(other, 'config', 'user.name', 't'); git(other, 'config', 'user.email', 't@t');
  // The control plane reads whether main holds a merge from the same checkout the merge writer fetches into.
  engine.gitRunner = gitRunnerFor(checkout);

  /** An approved, submitted item whose head (on the base) writes `files`. */
  const approved = async (name: string, files: Record<string, string>) => {
    const created = await lifecycle(engine, operator, { type: 'bug', title: `Change ${name} (${label})`, criteria: [{ id: 'AC-1', text: `${name} works`, proofs: [`e2e:case-${name}`] }] }, { claim: worker, submit: {} });
    git(checkout, 'checkout', '-qb', `mainworks/${created.key.toLowerCase()}-1`, baseTip);
    for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(checkout, path)), { recursive: true }); await writeFile(join(checkout, path), text); }
    git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', `${created.key} change`);
    const head = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'checkout', '-q', '--detach', baseTip);
    await engine.observe(created.id, created.revision, itemObservation(created, head, baseTip, {
      source: 'control-plane', files: Object.keys(files),
      scopeFiles: Object.keys(files).map(path => ({ path, status: 'added' as const, sha: null, additions: 1, deletions: 0, binary: false })),
      reviews: [{ id: 1, reviewer: 'reviewer-1', state: 'APPROVED', sha: head, baseSha: baseTip, submittedAt: new Date().toISOString() }],
    }));
    return { id: created.id, key: created.key, head };
  };
  const moveMain = async (path: string, content: string) => {
    await writeFile(join(other, path), content);
    git(other, 'add', '.'); git(other, 'commit', '-qm', `land ${path}`); git(other, 'push', '-q', 'origin', 'main');
    return git(other, 'rev-parse', 'HEAD');
  };

  const config = cycleConfig({ run: { mergeWriter: { deployKeyFile: join(directory, 'unused-key') } } });
  const record: MergeWriterReads['record'] = (item, event: MergeRecordEvent) =>
    recordMergeEvent({ engine } as unknown as Services, writer, item.id, event, mergeRecordKey(item, event));
  let trials = 0;
  const reads = mergeWriterReads(config, checkout, defaultChildRun, { base: join(directory, 'managed'), record,
    trial: async () => { trials++; throw new Error('a head lands without a trial'); } });
  reads.itemPreviews = undefined;
  const state = emptyDaemonState(config);
  const rework = (target: Work, reason: string, binding?: string) =>
    engine.execute(operator, 'rework', target.id, { reason, previousWorkerStopped: true, ...(binding ? { binding } : {}) }, randomUUID());
  /** One loop cycle of the merge writer over the items `ids`. */
  const cycle = async (ids: string[]) => {
    const work = await Promise.all(ids.map(async id => (await store.workItem(id))!));
    await mergeWriterStep({ state, config, effects: { mergeWriter: reads, persist: async () => {}, rework }, now: Date.now, snapshot: { work }, performed: [] } as unknown as Cycle);
    await mergeWriterIdle(state);
    return Promise.all(ids.map(async id => (await store.workItem(id))!));
  };
  return { checkout, origin, baseTip, reads, approved, moveMain, cycle, trials: () => trials };
}

test('e2e:approved-head-lands-without-trial — two approved heads land on main\'s tip in one cycle with no trial, then the batch gate on main finds the one that breaks a check, reverts only it and files its re-land naming that check, keeping the other merged', { timeout: 120_000 }, async () => {
  const w = await world('lands-without-trial');
  const good = await w.approved('a', { 'src/a.ts': 'ok\n' });
  const broken = await w.approved('b', { 'src/b.ts': 'broken\n' });

  const [a, b] = await w.cycle([good.id, broken.id]);
  assert.equal(w.trials(), 0, 'no merge trial runs for either head');
  for (const item of [a!, b!]) {
    assert.equal(item.stage, 'done', `${item.key} reaches done within one cycle`);
    assert.equal(item.mergeLedger?.state, 'reconciled');
  }
  const merged = git(w.origin, 'rev-parse', 'main');
  assert.deepEqual(git(w.origin, 'ls-tree', '--name-only', merged, 'src/').split('\n').sort(), ['src/a.ts', 'src/b.ts', 'src/shared.ts'], 'both heads are on main');

  // The batch gate on main's tip is the only test: src/b.ts holding `broken` fails the case its item binds.
  const filed: { title: string; description: string; key: string }[] = [];
  const gateTrial: MergeWriterReads['trial'] = async (commit, _files, item) => {
    const proofs = item.criteria.flatMap(criterion => criterion.proofs);
    const broke = (await w.reads.git!(['ls-tree', '-r', '--name-only', commit, 'src'])).split('\n').filter(Boolean)
      .filter(file => /^src\/[a-z]\.ts$/.test(file)).filter(file => git(w.checkout, 'show', `${commit}:${file}`) === 'broken').map(file => `e2e:case-${file.slice(4, 5)}`);
    return mergeTrialRunFixture({ e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: broke.includes(proof) ? 1 : 0 })) } as unknown as MergeTrialRun);
  };
  const gateReads = { ...w.reads, git: w.reads.git!, trial: gateTrial, createWork: async (input: { title: string; description: string }, key: string) => { filed.push({ title: input.title, description: input.description, key }); return { key: `GY-${900 + filed.length}` }; } };
  const record = bootstrapGate(repository, w.baseTip);
  const outcome = await runGate(batchGatePorts(gateReads, [a!, b!]), record);
  assert.equal(outcome.outcome, 'reverted');
  assert.equal(outcome.outcome === 'reverted' && outcome.culprit, broken.key, 'only the breaking head is the culprit');
  assert.equal(outcome.outcome === 'reverted' && outcome.check, 'e2e:case-b');
  const main = git(w.origin, 'rev-parse', 'main');
  assert.match(git(w.checkout, 'log', '-1', '--format=%s', main), new RegExp(`^Revert "Merge ${broken.key}`));
  assert.deepEqual(git(w.origin, 'ls-tree', '--name-only', main, 'src/').split('\n').sort(), ['src/a.ts', 'src/shared.ts'], 'the other head stays merged');
  const reland = filed.find(entry => entry.title.startsWith(`Re-land ${broken.key}`));
  assert.ok(reland, 'the reverted head is returned as its re-land item');
  assert.match(reland!.description, /case-b/, 'the re-land names the failing check');
  assert.equal(filed.some(entry => entry.title.startsWith(`Re-land ${good.key}`)), false);
});

test('e2e:approved-head-lands-without-trial — a head that no longer merges cleanly is returned for rework naming the conflicting paths and is not pushed', { timeout: 60_000 }, async () => {
  const w = await world('conflict-without-trial');
  const item = await w.approved('c', { 'src/shared.ts': 'export const value = 2;\n' });
  const tip = await w.moveMain('src/shared.ts', 'export const value = 99;\n');

  const [after] = await w.cycle([item.id]);
  assert.equal(w.trials(), 0, 'no trial runs for a conflicting head');
  assert.equal(after!.reworkRequested, true, 'the head is returned for rework in the same cycle');
  assert.equal(after!.mergeLedger?.refusal?.cause, 'conflict');
  assert.match(after!.lastRework?.reason ?? '', /src\/shared\.ts/, 'the rework names the conflicting path');
  assert.equal(git(w.origin, 'rev-parse', 'main'), tip, 'nothing is pushed');
});

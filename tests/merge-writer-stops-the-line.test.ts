import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bootstrapGate, gateRecordPath, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import { defaultChildRun } from '../src/child-runner.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle, mergeWriterReads, mergeWriterStep, mergeWriterSummary, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { Engine } from '../src/engine.js';
import { mergeRecordKey, type MergeRecordEvent } from '../src/merge-writer/executor.js';
import type { Principal, Work } from '../src/model.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { recordMergeEvent } from '../src/server/merge-record.js';
import type { Services } from '../src/server/routes.js';
import type { Store } from '../src/store.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { cycleConfig } from './helpers/merge-writer-cycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';

// GY-5632: stop the line. While main's release check last failed a case (or held), the merge writer
// lands only priority-0 heads; every other approved head waits in the queue with its review intact and
// lands, in queue order, on the first cycle after the check verifies main.

const repository = 'owner/project';
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'worker-1', role: 'worker', runtime: 'claude' };
const writer: Principal = { id: 'merge-writer', role: 'coordinator', sessionKind: 'ai' };

let store: Store, engine: Engine;
useTestStore('merge-writer-stops-the-line', { repository, principals: [operator, worker, writer] }, ctx => { ({ store, engine } = ctx); });

async function world(label: string) {
  const directory = await temporaryDirectory(label);
  const { root: checkout, origin, head: baseTip } = await gitRepo({ root: join(directory, 'checkout'), files: { 'mainworks.json': '{}', 'src/shared.ts': 'export const value = 1;\n' }, origin: true });
  engine.gitRunner = gitRunnerFor(checkout);
  const ids: string[] = [];
  /** An approved, submitted head of priority `priority` writing its own file. */
  const approved = async (name: string, priority: number, { title = `Change ${name} (${label})`, text = `${name} works` } = {}) => {
    const created = await lifecycle(engine, operator, { type: 'bug', priority, title, criteria: [{ id: 'AC-1', text, proofs: [`e2e:case-${name}`] }] }, { claim: worker, submit: {} });
    const files = { [`src/${name}.ts`]: `export const ${name} = 1;\n` };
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
    ids.push(created.id);
    return created.key;
  };
  const config = cycleConfig({ run: { mergeWriter: { deployKeyFile: join(directory, 'unused-key') } } });
  const record: MergeWriterReads['record'] = (item, event: MergeRecordEvent) => recordMergeEvent({ engine } as unknown as Services, writer, item.id, event, mergeRecordKey(item, event));
  const reads = mergeWriterReads(config, checkout, defaultChildRun, { base: join(directory, 'managed'), record, trial: async () => { throw new Error('a head lands without a trial'); } });
  reads.itemPreviews = undefined;
  reads.gate = { root: checkout, repository };
  const state = emptyDaemonState(config);
  const gate = (lastOutcome: GateRecord['lastOutcome'], held: GateRecord['held'] = null) => writeGateRecord(gateRecordPath(checkout), { ...bootstrapGate(repository, baseTip), lastOutcome, held });
  /** One loop cycle of the merge writer; answers the keys of the items main now holds, in landing order. */
  const cycle = async () => {
    const work: Work[] = await Promise.all(ids.map(async id => (await store.workItem(id))!));
    await mergeWriterStep({ state, config, effects: { mergeWriter: reads, persist: async () => {}, rework: async () => {} }, now: Date.now, snapshot: { work }, performed: [] } as unknown as Cycle);
    await mergeWriterIdle(state);
    return git(origin, 'log', '--first-parent', '--reverse', '--format=%s', `${baseTip}..main`).split('\n').filter(Boolean).map(subject => /GY-\d+/.exec(subject)?.[0]);
  };
  const items = async () => Promise.all(ids.map(async id => (await store.workItem(id))!));
  return { gate, approved, cycle, items, state, baseTip };
}

const at = () => new Date().toISOString();

test('unit:merge-writer-stops-the-line — with main red only the priority-0 head lands, the rest wait approved and land in queue order once main verifies', { timeout: 120_000 }, async () => {
  const w = await world('stops-the-line');
  const p1 = await w.approved('one', 1), p2 = await w.approved('two', 2), p3 = await w.approved('three', 3), p0 = await w.approved('zero', 0);
  await w.gate({ tip: w.baseTip, outcome: 'reverted', reason: 'reverted GY-9 for failing e2e:smoke', finishedAt: at(), cases: { smoke: 'fail', other: 'pass' } });

  assert.deepEqual(await w.cycle(), [p0], 'only the priority-0 head lands while main is red');
  const waiting = await w.items();
  for (const item of waiting.filter(entry => entry.key !== p0)) {
    assert.notEqual(item.stage, 'done', `${item.key} waits`);
    assert.equal(item.gates.find(entry => entry.name === 'review')?.passed, true, `${item.key} keeps its review`);
    assert.equal(item.reworkRequested ?? false, false, `${item.key} is not returned to a worker`);
  }
  const queue = mergeWriterSummary(w.state.mergeWriter).queue;
  assert.deepEqual(queue.map(entry => entry.key), [p1, p2, p3], 'the waiting heads stay queued in priority order');
  for (const entry of queue) assert.match((entry as { waiting?: string }).waiting ?? '', /main red \(smoke\)/, `${entry.key} names why it waits`);

  assert.deepEqual(await w.cycle(), [p0], 'a second red cycle still lands nothing else');

  await w.gate({ tip: w.baseTip, outcome: 'verified', reason: null, finishedAt: at(), cases: { smoke: 'pass' } });
  assert.deepEqual(await w.cycle(), [p0, p1, p2, p3], 'once main verifies the queued heads land in queue order on the next cycle');
});

test('unit:merge-writer-stops-the-line — the gate\'s own repair, a base repair and a hotfix land while main is red, whatever their priority', { timeout: 120_000 }, async () => {
  const w = await world('stops-the-line-repairs');
  const plain = await w.approved('plain', 1);
  const repair = await w.approved('repair', 1, { text: 'main verifies again (batch-gate-repaired)' });
  const base = await w.approved('base', 2, { title: 'Base branch main fails build test: smoke' });
  const hotfix = await w.approved('hotfix', 3, { title: 'Hotfix: smoke on main' });
  await w.gate({ tip: w.baseTip, outcome: 'reverted', reason: 'reverted GY-9 for failing e2e:smoke', finishedAt: at(), cases: { smoke: 'fail' } });
  const landed = await w.cycle();
  assert.deepEqual([...landed].sort(), [repair, base, hotfix].sort(), 'the repairs and the hotfix land; the plain priority-1 head waits');
  assert.ok(!landed.includes(plain));
});

test('unit:merge-writer-stops-the-line — a held release check stops the line too; with a verified main every approved head lands as today', { timeout: 120_000 }, async () => {
  const held = await world('stops-the-line-held');
  const h1 = await held.approved('one', 1), h0 = await held.approved('zero', 0);
  await held.gate({ tip: held.baseTip, outcome: 'held', reason: 'e2e:smoke failed on newest main and no batch merge caused it', finishedAt: at() }, { tip: held.baseTip, reason: 'e2e:smoke failed on newest main and no batch merge caused it', at: at() });
  assert.deepEqual(await held.cycle(), [h0], 'a held check lands only the priority-0 head');
  assert.ok((await held.items()).find(item => item.key === h1)?.stage !== 'done');

  const green = await world('stops-the-line-green');
  const g2 = await green.approved('two', 2), g1 = await green.approved('one', 1);
  await green.gate({ tip: green.baseTip, outcome: 'verified', reason: 'e2e:known fails on the verified commit too', finishedAt: at(), cases: { smoke: 'pass', known: 'fail' } });
  assert.deepEqual(await green.cycle(), [g1, g2], 'a verified main lands every approved head in one cycle');
});

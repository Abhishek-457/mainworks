import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeQueue } from '../src/merge-writer/executor.js';
import { effectivePriority } from '../src/model/merge-queue.js';
import { livenessOf } from '../src/model-boundary/liveness.js';
import { evaluate } from '../src/model-boundary/gates.js';
import type { Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-3695 / GY-4985: the merge queue ages — a head counts one priority level higher per full hour it has waited for its trial, down to 0 so every head competes by wait time after an hour.

const start = Date.parse('2030-04-01T00:00:00Z');
const minute = 60_000;
const iso = (at: number) => new Date(at).toISOString();
const candidate = (n: number, at: number) => ({ sha: `${n}`.padStart(40, 'a'), baseSha: 'b'.repeat(40), pr: n, branch: `mainworks/gy-${n}-1`, author: 'worker', createdAt: iso(at) });
const head = (n: number, priority: number, submittedAt: number, title = `Feature ${n}`): Work => workFixture({ id: `w${n}`, key: `GY-${n}`, title, priority, stage: 'build', createdAt: iso(submittedAt), stageEnteredAt: iso(submittedAt), updatedAt: iso(submittedAt),
  submission: { epoch: 1, pr: n }, candidate: candidate(n, submittedAt), observation: { source: 'control-plane', candidate: candidate(n, submittedAt), merged: false } as any, gates: [{ name: 'build', passed: true, reasons: [] }, { name: 'review', passed: true, reasons: [] }] });
const order = (work: Work[], now = start) => mergeQueue(work, {}, now).queue.map(entry => entry.key);

test('unit:merge-queue-ages — a priority 2 head that waited 61 minutes is trialled before a fresh priority 1 head', () => {
  assert.deepEqual(order([head(2, 1, start), head(1, 2, start - 61 * minute)]), ['GY-1', 'GY-2']);
  // Under a full hour it has not aged yet.
  assert.deepEqual(order([head(2, 1, start), head(1, 2, start - 59 * minute)]), ['GY-2', 'GY-1']);
});

test('unit:merge-queue-ages — a priority 3 head that waited 121 minutes is trialled before a fresh priority 1 head', () => {
  assert.deepEqual(order([head(2, 1, start), head(1, 3, start - 121 * minute)]), ['GY-1', 'GY-2']);
});

test('unit:merge-queue-ages — aging lowers priority by 1 per hour down to 0, so a long-waiting head beats a fresh priority 0 head', () => {
  assert.deepEqual(order([head(1, 3, start - 600 * minute), head(2, 1, start - 300 * minute), head(3, 0, start)]), ['GY-1', 'GY-2', 'GY-3']);
  assert.equal(effectivePriority(3, 600 * minute), 0);
  assert.equal(effectivePriority(0, 600 * minute), 0);
  assert.equal(effectivePriority(2, 61 * minute), 1);
  assert.equal(effectivePriority(1, 60 * minute), 0);
});

test('unit:merge-queue-ages — equal effective priority falls back to oldest first, and the queue shows each wait and effective priority', () => {
  const queue = mergeQueue([head(2, 1, start - 10 * minute), head(1, 2, start - 70 * minute), head(3, 1, start)], {}, start).queue;
  assert.deepEqual(queue.map(entry => entry.key), ['GY-1', 'GY-2', 'GY-3']);
  assert.deepEqual(queue.map(entry => [entry.waitingMs, entry.priority]), [[70 * minute, 1], [10 * minute, 1], [0, 1]]);
});

test('unit:merge-queue-ages — a queued head (push still owed, its e2e proof judged on main by the batch gate) is a wait on the merge writer that goes stale only after 2 hours', () => {
  const base = head(1, 2, start);
  const item = { ...base, observation: { ...base.observation!, reviews: [] }, stage: 'review', epoch: 1, criteria: [{ id: 'AC-1', text: 'Specified work', proofs: ['e2e:fixture'] }], policy: { checks: [], review: true } } as Work, sha = item.candidate!.sha.slice(0, 12);
  // GY-5129: the acceptance gate is the real one. No trial runs a head before it lands, so an e2e: proof never refuses acceptance
  // on a control-plane head; a hand-written refusal for it made the head look stuck on a proof no producer may run.
  const acceptance = evaluate(item, [item], new Date(start)).gates.find(gate => gate.name === 'acceptance')!;
  assert.deepEqual([acceptance.passed, acceptance.reasons], [true, []]);
  item.gates.push({ name: 'test', passed: false, reasons: [`merge writer has not trialled ${sha} on bbbbbbbbbbbb`] }, acceptance,
    { name: 'merge', passed: false, reasons: [`merge writer has not pushed ${sha}`] });
  const at = (minutes: number) => livenessOf(item, [item], new Date(start + minutes * minute));
  assert.deepEqual([at(61).obligation?.owner, at(61).obligation?.dueAt, at(61).violation], ['merge-writer', iso(start + 120 * minute), null], JSON.stringify(at(61)));
  assert.equal(at(121).violation?.class, 'stale-wait', 'past 2 hours the wait is stale');
});

test('e2e:old-head-is-not-starved — one priority 2 head among a steady stream of priority 1 heads is trialled within 70 simulated minutes', () => {
  // Stub trial: one slot, 10 minutes per trial; a new priority 1 head arrives every 5 minutes from the start.
  const trialMs = 10 * minute, arrivalMs = 5 * minute;
  const waiting: Work[] = [head(1, 2, start)];
  let next = 2, arrived = start;
  let trialledAt: number | null = null;
  for (let now = start; now <= start + 180 * minute && trialledAt === null; now += trialMs) {
    while (arrived <= now) { waiting.push(head(next++, 1, arrived + 1000)); arrived += arrivalMs; }
    const picked = mergeQueue(waiting, {}, now).next!;
    waiting.splice(waiting.indexOf(picked), 1);
    if (picked.key === 'GY-1') trialledAt = now;
  }
  assert.ok(trialledAt !== null, 'the priority 2 head was never trialled');
  assert.ok(trialledAt - start <= 70 * minute, `the priority 2 head waited ${(trialledAt - start) / minute} minutes`);
});

test('e2e:old-head-is-not-starved — a priority 1 head is not starved by priority 0 Hotfix heads, while base and batch-gate repairs still trial first', () => {
  // AC-1: one trial slot (10 min per trial), a priority 1 head submitted first, and priority 0 'Hotfix: ...' heads every 10 minutes.
  const trialMs = 10 * minute, arrivalMs = 10 * minute;
  const waiting: Work[] = [head(1, 1, start)];
  let next = 2, arrived = start;
  let trialledAt: number | null = null;
  for (let now = start; now <= start + 180 * minute && trialledAt === null; now += trialMs) {
    while (arrived <= now) { waiting.push(head(next++, 0, arrived + 1000, `Hotfix: urgent ${next}`)); arrived += arrivalMs; }
    const picked = mergeQueue(waiting, {}, now).next!;
    waiting.splice(waiting.indexOf(picked), 1);
    if (picked.key === 'GY-1') trialledAt = now;
  }
  assert.ok(trialledAt !== null, 'the priority 1 head was never trialled');
  assert.ok(trialledAt - start <= 70 * minute, `the priority 1 head waited ${(trialledAt - start) / minute} minutes`);

  // AC-2: base-branch repair and batch-gate repair still trial ahead of every other queued head, however long they waited.
  const oldP1 = head(10, 1, start - 600 * minute, 'Old feature');
  const oldP0 = head(11, 0, start - 600 * minute, 'Old priority 0');
  const oldHotfix = head(12, 0, start - 600 * minute, 'Hotfix: old hotfix');
  const baseRepair = head(13, 2, start, 'Base branch main fails test test: tests/x.test.ts');
  const gateRepair: Work = {
    ...head(14, 2, start, 'Repair batch gate'),
    criteria: [{ id: 'AC-1', text: 'Batch gate is repaired', proofs: ['unit:batch-gate-repaired'] }],
  };
  assert.equal(mergeQueue([oldP1, oldP0, oldHotfix, baseRepair], {}, start).next?.key, 'GY-13', 'base-branch repair trials first');
  assert.equal(mergeQueue([oldP1, oldP0, oldHotfix, gateRepair], {}, start).next?.key, 'GY-14', 'batch-gate repair trials first');
});

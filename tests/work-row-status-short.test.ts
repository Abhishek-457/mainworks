import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import WorkPage from '../web/pages/work.js';
import { buildBoard } from '../src/model/board.js';
import { trialRefusal } from '../src/model/gates.js';
import type { Work } from '../src/model.js';
import { dashboard as baseDashboard } from './helpers/dashboard-fixture.js';
import { workFixture } from './helpers/work-fixture.js';

const minute = 60_000;
const now = Date.parse('2026-12-05T04:00:00.000Z');
const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, 'a');
const base = 'b'.repeat(40);

function rowHtml(markup: string, key: string): string {
  const start = markup.indexOf(`data-row="${key}"`);
  assert.ok(start >= 0, `expected row ${key} in Work markup`);
  const end = markup.indexOf('</tr>', start);
  return markup.slice(start, end);
}

function cellText(row: string, col: string): string {
  const match = row.match(new RegExp(`data-col="${col}"[^>]*>(.*?)</td>`, 's'));
  assert.ok(match, `expected column ${col} in row: ${row}`);
  return match[1]!.replace(/<[^>]+>/g, '').trim();
}

test('integration:work-row-status-short — a Lead-parked item shows Held, an attempt-cap item Blocked, merge-trial queued shows Queued for testing; none shows Stuck, and Now is age only', () => {
  const heldItem = workFixture({
    id: '00000000-0000-4000-8000-000000000001',
    key: 'GY-101',
    title: 'Lead-parked item',
    goal: 'Short statuses',
    stage: 'build',
    ready: true,
    hold: true,
    heldBy: 'mainworks-master-mainworks-operator',
    heldAt: iso(-42 * minute),
    holdReason: 'Waits for the schema migration to finish before resuming.',
    stageEnteredAt: iso(-42 * minute),
    updatedAt: iso(-42 * minute),
    createdAt: iso(-120 * minute),
    nextAction: null,
    gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: false, reasons: ['Worker has not submitted implementation for this attempt'] }],
  } as Partial<Work>);

  const attemptCapItem = workFixture({
    id: '00000000-0000-4000-8000-000000000002',
    key: 'GY-102',
    title: 'Attempt-cap item',
    goal: 'Short statuses',
    stage: 'build',
    ready: true,
    reworkRequested: true,
    stageEnteredAt: iso(-35 * minute),
    updatedAt: iso(-35 * minute),
    createdAt: iso(-180 * minute),
    nextAction: null,
    reworkHistory: [
      { attempt: 1, reason: 'trial failed: test A failed', binding: 'a:merge-writer-trial-failed', at: iso(-120 * minute) },
      { attempt: 2, reason: 'trial failed: test B failed', binding: 'b:merge-writer-trial-failed', at: iso(-80 * minute) },
      { attempt: 3, reason: 'requested changes on head', binding: 'c:verdict:1', at: iso(-35 * minute) },
    ],
    gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: false, reasons: ['Worker has not submitted implementation for this attempt'] }],
  } as Partial<Work>);

  const trialInFlight = workFixture({
    id: '00000000-0000-4000-8000-000000000003',
    key: 'GY-103',
    title: 'Active trial item',
    goal: 'Short statuses',
    stage: 'test',
    ready: true,
    stageEnteredAt: iso(-15 * minute),
    updatedAt: iso(-3 * minute),
    createdAt: iso(-90 * minute),
    candidate: { pr: 103, branch: 'mainworks/gy-103-1', author: 'worker-a', sha: sha(3), baseSha: base, createdAt: iso(-20 * minute) },
    submission: { epoch: 1, pr: 103, sha: sha(3), at: iso(-20 * minute) },
    observation: { source: 'control-plane', candidate: { sha: sha(3) } } as Work['observation'],
    mergeLedger: {
      key: 'GY-103', state: 'intent', head: sha(3), baseTip: base, mergeSha: 'c'.repeat(40),
      risk: 'normal', intentAt: iso(-15 * minute), pushedAt: null, observedTip: null, refusal: null,
      trialStep: { step: 'tests', at: iso(-3 * minute) }, events: 1,
    },
    nextAction: null,
    gates: [
      { name: 'ready', passed: true, reasons: [] },
      { name: 'build', passed: true, reasons: [] },
      { name: 'review', passed: true, reasons: [] },
      { name: 'test', passed: false, reasons: [trialRefusal(sha(3), base)] },
    ],
  } as Partial<Work>);

  const queuedBehindFlight = workFixture({
    id: '00000000-0000-4000-8000-000000000004',
    key: 'GY-104',
    title: 'Queued behind active trial',
    goal: 'Short statuses',
    stage: 'test',
    ready: true,
    stageEnteredAt: iso(-58 * minute),
    updatedAt: iso(-58 * minute),
    createdAt: iso(-100 * minute),
    candidate: { pr: 104, branch: 'mainworks/gy-104-1', author: 'worker-a', sha: sha(4), baseSha: base, createdAt: iso(-58 * minute) },
    submission: { epoch: 1, pr: 104, sha: sha(4), at: iso(-58 * minute) },
    observation: { source: 'control-plane', candidate: { sha: sha(4) } } as Work['observation'],
    nextAction: null,
    gates: [
      { name: 'ready', passed: true, reasons: [] },
      { name: 'build', passed: true, reasons: [] },
      { name: 'review', passed: true, reasons: [] },
      { name: 'test', passed: false, reasons: [trialRefusal(sha(4), base)] },
    ],
  } as Partial<Work>);

  const blockedItem = workFixture({
    id: '00000000-0000-4000-8000-000000000005',
    key: 'GY-105',
    title: 'Genuinely blocked item',
    goal: 'Short statuses',
    stage: 'build',
    ready: true,
    blocker: 'Waiting on a third-party outage; retry later.',
    blockedAt: iso(-58 * minute),
    stageEnteredAt: iso(-58 * minute),
    updatedAt: iso(-58 * minute),
    createdAt: iso(-140 * minute),
    nextAction: null,
    gates: [{ name: 'ready', passed: false, reasons: ['Waiting on a third-party outage; retry later.'] }],
  } as Partial<Work>);

  const work = [heldItem, attemptCapItem, trialInFlight, queuedBehindFlight, blockedItem];
  const board = buildBoard(work, now);
  const markup = renderToStaticMarkup(createElement(WorkPage, baseDashboard({
    token: 'test',
    work,
    board,
    status: null,
    lastUpdated: null,
    observedAt: now,
    api: async () => ({}),
  })));

  for (const [key, expectedState] of [
    // A Lead's hold is a deliberate wait (Held); the rework cap is an intervention state (Blocked); the trial wait reads Queued for testing.
    ['GY-101', 'Held'],
    ['GY-102', 'Blocked'],
    ['GY-103', 'Testing'],
    ['GY-104', 'Queued for testing'],
    ['GY-105', 'Blocked'],
  ] as const) {
    const row = rowHtml(markup, key);
    const state = cellText(row, 'state');
    const nowCell = cellText(row, 'now');
    assert.equal(state, expectedState, `${key} State must be ${expectedState}, got ${state}`);
    assert.match(nowCell, /^(\d+d( \d+h)?|\d+h( \d+m)?|\d+m)$/, `${key} Now must be age only, got "${nowCell}"`);
    assert.doesNotMatch(row, /the master picks the next step|;/, `${key} row must not contain sentences or semicolons`);
  }

  for (const key of ['GY-102']) assert.match(rowHtml(markup, key), /data-stuck="true"/, `${key} is marked blocked`);
  for (const key of ['GY-101', 'GY-104']) {
    const row = rowHtml(markup, key);
    assert.match(row, /data-stuck="false"/, `${key} must not be marked stuck/blocked`);
    assert.notEqual(cellText(row, 'state'), 'Stuck');
    assert.notEqual(cellText(row, 'state'), 'Blocked');
  }

  // Also test a standalone item queued for the merge trial with no other trial in flight.
  const soloBoard = buildBoard([queuedBehindFlight], now);
  const soloMarkup = renderToStaticMarkup(createElement(WorkPage, baseDashboard({
    token: 'test',
    work: [queuedBehindFlight],
    board: soloBoard,
    status: null,
    lastUpdated: null,
    observedAt: now,
    api: async () => ({}),
  })));
  const soloRow = rowHtml(soloMarkup, 'GY-104');
  assert.equal(cellText(soloRow, 'state'), 'Queued for testing', 'solo merge-trial queued item shows Queued for testing');
  assert.match(soloRow, /data-stuck="false"/, 'solo merge-trial queued item is not marked stuck');
  assert.equal(cellText(soloRow, 'now'), '58m', 'solo merge-trial queued item Now is age only');
});

test('integration:work-row-status-short — a failing test gate is not Queued for testing: a failed trial shows Blocked, a stalled one Testing', () => {
  const testGates = (reason: string) => [
    { name: 'ready', passed: true, reasons: [] },
    { name: 'build', passed: true, reasons: [] },
    { name: 'review', passed: true, reasons: [] },
    { name: 'test', passed: false, reasons: [reason] },
  ];
  const stalledTrial = workFixture({
    id: '00000000-0000-4000-8000-000000000006',
    key: 'GY-106',
    title: 'Stalled merge trial',
    stage: 'test',
    ready: true,
    stageEnteredAt: iso(-90 * minute),
    updatedAt: iso(-60 * minute),
    createdAt: iso(-120 * minute),
    candidate: { pr: 106, branch: 'mainworks/gy-106-1', author: 'worker-a', sha: sha(6), baseSha: base, createdAt: iso(-90 * minute) },
    submission: { epoch: 1, pr: 106, sha: sha(6), at: iso(-90 * minute) },
    observation: { source: 'control-plane', candidate: { sha: sha(6) } } as Work['observation'],
    mergeLedger: {
      key: 'GY-106', state: 'intent', head: sha(6), baseTip: base, mergeSha: 'c'.repeat(40),
      risk: 'normal', intentAt: iso(-80 * minute), pushedAt: null, observedTip: null, refusal: null,
      trialStep: { step: 'tests', at: iso(-60 * minute) }, events: 1,
    },
    nextAction: null,
    gates: testGates(trialRefusal(sha(6), base)),
  } as Partial<Work>);
  const failedTrial = workFixture({
    id: '00000000-0000-4000-8000-000000000007',
    key: 'GY-107',
    title: 'Failed merge trial',
    stage: 'test',
    ready: true,
    stageEnteredAt: iso(-70 * minute),
    updatedAt: iso(-40 * minute),
    createdAt: iso(-120 * minute),
    candidate: { pr: 107, branch: 'mainworks/gy-107-1', author: 'worker-a', sha: sha(7), baseSha: base, createdAt: iso(-70 * minute) },
    submission: { epoch: 1, pr: 107, sha: sha(7), at: iso(-70 * minute) },
    observation: { source: 'control-plane', candidate: { sha: sha(7) } } as Work['observation'],
    nextAction: null,
    gates: testGates('the merge trial of 7777777 failed: 2 tests failed'),
  } as Partial<Work>);
  const work = [stalledTrial, failedTrial];
  const markup = renderToStaticMarkup(createElement(WorkPage, baseDashboard({
    token: 'test', work, board: buildBoard(work, now), status: null, lastUpdated: null, observedAt: now, api: async () => ({}),
  })));
  // GY-4652: Blocked is reserved for a blocker, a hold or a refused head, so the failed trial (a refused head) is Blocked
  // and the stalled one reads Testing with its overdue age; neither is Queued for testing.
  for (const [key, label] of [['GY-106', 'Testing'], ['GY-107', 'Blocked']] as const) {
    const row = rowHtml(markup, key);
    assert.equal(cellText(row, 'state'), label, `${key}: a failing test gate shows ${label}, never Queued for testing`);
    assert.match(row, new RegExp(`data-stuck="${label === 'Blocked'}"`), `${key} is marked blocked only when Blocked`);
  }
});

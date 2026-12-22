import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Work } from '../src/model.js';
import { buildBoard } from '../src/model/board.js';
import { NOW, board, dashboard } from './helpers/dashboard-fixture.js';
import WorkPage, { workFilters } from '../web/pages/work.js';
import WorkDetails from '../web/pages/work-details.js';
import HomePage from '../web/pages/home.js';
import { overviewBottleneck } from '../src/model/overview-bottleneck.js';
import { observationFixture } from './helpers/observation-fixture.js';
import GuidePage from '../web/pages/guide.js';
import FirstTimeChecklist, { showChecklist } from '../web/components/home-checklist.js';

const minute = 60_000;
const at = (offset: number) => new Date(NOW + offset).toISOString();
const sha = (seed: string) => seed.repeat(40).slice(0, 40);
const allPassed = () => ['ready', 'build', 'review', 'test', 'acceptance', 'merge'].map(name => ({ name, passed: true, reasons: [] as string[] }));
const refusing = (reasons: Record<string, string[]>) => allPassed().map(gate => reasons[gate.name]?.length ? { ...gate, passed: false, reasons: reasons[gate.name] } : gate);

const rowOf = (html: string, key: string) => {
  const start = html.indexOf(`data-row="${key}"`);
  assert.ok(start >= 0, `expected row for ${key}`);
  return html.slice(start, html.indexOf('</tr>', start));
};
const stateOf = (html: string, key: string) => /data-col="state">([^<]+)</.exec(rowOf(html, key))?.[1];
const nowOf = (html: string, key: string) => /data-col="now">(.*?)<\/td>/.exec(rowOf(html, key))?.[1]?.replace(/<[^>]+>/g, '');
const stuckOf = (html: string, key: string) => /data-stuck="([^"]+)"/.exec(rowOf(html, key))?.[1];
const rowsIn = (html: string) => [...html.matchAll(/data-row="([^"]+)"/g)].map(match => match[1]).sort();
const filterCount = (html: string, filter: string) => Number(new RegExp(`data-filter="${filter}">[^<]*<span class="count">(\\d+)</span>`).exec(html)?.[1]);
const badgeOf = (html: string) => /<span class="badge [^"]*" data-status-badge="[^"]+"><span class="badge-dot"[^>]*><\/span>([^<]+)<\/span>/.exec(html)?.[1];
const visibleText = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

function stateScenario(): Work[] {
  const template = board().find(item => item.key === 'GY-13')!;
  const make = (n: number, title: string, fields: Partial<Work>): Work => ({
    ...template,
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    key: `GY-${n}`,
    title,
    ready: true,
    lease: null,
    sessions: [],
    blocker: null,
    hold: false,
    reworkRequested: false,
    nextAction: undefined,
    mergeLedger: null,
    candidate: null,
    submission: null,
    ...fields,
  }) as Work;
  const candidate = (n: number, seed: string) => ({
    sha: sha(seed), baseSha: sha('b'), pr: 500 + n, branch: `mainworks/gy-${n}-1`, author: 'worker', createdAt: at(-30 * minute),
  });

  // 1. Blocked: recorded blocker
  const withBlocker = make(501, 'Task with recorded blocker', {
    stage: 'build', stageEnteredAt: at(-20 * minute), blocker: 'External API key is missing',
    gates: refusing({ ready: ['External API key is missing'], build: ['Worker has not submitted implementation for this attempt'] }),
  });

  // 2. Not blocked: the Lead held it until another item merges, a deliberate wait
  const withHold = make(502, 'Task on hold', {
    stage: 'ready', stageEnteredAt: at(-15 * minute), hold: true, holdReason: 'Paused for migration', heldBy: 'operator', heldAt: at(-15 * minute), holdUntil: { kind: 'item', key: 'GY-501' },
    gates: refusing({ build: ['Worker has not submitted implementation for this attempt'] }),
  });

  // 3. Blocked: refused head awaiting the Lead's rework (none requested) with no Builder working on it
  const refusedIdle = make(503, 'Refused head awaiting rework', {
    stage: 'build', stageEnteredAt: at(-10 * minute), reworkRequested: false,
    candidate: candidate(503, '3'), submission: { epoch: 1, pr: 503 },
    mergeLedger: {
      key: 'GY-503', state: 'refused', head: sha('3'), baseTip: sha('b'), mergeSha: null, risk: 'normal',
      intentAt: at(-12 * minute), pushedAt: null, observedTip: null,
      refusal: { kind: 'merge', cause: 'trial-failed', reason: 'unit test failed' }, events: 2,
    },
    gates: refusing({ build: ['Worker has not submitted implementation for this attempt'] }),
  });

  // 4. Not blocked: refused head with an active Builder working on rework
  const refusedActive = make(504, 'Refused head with active builder', {
    stage: 'build', stageEnteredAt: at(-8 * minute), reworkRequested: true,
    candidate: candidate(504, '4'), submission: { epoch: 1, pr: 504 },
    lease: { owner: 'worker-1', epoch: 2, expiresAt: at(30 * minute) },
    mergeLedger: {
      key: 'GY-504', state: 'refused', head: sha('4'), baseTip: sha('b'), mergeSha: null, risk: 'normal',
      intentAt: at(-12 * minute), pushedAt: null, observedTip: null,
      refusal: { kind: 'merge', cause: 'trial-failed', reason: 'unit test failed' }, events: 2,
    },
    gates: refusing({ build: ['Worker has not submitted implementation for this attempt'] }),
  });

  // 5. Waiting for review (even when nextAction === null places it in board.groups.blocked)
  const waitingReview = make(505, 'Task waiting for reviewer', {
    stage: 'review', stageEnteredAt: at(-14 * minute), nextAction: null,
    candidate: candidate(505, '5'), submission: { epoch: 1, pr: 505 },
    gates: refusing({ review: ['Independent approval of the current commit is required'] }),
  });

  // 6. Queued for testing: waiting for a test slot / trial (even when nextAction === null places it in board.groups.blocked)
  const queuedTesting = make(506, 'Task waiting for test slot', {
    stage: 'test', stageEnteredAt: at(-11 * minute), nextAction: null,
    candidate: candidate(506, '6'), submission: { epoch: 1, pr: 506 },
    gates: refusing({ test: [`merge writer has not trialled ${sha('6').slice(0, 12)} on ${sha('b').slice(0, 12)}`] }),
  });

  // 7. Queued for testing: waiting in merge queue with intent (queue wait)
  const queuedTrial = make(507, 'Task queued for merge trial', {
    stage: 'merge', stageEnteredAt: at(-6 * minute),
    candidate: candidate(507, '7'), submission: { epoch: 1, pr: 507 },
    mergeLedger: {
      key: 'GY-507', state: 'intent', head: sha('7'), baseTip: sha('b'), mergeSha: null, risk: 'normal',
      intentAt: at(-5 * minute), pushedAt: null, observedTip: null, refusal: null, events: 1,
    },
    gates: refusing({ test: [`merge writer has not trialled ${sha('7').slice(0, 12)} on ${sha('b').slice(0, 12)}`] }),
  });

  // 8. Not blocked: board puts it in blocked group because of a violation, with no blocker/hold/refused head
  const withViolation = make(508, 'Task with violation only', {
    stage: 'build', stageEnteredAt: at(-9 * minute), violations: ['Branch diverged from base'],
    gates: refusing({ build: ['Worker has not submitted implementation for this attempt'] }),
  });

  // 9. Not blocked: board puts it in blocked group because of a stall card (mute gate), with no blocker/hold/refused head
  const stallCard = make(509, 'Task with mute review gate', {
    stage: 'review', stageEnteredAt: at(-18 * minute), nextAction: null,
    candidate: candidate(509, '9'), submission: { epoch: 1, pr: 509 },
    gates: allPassed().map(gate => gate.name === 'review' ? { ...gate, passed: false, reasons: [] } : gate),
  });

  // 10. GY-5434: Not blocked: a refused head already returned for rework (GY-5356 on 12-08 read 'Work blocked' for 2h 35m)
  //    waits only for a Builder, with no lease and no session, like any unleased build item
  const returned = make(512, 'Sent back for rework, waiting for a Builder', {
    stage: 'build', stageEnteredAt: at(-2 * 60 * minute - 35 * minute), reworkRequested: true,
    candidate: candidate(512, 'c'), submission: { epoch: 1, pr: 512 },
    mergeLedger: {
      key: 'GY-512', state: 'refused', head: sha('c'), baseTip: sha('b'), mergeSha: null, risk: 'normal',
      intentAt: at(-3 * 60 * minute), pushedAt: null, observedTip: null,
      refusal: { kind: 'merge', cause: 'trial-failed', reason: 'unit test failed' }, events: 2,
    },
    gates: refusing({ build: ['Worker has not submitted implementation for this attempt'] }),
  });

  return [withBlocker, withHold, refusedIdle, refusedActive, waitingReview, queuedTesting, queuedTrial, withViolation, stallCard, returned];
}

test('unit:work-state-labels — Work table, filter and task page distinguish Blocked, Waiting for review and Queued for testing with no Stuck label', () => {
  const work = stateScenario();
  const served = buildBoard(work, NOW);
  const renderWork = (filter: string | null = null) =>
    renderToStaticMarkup(createElement(WorkPage, dashboard({ work, board: served, filter: filter as any })));
  const renderTask = (key: string) =>
    renderToStaticMarkup(createElement(WorkDetails, { ...dashboard({ work, board: served }), item: work.find(item => item.key === key)! }));

  const page = renderWork();

  // AC-1: exact state labels in Work table
  assert.equal(stateOf(page, 'GY-501'), 'Blocked', 'recorded blocker -> Blocked');
  assert.equal(stateOf(page, 'GY-502'), 'Waiting for GY-501', 'a hold until an item -> Waiting for that item, not Blocked');
  assert.equal(stateOf(page, 'GY-503'), 'Blocked', 'refused head with no Builder -> Blocked');
  assert.equal(stateOf(page, 'GY-504'), 'Building', 'refused head with active Builder -> Building, not Blocked');
  assert.equal(stateOf(page, 'GY-505'), 'Waiting for review', 'waiting for reviewer -> Waiting for review');
  assert.equal(stateOf(page, 'GY-506'), 'Queued for testing', 'waiting for test slot -> Queued for testing');
  assert.equal(stateOf(page, 'GY-507'), 'Queued for testing', 'queued for merge trial -> Queued for testing');
  assert.equal(stateOf(page, 'GY-508'), 'Waiting', 'violation without blocker/hold/refused head or Builder -> Waiting, not Blocked or Building');
  assert.equal(stateOf(page, 'GY-509'), 'In review', 'stall card without blocker/hold/refused head -> In review, not Blocked');
  assert.equal(stateOf(page, 'GY-512'), 'Up next', 'GY-5434: a refused head already returned for rework waits for a Builder like any released item, not Blocked');

  // AC-1: Now column and data-stuck reflect only real blocked items, never non-blocked board.groups.blocked items
  for (const key of ['GY-501', 'GY-503']) assert.equal(stuckOf(page, key), 'true', `${key} is tinted as blocked`);
  for (const key of ['GY-502', 'GY-504', 'GY-505', 'GY-506', 'GY-507', 'GY-508', 'GY-509', 'GY-512']) {
    assert.equal(stuckOf(page, key), 'false', `${key} is not tinted as blocked`);
    assert.doesNotMatch(nowOf(page, key) ?? '', /^Blocked\b/, `${key} Now column never says Blocked`);
    assert.doesNotMatch(nowOf(page, key) ?? '', /Clear what blocks it/, `${key} Now column never shows agent-only blocked instruction`);
  }
  assert.doesNotMatch(nowOf(page, 'GY-501') ?? '', /^Blocked\b/, 'the State and Time columns already carry the blocked state and age');
  // GY-4949: Now is the age alone on every row; each plain reason is on the task page.
  for (const item of work) assert.match(nowOf(page, item.key) ?? '', /^(\d+d( \d+h)?|\d+h( \d+m)?|\d+m)$/, `${item.key} Now is its age`);
  assert.match(visibleText(renderTask('GY-502')), /hold/i, 'held task page states the hold');
  assert.match(visibleText(renderTask('GY-508')), /Branch diverged from base/, 'violation task page still shows what is wrong');

  // AC-1: exact state labels on Task page match the Work row for every item
  for (const item of work) {
    const taskHtml = renderTask(item.key);
    assert.equal(badgeOf(taskHtml), stateOf(page, item.key), `task page badge matches Work row for ${item.key}`);
  }
  // Waiting tasks on Task page show plain owner Now / Next lines, never the blocked master instruction
  const reviewTask = visibleText(renderTask('GY-505'));
  assert.match(reviewTask, /Waiting for review ·/, 'waiting header shows one state label followed by its age');
  assert.match(reviewTask, /Now: Waiting for a reviewer\./, 'waiting-for-review task page shows plain Now line');
  assert.doesNotMatch(reviewTask, /Clear what blocks it/, 'waiting-for-review task page never shows blocked master instruction');
  const testTask = visibleText(renderTask('GY-506'));
  assert.match(testTask, /Queued for testing ·/, 'queued header shows one state label followed by its age');
  assert.match(testTask, /Now: Waiting for a test slot\./, 'queued-for-testing task page shows plain Now line');
  assert.doesNotMatch(testTask, /Clear what blocks it/, 'queued-for-testing task page never shows blocked master instruction');

  // Home header agrees with Work's Blocked filter count (both from served board and fallback classify)
  const shipped = board().find(item => item.stage === 'done')!;
  const homeWork = [...work, shipped];
  const homeBoard = buildBoard(homeWork, NOW);
  const homeWithBoard = visibleText(renderToStaticMarkup(createElement(HomePage, dashboard({ work: homeWork, board: homeBoard }))));
  const homeFallback = visibleText(renderToStaticMarkup(createElement(HomePage, dashboard({ work: homeWork, board: null }))));
  assert.match(homeWithBoard, /3 Held/, 'Home header blocked count matches Work Blocked filter (board)');
  assert.match(homeFallback, /3 Held/, 'Home header blocked count matches Work Blocked filter (fallback)');
  for (const overview of [homeWithBoard, homeFallback]) {
    assert.match(overview, /1 Building/);
    assert.match(overview, /2 In review/);
    assert.match(overview, /4 Queued/);
  }

  // AC-1: the word 'Stuck' no longer appears on Work or any Task page
  assert.doesNotMatch(visibleText(page), /\bStuck\b/, 'Work page never shows Stuck');
  for (const item of work) {
    assert.doesNotMatch(visibleText(renderTask(item.key)), /\bStuck\b/, `${item.key} task page never shows Stuck`);
  }

  // AC-2: Blocked filter replaces Stuck filter and lists only blocked items; waiting items appear under In flight
  assert.deepEqual([...workFilters], ['in-flight', 'blocked', 'up-next', 'shipped-today']);
  assert.match(page, /data-filter="blocked">Blocked <span class="count">2<\/span>/);
  assert.equal(filterCount(page, 'blocked'), 2);
  assert.equal(filterCount(page, 'in-flight'), 8, 'the held item waits under Up next');

  const blockedOnly = renderWork('blocked');
  assert.deepEqual(rowsIn(blockedOnly), ['GY-501', 'GY-503']);

  const inFlight = renderWork('in-flight');
  assert.deepEqual(rowsIn(inFlight), ['GY-501', 'GY-503', 'GY-504', 'GY-505', 'GY-506', 'GY-507', 'GY-508', 'GY-509']);
  assert.equal(stateOf(inFlight, 'GY-505'), 'Waiting for review');
  assert.equal(stateOf(inFlight, 'GY-506'), 'Queued for testing');
  assert.equal(stateOf(inFlight, 'GY-507'), 'Queued for testing');
  // GY-5434: the returned item waits under Up next, beside the held item.
  const upNext = renderWork('up-next');
  assert.deepEqual(rowsIn(upNext), ['GY-502', 'GY-512']);
  assert.equal(stateOf(upNext, 'GY-512'), 'Up next');
});

// GY-5434 AC-3: the Overview never shows 'Work blocked' for an item with no blocker and no hold. An unleased item whose
// head was refused and returned for rework waits only for a Builder: it raises no banner and lists under Queued (its row reads
// 'Waiting for a Builder' there, browser-tests/seeded/GY-5434.spec.ts). The item the Lead still owes a rework decision stays
// Blocked with its banner.
test('unit:work-state-labels — GY-5434: an item returned for rework raises no Work blocked banner and lists under Queued on the Overview', () => {
  const returned = stateScenario().find(item => item.key === 'GY-512')!, awaiting = stateScenario().find(item => item.key === 'GY-503')!;
  const overview = (list: Work[]) => renderToStaticMarkup(createElement(HomePage, dashboard({ work: list, board: buildBoard(list, NOW), status: { bottleneck: overviewBottleneck({}, list, NOW) } })));
  const page = overview([returned]);
  assert.equal(overviewBottleneck({}, [returned], NOW), null, 'no banner for an item with no blocker and no hold');
  assert.doesNotMatch(visibleText(page), /Work blocked/, 'the Overview never says Work blocked for it');
  assert.match(visibleText(page), /1 Queued 0 Held/, 'it lists under Queued, not Held');
  assert.equal(overviewBottleneck({}, [awaiting], NOW)?.title, 'Work blocked', 'a refused head the Lead has not returned for rework still raises the banner');
});

test('unit:work-state-labels — guide and checklist text use Blocked and the waiting labels instead of Stuck', () => {
  const guide = visibleText(renderToStaticMarkup(createElement(GuidePage, { setView: () => {} })));
  assert.doesNotMatch(guide, /\bStuck\b/, 'Guide page no longer mentions Stuck');
  assert.match(guide, /\bBlocked\b/, 'Guide page names Blocked');
  assert.match(guide, /Waiting for review/, 'Guide page names Waiting for review');
  assert.match(guide, /Queued for testing/, 'Guide page names Queued for testing');

  showChecklist(); // GY-4763: Home shows the checklist only once Help asks for it.
  const checklist = visibleText(renderToStaticMarkup(createElement(FirstTimeChecklist, {})));
  assert.doesNotMatch(checklist, /\bStuck\b/, 'Checklist no longer mentions Stuck');
  assert.match(checklist, /Blocked filter/, 'Checklist names Blocked filter');
});

test('unit:work-state-labels — a Lead hold reads as a plain wait with no overdue age; a real blocker on a held item stays Blocked', () => {
  const [blocked, held] = stateScenario();
  const later = new Date(NOW + 90 * minute), time = later.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const timed = { ...held, id: '00000000-0000-4000-8000-000000000510', key: 'GY-510', stage: 'build' as const, lease: { owner: 'worker-1', epoch: 2, expiresAt: at(30 * minute) }, stageEnteredAt: at(-10 * 3_600_000), heldAt: at(-10 * 3_600_000), holdUntil: { kind: 'time' as const, at: later.toISOString() } };
  const both = { ...held, id: '00000000-0000-4000-8000-000000000511', key: 'GY-511', blocker: 'External API key is missing' };
  const work = [blocked, held, timed, both], page = renderToStaticMarkup(createElement(WorkPage, dashboard({ work, board: buildBoard(work, NOW) })));
  assert.equal(stateOf(page, 'GY-502'), 'Waiting for GY-501');
  assert.ok(stateOf(page, 'GY-510')?.startsWith('Held until ') && stateOf(page, 'GY-510')!.endsWith(time), stateOf(page, 'GY-510'));
  assert.equal(nowOf(page, 'GY-510'), '10h', 'the age runs from the hold');
  assert.match(rowOf(page, 'GY-510'), /group-(moving|blocked)/, 'a held Building item sits in a timed group, where an old step would read overdue');
  for (const key of ['GY-502', 'GY-510']) {
    assert.equal(stuckOf(page, key), 'false', `${key} is not tinted as blocked`);
    assert.doesNotMatch(rowOf(page, key), /overdue/, `${key} carries no overdue alert`);
  }
  assert.equal(stateOf(page, 'GY-511'), 'Blocked', 'a recorded blocker wins over the hold');
  assert.equal(stuckOf(page, 'GY-511'), 'true');

  // Overview: holds alone raise no banner; a real blocker does, aged by the oldest blocker.
  const overview = (list: Work[]) => renderToStaticMarkup(createElement(HomePage, dashboard({ work: list, board: buildBoard(list, NOW), status: { bottleneck: overviewBottleneck({}, list, NOW) } })));
  assert.doesNotMatch(visibleText(overview([held, timed])), /Work (blocked|held)/);
  assert.match(visibleText(overview([blocked, held, timed])), /Work blocked · 20m Lead · 1 affected/);
});

test('unit:work-state-labels — a submitted Builder session does not hide a refused head awaiting rework', () => {
  const item = stateScenario().find(item => item.key === 'GY-503')!;
  item.sessions = [{ id: 'worker-1:1', kind: 'implementation', principal: 'worker-1', epoch: 1, subject: item.key, runtime: 'claude', host: 'test', state: 'running', updatedAt: at(0) } as NonNullable<Work['sessions']>[number]];
  const work = [item], served = buildBoard(work, NOW);
  const props = dashboard({ work, board: served });
  const page = renderToStaticMarkup(createElement(WorkPage, props));
  const task = renderToStaticMarkup(createElement(WorkDetails, { ...props, item }));
  assert.equal(stateOf(page, item.key), 'Blocked');
  assert.equal(badgeOf(task), 'Blocked');
  assert.equal(filterCount(page, 'blocked'), 1);
});

// GY-5459: a submitted item the merge queue keeps back because the item it depends on was reverted.
test('unit:work-state-labels — a head held behind a reverted dependency reads Held on Work, its page and Overview, never Blocked or overdue; with none reverted nothing extra shows', () => {
  const template = board().find(item => item.key === 'GY-13')!;
  const make = (n: number, title: string, fields: Partial<Work>): Work => ({
    ...template, id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, key: `GY-${n}`, title, ready: true, lease: null, sessions: [], blocker: null, hold: false,
    reworkRequested: false, nextAction: undefined, mergeLedger: null, candidate: null, submission: null, dependencies: [], ...fields,
  }) as Work;
  const candidate = (n: number, seed: string) => ({ sha: sha(seed), baseSha: sha('b'), pr: 500 + n, branch: `mainworks/gy-${n}-1`, author: 'worker', createdAt: at(-10 * 3_600_000) });
  /** Submitted ten hours ago: its head observed by the control plane with an approving review. */
  const oldStep = (n: number, seed: string) => ({ stageEnteredAt: at(-10 * 3_600_000) as string, candidate: candidate(n, seed), submission: { epoch: 1, pr: 500 + n },
    observation: observationFixture(candidate(n, seed), { source: 'control-plane', reviews: [{ id: n, reviewer: 'reviewer-1', sha: sha(seed), state: 'APPROVED', submittedAt: at(-9 * 3_600_000) }] }) });
  const trialled = (n: number, seed: string) => refusing({ test: [`merge writer has not trialled ${sha(seed).slice(0, 12)} on ${sha('b').slice(0, 12)}`], merge: [`merge writer has not pushed ${sha(seed).slice(0, 12)}`] });
  /** The delivery a revert took back off main, as the control plane holds it: done, the revert on its ledger, `reland` naming the item that lands it again. */
  const reverted = (reland: string | null): Work => make(520, 'Map the checkout route', {
    stage: 'done', delivery: { mergeSha: sha('c'), mergedAt: at(-3 * 3_600_000), authorizationRevision: 1 } as Work['delivery'],
    mergeLedger: { key: 'GY-520', state: 'reconciled', head: sha('a'), baseTip: sha('b'), mergeSha: sha('c'), risk: 'normal', intentAt: at(-3 * 3_600_000), pushedAt: at(-3 * 3_600_000), observedTip: sha('c'), refusal: null, events: 3,
      serveReverts: [{ serve: sha('d'), mergeSha: sha('c'), at: at(-2 * 3_600_000), outcome: 'reverted', revertSha: sha('e'), reason: 'e2e:checkout-pays failed on main', reland, failingCase: 'checkout-pays', failingStep: null, failingReason: null }] },
  });
  // A head the control plane observed and approved ten hours ago, waiting for the merge writer's trial; one further along, approved with every gate
  // passed at Merge, where an old step reads overdue.
  const dependency = ['00000000-0000-4000-8000-000000000520'];
  const head = (n: number, seed: string, extra: Partial<Work> = {}) => make(n, `Approved head ${n}`, { ...oldStep(n, seed), stage: 'test', gates: trialled(n, seed), ...extra });
  const atMerge = { stage: 'merge' as const, gates: allPassed() };
  const dependent = head(521, '1', { dependencies: dependency }), dependentAtMerge = head(525, '5', { ...atMerge, dependencies: dependency });
  const unrelated = head(523, '3'), unrelatedAtMerge = head(526, '6', atMerge);
  // The Lead held it until GY-520 lands again, as `lead hold --until-item GY-520` does.
  const leadHeld = make(522, 'Keep the invoice total visible', { stage: 'ready', stageEnteredAt: at(-2 * 3_600_000), hold: true, holdReason: 'Waits for GY-520', heldBy: 'operator', heldAt: at(-2 * 3_600_000), holdUntil: { kind: 'item', key: 'GY-520' },
    dependencies: ['00000000-0000-4000-8000-000000000520'], gates: refusing({ build: ['Worker has not submitted implementation for this attempt'] }) });
  const sentence = 'Held: GY-520 was reverted; merges after GY-520 lands again';
  const cellText = (html: string, key: string, col: string) => visibleText(new RegExp(`<td data-col="${col}">([\\s\\S]*?)</td>`).exec(rowOf(html, key))![1]!);
  const entry = (list: Work[], key: string) => Object.values(buildBoard(list, NOW).groups).flat().find(item => item.key === key)!;
  const render = (list: Work[]) => {
    const served = buildBoard(list, NOW), props = dashboard({ work: list, board: served });
    return { page: renderToStaticMarkup(createElement(WorkPage, props)), task: (key: string) => renderToStaticMarkup(createElement(WorkDetails, { ...props, item: list.find(item => item.key === key)! })) };
  };

  // The revert stands: the board names it on the three held items, and only on them.
  const work = [reverted(null), dependent, dependentAtMerge, leadHeld, unrelated, unrelatedAtMerge];
  for (const key of ['GY-521', 'GY-525', 'GY-522']) {
    assert.deepEqual(entry(work, key).held, { key: 'GY-520' }, `${key}: the board names the reverted delivery`);
    assert.equal(entry(work, key).who, 'Nobody yet'); assert.equal(entry(work, key).actor, 'held');
    assert.equal(entry(work, key).does, sentence); assert.equal(entry(work, key).overdue, false, 'a hold is never overdue');
  }
  for (const key of ['GY-523', 'GY-526']) assert.equal(entry(work, key).held, undefined, `${key}: the same head with no dependency is not held`);

  // Work: each held row says it once with GY-520 linked; the rows beside them show nothing extra, and the one at Merge does read overdue, as the held one would have.
  const { page, task } = render(work);
  for (const key of ['GY-521', 'GY-525', 'GY-522']) {
    assert.equal(cellText(page, key, 'state'), sentence, `${key}: State reads the sentence`);
    assert.match(rowOf(page, key), new RegExp(`href="#GY-520"`), `${key}: GY-520 is linked`);
    assert.equal((rowOf(page, key).match(/data-hold-reason/g) ?? []).length, 1, `${key}: said once`);
    assert.equal(stuckOf(page, key), 'false', `${key}: not tinted as blocked`);
    assert.doesNotMatch(rowOf(page, key), /overdue/, `${key}: no overdue alert`);
  }
  assert.equal(cellText(page, 'GY-523', 'state'), 'Queued for testing');
  assert.equal(cellText(page, 'GY-526', 'state'), 'Merging');
  for (const key of ['GY-523', 'GY-526']) assert.doesNotMatch(rowOf(page, key), /data-held|data-hold-reason/, `${key}: nothing extra on a row with no reverted dependency`);
  assert.match(rowOf(page, 'GY-526'), /overdue/, 'the same old step at Merge without a hold reads overdue');

  // The item page: the badge is Held, the sentence once with its link, no step beside the badge, no overdue age, and nobody acts next.
  const dependentPage = visibleText(task('GY-521'));
  assert.equal(badgeOf(task('GY-521')), 'Held');
  assert.equal(dependentPage.split(sentence).length, 2, 'the page says the sentence once');
  assert.match(task('GY-521'), /href="#GY-520"/);
  assert.doesNotMatch(task('GY-521'), /data-task-state="">Held<\/span>\s*<strong>/, 'no step beside the badge');
  assert.match(dependentPage, /Next: Nobody yet/);
  assert.doesNotMatch(task('GY-521'), /overdue/, 'no overdue age on the page');
  assert.equal(badgeOf(task('GY-525')), 'Held');
  assert.doesNotMatch(task('GY-525'), /overdue/, 'no overdue age at Merge either');
  assert.match(task('GY-526'), /overdue/, 'the same old step at Merge without a hold keeps its overdue age');
  assert.equal(badgeOf(task('GY-523')), 'Queued for testing');

  // Overview counts it as Held from the board, like the Lead's own hold.
  const home = renderToStaticMarkup(createElement(HomePage, dashboard({ work, board: buildBoard(work, NOW) })));
  assert.match(visibleText(home), /3 Held/, 'both dependent heads and the Lead\'s hold are Held');
  assert.match(visibleText(home), /2 Queued/, 'the two heads with no reverted dependency stay Queued, as before');

  // Once GY-520 lands again through its re-land, the gate's hold is gone: nothing extra shows.
  const reland = make(524, 'Re-land GY-520: Map the checkout route', { stage: 'done', delivery: { mergeSha: sha('f'), mergedAt: at(-5 * minute), authorizationRevision: 1 } as Work['delivery'], dependencies: dependency });
  const after = [reverted('GY-524'), dependent, dependentAtMerge, leadHeld, unrelated, unrelatedAtMerge, reland];
  const landed = render(after);
  for (const key of ['GY-521', 'GY-525']) assert.equal(entry(after, key).held, undefined, `${key}: the gate lets the head back into the queue`);
  assert.equal(cellText(landed.page, 'GY-521', 'state'), 'Queued for testing');
  assert.equal(cellText(landed.page, 'GY-525', 'state'), 'Merging');
  assert.match(rowOf(landed.page, 'GY-525'), /overdue/, 'the head at Merge, back in the queue at its old step, reads overdue again');
  assert.equal(cellText(landed.page, 'GY-522', 'state'), 'Waiting for GY-520', "the Lead's hold reads what it waits for until the loop releases it");
  assert.doesNotMatch(landed.page, /data-hold-reason/, 'no hold reason is left');
});

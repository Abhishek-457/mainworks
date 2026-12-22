import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import WorkPage from '../web/pages/work.js';
import HumanRequestsPage from '../web/pages/human-requests.js';
import { MainPage } from '../web/pages/index.js';
import { dashboardWork } from '../src/store/dashboard-snapshot.js';
import { isSummary } from '../src/model/work-summary.js';
import { workFixture } from './helpers/work-fixture.js';
import type { Dashboard } from '../web/pages/dashboard.js';

// GY-4108: since GY-3600 Work pins Needs you on top as a strip, not a group to open, so the
// human-proof-on-needs-you case's "open the Needs you group" click found no button and timed out.
// Every button the case clicks on Work after signing in and before opening the item must render
// on Work, and the Needs you page must render the item's title to open it.

const NOW = Date.parse('2030-06-01T12:30:00Z');
const at = new Date(NOW - 600_000).toISOString();
const item = workFixture({
  id: 'w-hp',
  key: 'GY-EHP',
  title: 'E2E case human-proof-on-needs-you run 1',
  type: 'chore',
  priority: 3,
  criteria: [{ id: 'AC-1', text: 'A receipt prints on the shop printer', proofs: ['human:receipt-prints'] }],
  policy: { checks: ['test'], review: true },
  stage: 'backlog',
  epoch: 0,
  gates: [],
  humanProofs: [{
    id: 'hp-1',
    proof: 'human:receipt-prints',
    criterion: 'AC-1',
    sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    baseSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    policyRevision: 1,
    ask: 'A receipt prints on the shop printer',
    steps: ['Open https://preview.example/check/', 'Make this check on commit aaaaaaaaaaaa'],
    at,
    requestedBy: 'e2e-operator',
    answer: null,
  }],
  createdAt: at,
  updatedAt: at,
  stageEnteredAt: at,
});
const board = { groups: { 'needs-you': [{ id: item.id, key: item.key, group: 'needs-you', who: 'You', does: 'Check human:receipt-prints', since: at }] } };
const dashboard = { work: [item], board, status: {}, observedAt: NOW, query: '', filter: null, setFilter: () => {}, setQuery: () => {}, setSelected: () => {}, setCreating: () => {}, setView: () => {}, action: async () => {}, busy: false, signOut: () => {} } as unknown as Dashboard;

test('unit:e2e-human-proof-on-needs-you-pinned — every button the case clicks on Work renders there and Needs you lists the item', () => {
  const workHtml = renderToStaticMarkup(createElement(WorkPage, dashboard));
  const buttons = [...workHtml.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(match => match[1].replace(/<[^>]+>/g, ''));
  const steps = JSON.parse(readFileSync('e2e/cases/human-proof-on-needs-you.json', 'utf8')).steps as { kind: string; action?: string; role?: string; text?: string }[];
  const from = steps.findIndex(step => step.kind === 'browser' && step.action === 'click' && step.text === 'Open control plane');
  const to = steps.findIndex(step => step.kind === 'browser' && step.action === 'click' && step.text?.includes('E2E case'));
  assert.ok(from >= 0 && to > from, 'the case signs in, navigates from Work to Needs you, then opens the item');
  const navClicks = steps.slice(from + 1, to).filter(step => step.kind === 'browser' && step.action === 'click' && step.role === 'button');
  assert.ok(navClicks.length > 0, 'the case clicks a button on Work to reach Needs you');
  for (const step of navClicks) assert.ok(buttons.some(text => text.includes(step.text!)), `Work renders a "${step.text}" button`);

  const needsYouHtml = renderToStaticMarkup(createElement(HumanRequestsPage, dashboard));
  assert.ok(needsYouHtml.includes(item.title), 'Needs you renders the item title so the case can open it');
});

// GY-5158: open items in the dashboard snapshot are compact summaries (GY-4787), so clicking an item
// on Needs you sets `selected` while `useOpenedWork` fetches GET /api/work/:id and returns undefined.
// While that fetch is in flight, MainPage must replace Needs you at once instead of leaving Needs you
// mounted: otherwise the case's expectText and fill steps hit Needs you's RequestCard, then the fetch
// resolves, unmounts Needs you, mounts WorkDetails with an empty note, and "Pass, with this note…"
// stays disabled until locator.click times out.
test('unit:e2e-human-proof-on-needs-you-pinned — selecting a summarized item on Needs you unmounts Needs you while the item loads, then renders the check on WorkDetails', () => {
  const summary = dashboardWork(item);
  assert.equal(isSummary(summary), true, 'open items in the dashboard snapshot are summaries that require GET /api/work/:id');
  const humanDashboard = {
    ...dashboard,
    view: 'needs-you',
    work: [summary],
    status: { actor: { id: 'owner', role: 'admin', sessionKind: 'human' } },
    events: [],
    jobs: [],
  } as unknown as Dashboard;

  // Before selecting: Needs you shows the item so the user can open it.
  const beforeHtml = renderToStaticMarkup(createElement(MainPage, { dashboard: { ...humanDashboard, selected: null }, item: undefined }));
  assert.ok(beforeHtml.includes(item.title), 'Needs you renders the item before it is selected');

  // After clicking the item, while GET /api/work/:id is in flight: selected is set, item is undefined.
  const loadingHtml = renderToStaticMarkup(createElement(MainPage, { dashboard: { ...humanDashboard, selected: item.id }, item: undefined }));
  assert.ok(!loadingHtml.includes(`Note for ${item.key}`), 'Needs you note textarea must not stay mounted while the selected item is loading');
  assert.ok(!loadingHtml.includes('A receipt prints on the shop printer'), 'Needs you check text must not stay mounted while the selected item is loading');
  assert.ok(!loadingHtml.includes('Pass, with this note…'), 'Needs you Pass button must not stay mounted while the selected item is loading');
  assert.ok(loadingHtml.includes('← Back'), 'loading state keeps a Back button to return to Needs you');

  // Once GET /api/work/:id resolves: WorkDetails renders the check, steps, note field and Pass button.
  const loadedHtml = renderToStaticMarkup(createElement(MainPage, { dashboard: { ...humanDashboard, selected: item.id }, item }));
  assert.ok(loadedHtml.includes('A receipt prints on the shop printer'), 'WorkDetails renders the check ask');
  assert.ok(loadedHtml.includes('https://preview.example/check/'), 'WorkDetails renders the check URL');
  assert.ok(loadedHtml.includes('Make this check on commit aaaaaaaaaaaa'), 'WorkDetails renders the commit step');
  assert.ok(loadedHtml.includes(`Note for ${item.key}`), 'WorkDetails renders the note field');
  assert.ok(loadedHtml.includes('Pass, with this note…'), 'WorkDetails renders the Pass button');

  // The real app entrypoint delegates <main>'s active page to MainPage.
  const mainSource = readFileSync('web/main.tsx', 'utf8');
  assert.match(mainSource, /<MainPage\s+dashboard=\{dashboard\}\s+item=\{item\}\s*\/>/, 'web/main.tsx renders MainPage');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Work } from '../src/model.js';
import { goalName, plainGoal } from '../src/model/project-memory.js';
import { dashboardCounts } from '../src/model/dashboard-snapshot.js';
import { NOW, board, dashboard } from './helpers/dashboard-fixture.js';
import WorkPage from '../web/pages/work.js';
import HomePage from '../web/pages/home.js';

test('unit:work-goal-chips — planner prefixes fold into the owner goal, and finished goals wait behind one Done chip', () => {
  assert.equal(goalName('Open Question 1 / Bet 3: Cut rework at the source'), 'Cut rework at the source');
  assert.equal(goalName('Bet 3: Cut rework at the source'), 'Cut rework at the source');
  assert.equal(goalName('Architecture world'), 'Architecture world');
  assert.equal(plainGoal('Open Question 1 / Bet 3: Cut rework at the source', null), 'Cut rework at the source');

  const fixture = board(), shipped = fixture.find(item => item.stage === 'done')!, moving = fixture.find(item => item.key === 'GY-13')!;
  const make = (n: number, template: Work, goal: string): Work => ({ ...template, id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, key: `GY-${n}`, title: `Task ${n}`, goal });
  const work = [
    make(601, shipped, 'Open Question 1 / Bet 3: Cut rework at the source'),
    make(602, shipped, 'Cut rework at the source'),
    make(603, moving, 'Architecture world'),
  ];
  const counts = dashboardCounts(work, NOW, NOW - 3_600_000);
  assert.deepEqual(Object.keys(counts.goals).sort(), ['Architecture world', 'Cut rework at the source']);
  assert.deepEqual(counts.goals['Cut rework at the source'], { shipped: 2, total: 2, verifiedLive: 0, state: 'open', review: 'Milestone review waits for the deploy' });

  const page = renderToStaticMarkup(createElement(WorkPage, dashboard({ work, counts, query: 'task' })));
  const chips = [...page.matchAll(/data-goal-filter="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(chips, ['Architecture world'], 'only the goal in progress shows; the finished one is folded');
  assert.match(page, /data-goal-done="true">Done <span class="count">1<\/span>/);
  assert.doesNotMatch(page, /Open Question/, 'the planner prefix shows nowhere');

  // Overview's active goal reads merged and live-verified, its bar filled by merged.
  const more = [...work, make(604, shipped, 'Architecture world')];
  const home = renderToStaticMarkup(createElement(HomePage, dashboard({ work: more, counts: dashboardCounts(more, NOW, NOW - 3_600_000) })));
  assert.match(home.replace(/<[^>]+>/g, ''), /Architecture world1 of 2 merged · 0 live-verified ›/);
  assert.match(home, /style="width:50%"/);
});

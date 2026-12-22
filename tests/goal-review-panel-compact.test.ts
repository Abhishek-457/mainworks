import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Work } from '../src/model.js';
import { GoalReviewPanel } from '../web/pages/goals.js';

// GY-5618: each finding of a milestone review is one compact row — its item's state, its text and a
// thumbnail of its own screenshot; fixed findings fold into one 'N fixed' disclosure and every
// screenshot sits in a collapsed 'All screenshots' disclosure, never a full-size gallery.

const item = (key: string, stage: string) => ({ id: `id-${key}`, key, stage, title: key } as unknown as Work);
const carrier = { ...item('GY-9601', 'done'), goalReview: {
  goal: 'Clear reviews', state: 'shortfalls', at: '2026-12-10T00:00:00.000Z', items: ['GY-9601'],
  screenshots: ['goals-1280.png', 'goals-390.png', 'work-1280.png', 'home-1280.png'],
  shortfalls: [
    { text: 'The goal page hides its open items', screenshot: 'goals-1280.png', key: 'GY-9602' },
    { text: 'The phone layout scrolls sideways', screenshot: 'goals-390.png', key: 'GY-9603' },
    { text: 'Work names an internal id', screenshot: 'work-1280.png', key: 'GY-9604' },
  ],
} } as unknown as Work;
const work = [carrier, item('GY-9602', 'building'), item('GY-9603', 'done'), item('GY-9604', 'done')];

test('unit:goal-review-panel-compact — one row per open finding, fixed findings and all screenshots fold away', () => {
  const html = renderToStaticMarkup(createElement(GoalReviewPanel, { dashboard: { token: 't', work, setSelected() {}, observedAt: Date.parse('2026-12-10T01:00:00Z'), status: null } as any, carrier, line: null, stands: true }));
  const [open, rest] = html.split('<details');
  // The open finding: one row, its state with its key, its text and a thumbnail of its own screenshot.
  assert.equal((open.match(/class="goal-finding"/g) ?? []).length, 1);
  assert.match(open, /Open · GY-9602/);
  assert.match(open, /The goal page hides its open items/);
  assert.match(open, /data-screenshot="goals-1280.png"/);
  assert.match(open, /class="product-screenshot thumb"/);
  for (const name of ['goals-390.png', 'work-1280.png', 'home-1280.png']) assert.doesNotMatch(open, new RegExp(`data-screenshot="${name}"`));
  assert.doesNotMatch(open, /phone layout|internal id/);
  // The two done findings sit in one collapsed '2 fixed' disclosure, then a collapsed 'All screenshots'.
  const disclosures = html.match(/<details[^>]*><summary>[^<]*<\/summary>/g) ?? [];
  assert.deepEqual(disclosures.map(d => d.replace(/<details[^>]*><summary>|<\/summary>/g, '')), ['2 fixed', 'All screenshots']);
  assert.ok(disclosures.every(d => !/ open/.test(d)), 'every disclosure starts closed');
  const [fixed, all] = html.split('All screenshots');
  assert.match(fixed, /Fixed · GY-9603[\s\S]*phone layout[\s\S]*Fixed · GY-9604[\s\S]*internal id/);
  assert.match(all, /data-screenshot="home-1280.png"/);
  // No full-size gallery: every screenshot is a thumbnail.
  assert.doesNotMatch(html, /product-screenshots/);
  assert.equal((html.match(/class="product-screenshot thumb"/g) ?? []).length, (html.match(/data-screenshot=/g) ?? []).length);
  assert.ok(rest);
  // The line counts the same split the rows show, never 'their items are open' over a '2 fixed'.
  assert.match(html, /data-fact="goal-review">3 shortfalls found · 1 open · 2 fixed</);
  // Every item done (the goal's line reads '… found'): the line still says how many are fixed.
  const settled = work.map(w => w.key === 'GY-9602' ? { ...w, stage: 'done' } : w) as Work[];
  const done = renderToStaticMarkup(createElement(GoalReviewPanel, { dashboard: { token: 't', work: settled, setSelected() {}, observedAt: 0, status: null } as any, carrier, line: '3 shortfalls found', stands: true }));
  assert.match(done, /data-fact="goal-review">3 shortfalls found · 3 fixed</);
});

test('unit:goal-review-panel-compact — a finding whose item is not loaded yet names only its key, never a false state', () => {
  const html = renderToStaticMarkup(createElement(GoalReviewPanel, { dashboard: { token: 't', work: work.filter(w => w.key !== 'GY-9604'), setSelected() {}, api: async () => ({}), observedAt: 0, status: null } as any, carrier, line: null, stands: true }));
  assert.doesNotMatch(html, /(Open|Fixed) · GY-9604/);
  assert.match(html, /disabled="">GY-9604<\/button>/);
  assert.match(html, /data-fact="goal-review">3 shortfalls found · 1 open · 1 fixed</);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { dashboard } from './helpers/dashboard-fixture.js';
import HomePage from '../web/pages/home.js';

// GY-5048: browser-tests/ui-shell-all-pages.spec.ts failed on main: "home section headings belong to cards"
// read [""]. Overview's Details section moved inside its card (details.panel) and lost its own panel class,
// but still rendered an empty <h2> while no detail was chosen. A section heading is drawn only with a detail.
test('unit:test-browser-tests-ui-shell-all-pages-spec-ts-pinned — Overview with no detail chosen renders no empty or stray section heading', () => {
  const html = renderToStaticMarkup(createElement(HomePage, dashboard({ view: 'home', board: null, api: async () => ({}) })));
  assert.match(html, /class="overview-details"/, 'the Details section is rendered');
  // The spec's rule: a section's own h2 sits in a card (.panel, .modal) or the goals block.
  const strays = [...html.matchAll(/<section([^>]*)>\s*<h2[^>]*>(.*?)<\/h2>/g)]
    .filter(([, attrs]) => !/class="[^"]*\b(panel|modal|overview-goals)\b/.test(attrs))
    .map(([, , text]) => text);
  assert.deepEqual(strays, []);
  assert.doesNotMatch(html, /<h2[^>]*><\/h2>/, 'no empty heading');
});

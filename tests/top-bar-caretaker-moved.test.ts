import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MainTopBar } from '../web/components/top-bar.js';
import { CaretakerFaults, caretakerSummary } from '../web/components/caretaker.js';

// GY-5599: the Caretaker fault and filing code lives in web/components/caretaker.tsx, so the UI items that keep changing the top bar
// stop conflicting with it. The top bar imports it back and renders the Caretaker pill exactly as before.
test('unit:top-bar-caretaker-moved — the caretaker fault and filing code lives in caretaker.tsx, the top bar imports it, and the pill renders as before', () => {
  const topBar = readFileSync(new URL('../web/components/top-bar.tsx', import.meta.url), 'utf8');
  const caretaker = readFileSync(new URL('../web/components/caretaker.tsx', import.meta.url), 'utf8');
  for (const name of ['caretakerSummary', 'CaretakerFaultList', 'CaretakerFiling', 'filingsOf', 'filingsHeading', 'CaretakerFilings']) {
    assert.match(caretaker, new RegExp(`(function|interface|const) ${name}\\b`), `${name} is defined in caretaker.tsx`);
    assert.doesNotMatch(topBar, new RegExp(`(function|interface|const) ${name}\\b`), `${name} is no longer defined in top-bar.tsx`);
  }
  assert.match(topBar, /from '\.\/caretaker'/, 'the top bar imports the caretaker code back');

  // The pill renders the same through the top bar as the moved component renders it alone.
  const status = { repository: 'owner/project', caretaker: { faults: [{ summary: 'Builder stalled', view: 'lead' }] },
    caretakerFilings: [{ faultKey: 'f1', title: 'Fault on this install', key: 'GY-3', href: '#GY-3', reason: null, at: '2026-12-08T20:00:00.000Z' }] };
  const bar = renderToStaticMarkup(createElement(MainTopBar, { view: 'work', setView: () => {}, status, selected: null, features: {}, work: [], observedAt: 0, connected: true } as unknown as Parameters<typeof MainTopBar>[0]));
  const { faults, minutesAgo } = caretakerSummary(status as never, [], 0);
  const alone = renderToStaticMarkup(createElement(CaretakerFaults, { status: status as never, faults, minutesAgo, connected: true, open: () => {} }));
  assert.ok(bar.includes(alone), 'the top bar renders the Caretaker fault list the moved component renders');
  assert.match(alone, /^<details class="caretaker-faults"><summary class="caretaker-count"><span class="caretaker-dot" aria-hidden="true"><\/span><span class="caretaker-label">Caretaker: <\/span>1 fault · 0 min ago<\/summary><div class="caretaker-faults-panel"><h3 class="caretaker-panel-heading">Filed to Mainworks · 24 h<\/h3><ul class="caretaker-filings"/);
});

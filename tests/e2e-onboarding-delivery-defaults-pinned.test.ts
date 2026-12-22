import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
// The page registry first: the top bar imports it back (web/components/top-bar.tsx), so a Settings-first import reads settingRows before Settings has run.
import '../web/pages/index.js';
import SettingsPage, { settingRows } from '../web/pages/settings.js';
import type { Dashboard } from '../web/pages/dashboard.js';
import type { Principal } from '../src/model.js';
import { parseCase } from '../src/e2e/case.js';
import { runCases, summarize } from '../src/e2e/runner.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { mainworksRepository } from '../src/release.js';

// GY-5136: the scheduled full run failed e2e:onboarding-delivery-defaults at step 7, "open the delivery view":
// locator.click: Timeout 30000ms exceeded. Since GY-4959 Settings is one page with five tabs: Delivery is a tab
// (role tab), and the delivery defaults sit in its Environments row, which the page holds closed until a click
// unfolds it. The case clicked a button "Delivery" that the page no longer had. The case now opens the Delivery
// tab and unfolds Environments, as the Settings specs do (browser-tests/settings-row.ts). Here the Settings page
// stands as the case leaves it once its clicks have unfolded Environments; every text the case reads must be shown
// in that open row. Rendering the page also keeps this file in a trial's selection whenever the Settings page
// changes; the test below runs the case itself.

type BrowserStep = { kind: string; action?: string; role?: string; text?: string; exact?: boolean };
const steps = JSON.parse(readFileSync('e2e/cases/onboarding-delivery-defaults.json', 'utf8')).steps as BrowserStep[];
/** The rapid delivery defaults /api/status reports for a repository that declares a local delivery: the fixture e2e-serve serves (scripts/e2e-delivery-fixture.mjs). */
const status = { actor: { role: 'admin' }, project: { delivery: { mode: 'local', previews: 'local', candidateMaxChanges: 5, productionVerification: true, applications: [{ id: 'site', kind: 'static', directory: 'public' }], cases: {} } }, deploy: { configured: false } };
const settingsPage = (view: string) => renderToStaticMarkup(createElement(SettingsPage, { view, status, work: [], observedAt: Date.now(), features: {}, api: async () => ({}), token: '', setView: () => {}, setSelected: () => {}, signOut: () => {} } as unknown as Dashboard));

test('unit:e2e-onboarding-delivery-defaults-pinned — the case opens the Delivery tab, then the Environments row, whose open body shows every text the case reads', () => {
  const opened = steps.findIndex(step => step.action === 'click' && step.role === 'link' && step.text === 'Settings');
  assert.ok(opened >= 0, 'the case opens Settings');
  const after = steps.slice(opened + 1);
  const unfold = after.findIndex(step => step.action === 'click' && step.role === undefined);
  assert.ok(unfold >= 0, 'the case unfolds a Settings row before reading it');
  const row = settingRows.find(entry => entry.label === after[unfold]!.text);
  assert.ok(row, `Settings has a row named "${after[unfold]!.text}"`);
  const tab = after[unfold - 1];
  assert.ok(tab?.action === 'click' && tab.role === 'tab' && tab.text === row.tab, `the step before it opens the row's tab as the page offers it: role tab "${row.tab}"`);
  const html = settingsPage(row.id);
  const open = html.indexOf(`data-setting="${row.id}" open=""`);
  assert.ok(open >= 0, `"${row.label}" is open when Settings opens on it`);
  const body = html.slice(open, html.indexOf('</details>', open));
  for (const step of after.filter(step => step.action === 'expectText')) assert.ok(body.includes(step.text!), `the open "${row.label}" row shows "${step.text}"`);
  const selected = html.indexOf(`>${row.tab}</button>`);
  assert.ok(selected >= 0 && /^<button type="button" role="tab" aria-selected="true"/.test(html.slice(html.lastIndexOf('<button', selected), selected)), `"${row.tab}" is the selected tab`);
});

// The case's served steps as a catalog shard's runner runs them: the built dashboard this server serves, the
// delivery defaults /api/status reads from this checkout's mainworks.json (a local delivery), and Chromium. A
// render of the Settings page alone sees neither the shell and the sign-in nor the runner, so this is what fails
// when the case and the served dashboard drift apart (GY-5094).

const operator: Principal = { id: 'e2e-operator', role: 'admin', sessionKind: 'human' };
const token = `trial-${randomUUID()}`;
let url = '';
useTestStore('e2e_onboarding_delivery_defaults_pinned', { repository: mainworksRepository, principals: [operator], credentials: [{ ...operator, token }] }, ctx => { url = ctx.url; });

test('unit:e2e-onboarding-delivery-defaults-pinned — the shipped case passes against the served dashboard: its sign-in, the Delivery tab, the Environments row, and in Chromium the defaults read once the row is open', { timeout: 180_000 }, async () => {
  await ensureDashboardBuilt(process.cwd());
  const file = 'e2e/cases/onboarding-delivery-defaults.json';
  const report = await runCases([{ file, definition: parseCase(file, readFileSync(file, 'utf8')) }],
    { url, token, withholdSecrets: true, artifactsDirectory: await temporaryDirectory('e2e-onboarding-delivery-defaults-pinned') });
  const outcome = report.cases[0]!;
  assert.equal(outcome.verdict, 'passed', outcome.failingStep ? `step ${outcome.failingStep.index + 1} ${outcome.failingStep.name}: ${outcome.failingStep.reason}` : summarize(report));
});

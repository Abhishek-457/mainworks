import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { fleetView, foldObservations, type AgentRegistry } from '../src/model/registry.js';
import { registryDocFixture } from './helpers/registry-fixture.js';
import { ConnectWizard, FleetOverview } from '../web/pages/fleet.js';
import { useTestStore } from './helpers/test-store.js';
import { api } from './helpers/api.js';

const LOGIN_HOME = 'login-host-a';
const OTHER_HOST = 'lead-host-b';
const adminToken = `owner-${'t'.repeat(40)}`;
let url = '';
useTestStore('gy-4087-connect-login-home', { credentials: [{ id: 'owner', role: 'admin', token: adminToken }] }, ctx => { url = ctx.url; });
const now = Date.parse('2026-11-28T12:00:00Z');
const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

function buildRegistry(): AgentRegistry {
  let doc = registryDocFixture({
    runtimes: ['claude', 'codex', 'pi', 'muse', { name: 'agy', launch: { kind: 'agy', args: [], environment: {}, homeVariable: 'AGY_HOME', modelFlag: '--model', toolsFlag: null, login: null, loginFile: null } }],
    models: [{ name: 'opus', id: 'claude-opus-4-6' }, { name: 'gpt', id: 'gpt-5.4' }, { name: 'glm', id: 'zai/glm-5.1' }],
    accounts: [['claude-a', 'claude', 'opus', LOGIN_HOME], ['codex-a', 'codex', 'gpt', OTHER_HOST], ['pi-a', 'pi', 'glm', LOGIN_HOME], ['muse-b', 'muse', 'opus', OTHER_HOST], ['muse-a', 'muse', 'opus', LOGIN_HOME], ['agy-a', 'agy', 'opus', LOGIN_HOME]]
      .map(([name, runtime, model, host]) => ({ name, runtime, model, credential: { host, home: `/home/owner/.coding_agents/${name}` } })),
    roles: [{ name: 'worker', accounts: ['claude-a', 'codex-a', 'pi-a', 'muse-b', 'muse-a', 'agy-a'], concurrency: 4 }, { name: 'master', accounts: ['claude-a'], concurrency: 1 }],
    reason: 'login home UI fixture', at: iso(-60_000),
  });

  doc = applyRegistryMutation(doc, 'login-home.set', {
    loginHome: { host: LOGIN_HOME, target: 'http://100.64.0.1:4395' },
    reason: 'name login home',
  }, { actor: 'operator', at: iso(-50_000) }).registry;

  // Factories are derived from real linked installs reporting observations, never typed manually.
  foldObservations(doc, {
    host: OTHER_HOST,
    observations: [],
    loginHomeReachable: { host: LOGIN_HOME, reachable: true, error: null, factory: 'factory-alpha', factories: ['factory-alpha', 'factory-beta'] },
  }, { actor: 'lead-b', at: iso(-30_000) });

  return doc;
}

const rowMarkup = (html: string, name: string) => {
  const start = html.indexOf(`data-account-row="${name}"`);
  assert.ok(start >= 0, `row for ${name} exists`);
  return html.slice(start, html.indexOf('</tr>', start));
};

test('e2e:agents-page-shows-login-home — Settings → Agents shows login home and derived factories once, differing login hosts per row, pi/muse/agy placement, unreachable next step, and Connect at login home', async () => {
  const doc = buildRegistry();
  const view = fleetView(doc, now);
  const html = renderToStaticMarkup(createElement(FleetOverview, { fleet: view, now }));

  // Each account appears once.
  assert.equal(html.split('data-account-row=').length - 1, 6, 'each account appears exactly once');

  // Login home and derived factories appear once above the table, NOT repeated on every row.
  const bannerStart = html.indexOf(`data-login-home="${LOGIN_HOME}"`);
  assert.ok(bannerStart >= 0, 'login home summary is rendered');
  const tableStart = html.indexOf('<table');
  assert.ok(bannerStart < tableStart, 'login home summary appears above the accounts table');
  const banner = html.slice(bannerStart, tableStart);
  assert.ok(banner.includes(LOGIN_HOME), 'banner names login home');
  assert.ok(banner.includes('factory-alpha') && banner.includes('factory-beta'), 'banner lists derived factories');

  const tableHtml = html.slice(tableStart, html.indexOf('</table>', tableStart)).replace(/<tr[^>]*account-details-row[\s\S]*?<\/tr>/g, '');
  assert.equal(tableHtml.includes('factory-alpha'), false, 'factory list is not repeated inside the accounts table');
  assert.equal(tableHtml.includes(LOGIN_HOME), false, 'login home host is not repeated on every login-home account row');

  // Account cell: accounts on login home read "Login home"; differing host shows its own host.
  assert.ok(rowMarkup(tableHtml, 'claude-a').includes('class="account-host"'), 'claude-a shows its login host label');
  assert.match(rowMarkup(tableHtml, 'claude-a'), /Login home/i, 'claude-a points to Login home');
  assert.ok(rowMarkup(tableHtml, 'codex-a').includes(OTHER_HOST), 'codex-a names its differing host');

  // GY-5493: pi and agy run on Lead and build machines, with no Lead-only badge; a Lead-only kind (muse) still says so.
  for (const name of ['pi-a', 'agy-a']) {
    const row = rowMarkup(tableHtml, name);
    assert.equal(row.includes('not build machines'), false, `${name} has no Lead-only badge: ${row}`);
    assert.equal(view.accounts.find(account => account.name === name)?.runsOn, 'Lead and build machines', `${name} runs on Lead and build machines`);
  }
  assert.ok(rowMarkup(tableHtml, 'muse-a').includes('Lead machines only (not build machines)'), 'muse-a states where it can run');
  const museBRow = rowMarkup(tableHtml, 'muse-b');
  assert.ok(museBRow.includes(`<span class="account-host">${OTHER_HOST}</span>`), `muse-b names its host: ${museBRow}`);
  assert.ok(museBRow.includes('This machine only (not build machines)</small>'), `muse-b says This machine only without repeating host: ${museBRow}`);
  assert.equal(museBRow.includes(`${OTHER_HOST} only (not build machines)</small>`), false, `muse-b does not repeat host in visible text: ${museBRow}`);

  // Unreachable login home: host named once in the alert, includes a plain next step, row Why omits host, no false "not logged in".
  foldObservations(doc, {
    host: OTHER_HOST,
    observations: [],
    loginHomeReachable: { host: LOGIN_HOME, reachable: false, error: 'connect ECONNREFUSED' },
  }, { actor: 'lead-b', at: iso(-10_000) });
  const unreachableView = fleetView(doc, now);
  const unreachableHtml = renderToStaticMarkup(createElement(FleetOverview, { fleet: unreachableView, now }));
  const alertStart = unreachableHtml.indexOf('data-login-home-unreachable');
  assert.ok(alertStart >= 0, 'unreachable alert is rendered');
  const alertEnd = unreachableHtml.indexOf('</div>', alertStart);
  const alertHtml = unreachableHtml.slice(alertStart, alertEnd);
  assert.equal(alertHtml.split(LOGIN_HOME).length - 1, 1, `unreachable alert names ${LOGIN_HOME} once, not twice: ${alertHtml}`);
  assert.match(alertHtml, /login-home serve|tailnet/i, `unreachable alert gives a concrete next step: ${alertHtml}`);
  const claudeUnreachableRow = rowMarkup(unreachableHtml, 'claude-a');
  assert.ok(claudeUnreachableRow.includes('>login home unreachable</span>'), `account row status shows login home unreachable without repeating host: ${claudeUnreachableRow}`);
  assert.equal(claudeUnreachableRow.includes(`>login home unreachable (${LOGIN_HOME})</span>`), false, 'account row status does not repeat login home host');
  assert.equal(claudeUnreachableRow.includes('not logged in'), false, 'account row never shows a false not logged in');

  // ConnectWizard defaults to the login home host when set.
  const wizardHtml = renderToStaticMarkup(createElement(ConnectWizard, {
    providers: [{ id: 'claude', label: 'Claude', kind: 'subscription', tier: 'strong', help: 'Claude subscription' }],
    hosts: [
      { host: OTHER_HOST, registeredAt: iso(-60_000) },
      { host: LOGIN_HOME, registeredAt: iso(-60_000) },
    ],
    loginHome: LOGIN_HOME,
    wizard: { open: true, provider: 'claude', host: null, key: '', error: '', busy: '' },
    setWizard: () => {},
    onConnect: () => {},
    onClose: () => {},
  }));
  assert.match(wizardHtml, new RegExp(`<option value="${LOGIN_HOME}"[^>]*selected[^>]*>${LOGIN_HOME} \\(login home\\)</option>`), `ConnectWizard selects login home by default: ${wizardHtml}`);

  // Server POST /api/agent-registry/connect defaults host to the configured login home when host is omitted.
  const setRes = await api(url, adminToken, 'agent-registry/login-home', {
    body: { host: LOGIN_HOME, target: 'http://100.64.0.1:4395', reason: 'set login home' },
  });
  assert.equal(setRes.status, 200);

  const connectRes = await api(url, adminToken, 'agent-registry/connect', {
    body: { provider: 'claude', reason: 'sign in at login home' },
  });
  assert.equal(connectRes.status, 200, `connect without host should succeed using login home, got ${connectRes.status}: ${JSON.stringify(connectRes.body)}`);
  const created = connectRes.body as { host: string; provider: string; state: string };
  assert.equal(created.host, LOGIN_HOME, 'connect request targets the login home');
  assert.equal(created.provider, 'claude');
  assert.equal(created.state, 'pending');
});

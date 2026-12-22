import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { completionProfiles, frameworkReportFormats, readinessChecklist } from '../src/readiness.js';
import { reportFormats } from '../src/report-adapters.js';
import { buildProposal } from '../src/onboarding.js';

const example = JSON.parse(await readFile('examples/setup-proposal.json', 'utf8'));
const connected = { url: 'https://mainworks.example.test', reachable: true, role: 'admin' };
const applied = { proposal: '.mainworks/setup-proposal.json', appliedAt: '2026-09-18T10:00:00.000Z', githubApp: { appId: 1, slug: 'mainworks-orders' }, drift: [], unreadable: [] };

test('a fully configured through-merge repository is ready, and every missing item names its recovery', () => {
  const ready = readinessChecklist('through-merge', { repository: 'owner/orders-api', server: connected, setup: applied, proposal: example });
  assert.equal(ready.ready, true); assert.deepEqual(ready.summary, { ready: ready.items.length, missing: 0, unknown: 0 });
  assert.ok(ready.items.every(i => i.status === 'ready' && i.recovery === null));
  assert.match(ready.next, /file what you want built/);
  // Nothing supplied: nothing is ready, and each item says what to do. Unknown is never ready.
  const bare = readinessChecklist('through-merge', {});
  assert.equal(bare.ready, false); assert.equal(bare.summary.ready, 0);
  assert.ok(bare.items.every(i => i.status !== 'ready' && typeof i.recovery === 'string' && i.recovery.length > 20));
  const unreachable = readinessChecklist('through-merge', { repository: null, server: { url: 'http://127.0.0.1:4310', reachable: false, failure: 'fetch failed' }, setup: { proposal: null, appliedAt: null, githubApp: null, drift: [], unreadable: [] }, proposal: null });
  const byId = Object.fromEntries(unreachable.items.map(i => [i.id, i]));
  assert.equal(byId.repository.status, 'missing'); assert.match(byId.repository.recovery!, /git remote add origin/);
  assert.equal(byId.server.status, 'missing'); assert.match(byId.server.recovery!, /MAINWORKS_URL and MAINWORKS_TOKEN/); assert.match(byId.server.detail, /fetch failed/);
  assert.equal(byId['setup-proposal'].status, 'missing'); assert.match(byId['setup-proposal'].recovery!, /init --scan/);
  assert.equal(byId['github-app'], undefined, 'no GitHub App item: the deploy key is the install\'s only remote credential (GY-2010)');
  assert.equal(unreachable.next, byId.repository.recovery);
});

test('a missing credential role is reported with direct recovery', () => {
  const worker = readinessChecklist('through-merge', { repository: 'owner/orders-api', server: { ...connected, role: 'worker' }, setup: applied, proposal: example });
  const role = worker.items.find(i => i.id === 'credential-role')!;
  assert.equal(role.status, 'missing'); assert.match(role.recovery!, /operator \(admin\) credential/);
  const drifted = readinessChecklist('through-merge', { repository: 'owner/orders-api', server: connected, setup: { ...applied, drift: ['stack changed'] }, proposal: example });
  assert.match(drifted.items.find(i => i.id === 'setup-proposal')!.recovery!, /Rerun `mainworks init --scan`/);
  const unreadable = readinessChecklist('through-merge', { repository: 'owner/orders-api', server: connected, setup: { ...applied, unreadable: ['.mainworks/setup-proposal.json invalid'] }, proposal: example });
  assert.equal(unreadable.items.find(i => i.id === 'setup-proposal')!.status, 'missing');
});

test('unsupported test formats are named with a recovery, and every supported framework maps to a shipped adapter', () => {
  for (const mapping of Object.values(frameworkReportFormats)) assert.ok(reportFormats.includes(mapping.format));
  const cypress = readinessChecklist('through-merge', { repository: 'owner/app', server: connected, setup: applied, proposal: { ...example, stack: { ...example.stack, frameworks: ['cypress', 'vitest'] } } });
  const formats = cypress.items.find(i => i.id === 'test-formats')!;
  assert.equal(formats.status, 'missing'); assert.match(formats.detail, /cypress → unsupported/); assert.match(formats.detail, /vitest → junit-xml-v1/);
  assert.match(formats.recovery!, /cypress: no adapter/); assert.match(formats.recovery!, /Supported formats:/);
  const none = readinessChecklist('through-merge', { repository: 'owner/app', server: connected, setup: applied, proposal: { ...example, stack: { ...example.stack, frameworks: [] } } });
  assert.equal(none.items.find(i => i.id === 'test-formats')!.status, 'missing'); assert.match(none.items.find(i => i.id === 'test-formats')!.recovery!, /never invents coverage/);
  // A scanned repository declaring Playwright and pytest is fully supported.
  const scanned = buildProposal({ files: ['package.json', 'tests/app.spec.ts', '.github/workflows/ci.yml'], contents: { 'package.json': JSON.stringify({ scripts: { test: 'playwright test' }, devDependencies: { '@playwright/test': '1.63.0', vitest: '3.0.0' } }), '.github/workflows/ci.yml': 'on: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n' } }, { repository: 'owner/app' });
  const supported = readinessChecklist('preview-validation', { repository: 'owner/app', server: connected, setup: applied, proposal: scanned });
  assert.equal(supported.items.find(i => i.id === 'test-formats')!.status, 'ready');
  assert.equal(supported.items.find(i => i.id === 'e2e-suite')!.status, 'ready');
});

test('preview validation checks the suite without the retired runner registrations, and production verification stays honest about D3', () => {
  const merge = readinessChecklist('through-merge', { repository: 'owner/orders-api', server: connected, setup: applied, proposal: example });
  assert.ok(!merge.items.some(i => ['runner-registration', 'approved-bundle', 'e2e-suite'].includes(i.id)));
  const preview = readinessChecklist('preview-validation', { repository: 'owner/orders-api', server: connected, setup: applied, proposal: example });
  const ids = preview.items.map(i => i.id);
  for (const id of ['e2e-suite', 'deploy-target']) assert.ok(ids.includes(id), id);
  assert.equal(preview.items.find(i => i.id === 'e2e-suite')!.status, 'missing', 'the example declares vitest only');
  assert.equal(readinessChecklist('preview-validation', { repository: 'owner/orders-api', server: connected, setup: applied, proposal: { ...example, stack: { ...example.stack, frameworks: ['@playwright/test'] } } }).ready, true);
  const production = readinessChecklist('production-verification', { repository: 'owner/orders-api', server: connected, setup: applied, proposal: { ...example, stack: { ...example.stack, frameworks: ['@playwright/test'] } } });
  assert.equal(production.ready, false);
  const observation = production.items.find(i => i.id === 'production-observation')!;
  assert.equal(observation.status, 'missing'); assert.match(observation.detail, /not shipped/); assert.match(observation.recovery!, /manual proof/);
  assert.throws(() => readinessChecklist('done' as any, {}), /Unknown completion profile/);
  assert.deepEqual([...completionProfiles], ['through-merge', 'preview-validation', 'production-verification']);
});


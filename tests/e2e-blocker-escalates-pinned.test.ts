import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import MasterPage from '../web/pages/master.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { Store } from '../src/store.js';
import type { Principal } from '../src/model.js';
import { parseCase } from '../src/e2e/case.js';
import { runCases, summarize } from '../src/e2e/runner.js';
import { gitRepo } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';
import { databaseUrl } from './helpers/postgres.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { listen } from './helpers/http-server.js';
import { mainworksRepository } from '../src/release.js';

// GY-3967: the daily catalog failed e2e:blocker-escalates at step 8, filling "Access token". A remote
// catalog shard runs scripts/e2e-shard.mjs over a bare checkout of the commit, which has no dist/, so the
// e2e serve had no sign-in page to show. The shard builds the checkout first, as a trial does (GY-3968),
// and only where the project declares a build: a checkout with none still runs its cases.

const repo = fileURLToPath(new URL('..', import.meta.url));

async function shard(files: Record<string, string>) {
  const { root } = await gitRepo({ label: 'e2e-shard-sign-in', files, message: 'fixture' });
  await writeFile(join(root, 'list'), 'e2e/cases/sign-in.json\n');
  try {
    execFileSync(process.execPath, ['--import', join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs'), join(repo, 'scripts', 'e2e-shard.mjs'), 'list', 'records', '60000'], { cwd: root, stdio: 'pipe' });
  } catch { /* the records say which case failed */ }
  return (await readFile(join(root, 'records'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).map(entry => [entry.proof, entry.executed, entry.failed, entry.failingStep ?? null]);
}

const fixture = (check: string, scripts?: Record<string, string>) => ({
  'package.json': JSON.stringify({ name: 'fixture', ...(scripts ? { scripts } : {}) }),
  'mainworks.json': JSON.stringify({ delivery: { mode: 'local', applications: [{ id: 'site', kind: 'static', directory: 'site' }], cases: { 'sign-in': 'site' } } }),
  'site/index.html': '<h1>fixture</h1>\n',
  'e2e/cases/sign-in.json': JSON.stringify({ id: 'sign-in', title: 'The served dashboard has its sign-in page', tags: ['api'], target: 'any', required: false,
    steps: [{ kind: 'command', name: 'the sign-in page is there', run: check, timeoutSeconds: 30 }] }),
});

test('unit:e2e-blocker-escalates-pinned — a catalog shard builds the dashboard before its cases, so the sign-in page exists; a checkout with no build still runs', { timeout: 120_000 }, async () => {
  const build = `node -e "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.html','<label>Access token</label>')"`;
  assert.deepEqual(await shard(fixture('grep -q "Access token" dist/index.html', { build })), [['e2e:sign-in', 1, 0, null]], 'the shard built the sign-in page before the case ran');
  assert.deepEqual(await shard(fixture('true')), [['e2e:sign-in', 1, 0, null]], 'a project with no build script runs its cases unbuilt');
});

// GY-5097: the daily catalog failed e2e:blocker-escalates at step 11, "the fresh blocker still waits on the
// Lead": locator.waitFor: Timeout 30000ms exceeded. The Lead page keeps Not moving as one collapsed line (a
// closed <details> under the composer, GY-4958), so the fresh blocker's title is a button the page holds but
// does not show, and expectText waits 30 s for a visible one. The case opens the fold first, as the
// product-review case does (GY-4096). Here the Lead page stands as the case leaves it once its unblock step
// cleared the aged blocker; every text the case expects on it must be shown, or sit in a fold an earlier
// step opens exactly once. Rendering the page also keeps this file in a trial's selection whenever the
// Lead page changes; the test below runs the case itself.

type BrowserStep = { kind: string; action?: string; role?: string; text?: string; exact?: boolean };
/** Whether a browser step's text names `text` as its locator does: itself, or a part of it when the case says `exact: false`. */
const names = (step: BrowserStep, text: string) => step.exact === false ? text.toLowerCase().includes(step.text!.toLowerCase()) : text === step.text;

const now = Date.parse('2026-12-06T12:00:00Z'), minute = 60_000, iso = (at: number) => new Date(at).toISOString();
/** One of the two items the case seeds (scripts/e2e-seed-blocker-escalation.mjs): a worker blocked it two minutes ago, unless it was unblocked. */
const seeded = (n: number, key: string, title: string, blocker: string | null) => workFixture({
  id: `3280a000-0000-4000-8000-${String(n).padStart(12, '0')}`, key, title, type: 'bug', priority: 2, epoch: 1, revision: 2, sessions: [],
  createdAt: iso(now - 3 * minute), updatedAt: iso(now), stageEnteredAt: iso(now - 3 * minute),
  criteria: [{ id: 'AC-1', text: 'The export works', proofs: ['unit:export', 'e2e:blocker-escalates'] }],
  gates: [{ name: 'ready', passed: false, reasons: blocker ? [blocker] : [] }], blocker, blockedAt: blocker ? iso(now - 2 * minute) : null,
  pipeline: { attempts: [{ epoch: 1, owner: 'e2e-worker', claimedAt: iso(now - 3 * minute), endedAt: iso(now - 2 * minute), end: 'released' }],
    submittedAt: null, resubmittedAt: null, reworkRounds: 0, interventions: { blocked: 1, requirements: 0 } },
});
const work = [seeded(1, 'GY-EBLOCKED', 'Escalated worker blocker', null), seeded(2, 'GY-EFRESH', 'Fresh worker blocker', 'the export test needs a fixture file the worker cannot write yet')];

test('unit:e2e-blocker-escalates-pinned — every text the case expects on the Lead page is shown, or sits in a fold an earlier step opens exactly once', () => {
  const steps = JSON.parse(readFileSync('e2e/cases/blocker-escalates.json', 'utf8')).steps as BrowserStep[];
  const html = renderToStaticMarkup(createElement(MasterPage, { work, observedAt: now, token: '', api: async () => ({}), setSelected: () => {}, action: async () => {}, busy: false }));
  const lead = steps.findIndex(step => step.action === 'click' && step.text === 'Lead');
  assert.ok(lead >= 0, 'the case opens the Lead page');
  const expected = steps.map((step, index) => ({ step, index })).filter(({ step, index }) => index > lead && step.action === 'expectText');
  assert.equal(expected.length, 1, 'the case reads the fresh blocker on the Lead page');
  for (const { step, index } of expected) {
    const at = html.indexOf(step.text!);
    assert.ok(at >= 0, `the Lead page renders "${step.text}"`);
    if (step.role === 'button') assert.ok(html.lastIndexOf('<button', at) > html.lastIndexOf('</button>', at), `"${step.text}" is a button, as the step reads it`);
    const fold = html.lastIndexOf('<details', at);
    if (fold < 0 || html.indexOf('</details>', fold) < at) continue;
    const summary = /<summary>([^<]+)<\/summary>/.exec(html.slice(fold))![1];
    const opens = steps.slice(lead + 1, index).filter(other => other.action === 'click' && names(other, summary)).length;
    const openAtLoad = /\sopen(?=[\s=>]|$)/.test(html.slice(fold, html.indexOf('>', fold)));
    assert.equal(opens, openAtLoad ? 0 : 1, openAtLoad
      ? `"${step.text}" sits in the fold "${summary}", open when the page loads, so a click would close it before the case reads it`
      : `"${step.text}" sits in the fold "${summary}", closed when the page loads, so the case must click it open exactly once before reading it`);
  }
});

// The case's served steps as a catalog shard's runner runs them: the built dashboard this server serves,
// the seed step writing both blockers into the control plane's database, the operator's unblock, Chromium.
// A render of the Lead page alone sees neither the shell and the sign-in nor the runner, so this is what
// fails when the case and the served dashboard drift apart (GY-5094). The case's first step is the
// loop-side proof's own test file (tests/blocker-escalates.test.ts), which the suite runs itself.

test('unit:e2e-blocker-escalates-pinned — the shipped case passes against the served dashboard: its seed, the operator\'s unblock, and in Chromium the fresh blocker read once the case has opened Not moving', { timeout: 180_000 }, async () => {
  // The principal and token scripts/e2e-serve.mjs gives the case's steps.
  const operator: Principal = { id: 'e2e-operator', role: 'admin', sessionKind: 'human' }, token = `trial-${randomUUID()}`;
  await ensureDashboardBuilt(process.cwd());
  const connection = await databaseUrl('e2e-blocker-escalates-pinned');
  const store = new Store(connection); await store.init();
  const file = 'e2e/cases/blocker-escalates.json', definition = parseCase(file, readFileSync(file, 'utf8'));
  let close: (() => Promise<void>) | undefined, seed = '';
  try {
    const serving = await listen(server(new Engine(store, 120, mainworksRepository), [{ ...operator, token }], {})); close = serving.close;
    // The seed step reads the database the serve records under its own port (GY-3666), as that serve writes it.
    seed = join('.mainworks', `e2e-serve-${serving.port}.json`);
    await mkdir(dirname(seed), { recursive: true });
    await writeFile(seed, JSON.stringify({ databaseUrl: connection }), { mode: 0o600 });
    assert.equal(definition.steps[0]?.kind, 'command', 'the case opens with the loop-side proof\'s own test run');
    const report = await runCases([{ file, definition: { ...definition, steps: definition.steps.slice(1) } }],
      { url: serving.url, token, withholdSecrets: true, artifactsDirectory: await temporaryDirectory('e2e-blocker-escalates-pinned') });
    assert.equal(report.cases[0]?.verdict, 'passed', summarize(report));
  } finally { await rm(seed, { force: true }); await close?.(); await store.close(); }
});

import { after, test } from 'node:test';
import { patchEnv } from './helpers/env.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import type { Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import type { Principal, Work } from '../src/model.js';
import { MatrixView, TestsView, type MatrixFilter } from '../web/pages/tests.js';
import { gitRepo } from './helpers/git-repo.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';

// The item this test files carries an e2e proof, so the policy in force says how a head is served for
// it; the policy is read once per process, and nothing reads it ahead of this line.
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-3278 AC-3: the Tests page's default view is the environment matrix — every E2E case, grouped
// by its first tag, with its latest result in each place it runs (Trial, Main, Served, Nightly),
// read from the run ledger and the batch gate's record; a place with no record reads '—' (GY-3485).
// GY-4829: the list fits one screen — the failing and never-run cases are listed first, every group
// is one collapsed line with its counts that expands on click, and a search box filters by name.

const operator: Principal = { id: 'operator', role: 'admin' };
const token = `operator-${'t'.repeat(32)}`;
const repository = 'owner/shop';
let store: Store, engine: Engine, url: string, checkout: string, restoreEnv: (() => void) | undefined;

useTestStore('tests-page-matrix', { repository, credentials: [{ ...operator, token }] }, async ctx => {
  ({ store, engine, url } = ctx);
  // The served main holds both case files; the batch gate's record sits in the same checkout.
  checkout = await temporaryDirectory('tests-page-matrix-main');
  await mkdir(join(checkout, 'e2e/cases'), { recursive: true });
  for (const id of ['case-a', 'case-b']) await writeFile(join(checkout, `e2e/cases/${id}.json`), '{}');
  (await gitRepo({ root: checkout, files: {}, message: 'main' })).git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  engine.gitRunner = gitRunnerFor(checkout);
  restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: checkout });
});
after(() => restoreEnv?.());

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const noop = () => {};
const iso = (offset: number) => new Date(Date.now() + offset).toISOString();
const hour = 3_600_000;
/** The rendered element tree with every function component expanded (none of the matrix's own use hooks), so a button's handler can be called. */
function expand(node: any): any {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object' || !('props' in node)) return node;
  if (typeof node.type === 'function') return expand(node.type(node.props));
  return { ...node, props: { ...node.props, children: expand(node.props.children) } };
}
function find(node: any, match: (props: any) => boolean): any {
  if (Array.isArray(node)) { for (const child of node) { const found = find(child, match); if (found) return found; } return null; }
  if (!node || typeof node !== 'object' || !('props' in node)) return null;
  return match(node.props) ? node : find(node.props.children, match);
}

async function define(id: string, tags: string[], createdAt: string, required = false) {
  const document = { id, title: `Case ${id.slice(-1).toUpperCase()}`, purpose: 'p', setup: [], steps: ['s'], expected: ['e'], environment: 'any', runner: 'mainworks-e2e',
    testPath: `e2e/cases/${id}.json`, tags, required, revision: 1, hash: 'h', createdAt, createdBy: 'operator' };
  await store.pool.query('INSERT INTO scenarios(id,revision,document) VALUES($1,1,$2)', [id, JSON.stringify(document)]);
}
async function run(id: string, key: string, document: Record<string, unknown>) {
  await store.pool.query('INSERT INTO scenario_runs(scenario,run_key,document) VALUES($1,$2,$3)', [id, key, JSON.stringify({ scenarioId: id, proof: `e2e:${id}`, scenarioRevision: 1,
    executed: 2, skipped: 0, sha: 'a'.repeat(40), baseSha: '', policyRevision: 0, workId: '', workKey: '', pr: null, evidenceId: '', producer: 'operator', ...document })]);
}

test('e2e:tests-page-matrix — the matrix shows each case\'s result per place, group counts and column totals; the failing case is listed first and only failing leaves it; a group unfolds on click and the search box filters by name', async () => {
  const work = await engine.execute(operator, 'create', null, { title: 'Dashboard loads', criteria: [{ id: 'AC-1', text: 'The dashboard loads', proofs: ['e2e:case-a'] }] }, randomUUID()) as Work;
  // Case A (dashboard) is registered after the last nightly run, so the nightly never ran it; case B (review) is older.
  await define('case-a', ['dashboard', 'ui'], iso(0), true);
  await define('case-b', ['review'], iso(-48 * hour));
  // Case A passed in its merge trial and failed against the served release.
  await run('case-a', 'a-trial', { result: 'pass', environment: 'merge-writer-trial', workId: work.id, workKey: work.key, run: { kind: 'producer', id: 'ev-1', attempt: null, url: null }, at: iso(-3 * hour) });
  await run('case-a', 'a-served', { result: 'fail', environment: 'shop.example', run: { kind: 'e2e', id: 'run-2', attempt: null, url: null }, at: iso(-1 * hour),
    e2e: { baseUrl: 'https://shop.example', durationMs: 1000, failingStep: { index: 1, name: 'opens the dashboard', reason: 'status 500' } } });
  // The batch gate passed case A on main; the nightly ran the catalog, case B passing.
  const gate = bootstrapGate(repository, 'b'.repeat(40));
  gate.lastOutcome = { tip: 'b'.repeat(40), outcome: 'verified', reason: null, finishedAt: iso(-2 * hour), cases: { 'case-a': 'pass' } };
  gate.diagnosticsAt = iso(-5 * hour); gate.diagnosticFailures = {};
  await writeGateRecord(gateRecordPath(checkout), gate);

  const data = await apiOk(url, token, 'tests') as any;
  const opened: string[] = [];
  const render = (props: object = {}) => renderToStaticMarkup(createElement(TestsView, { data, error: '', loading: false, filter: 'all', setFilter: noop, retry: noop, api: async () => ({}), canEdit: false, openItem: (id: string) => opened.push(id), ...props }));
  const html = render();
  const row = (markup: string, id: string) => new RegExp(`<tr data-case="${id}">([\\s\\S]*?)</tr>`).exec(markup)?.[1] ?? assert.fail(`no row for ${id}`);
  const cell = (markup: string, id: string, column: string) => text(new RegExp(`<td data-column="${column}"[^>]*>([\\s\\S]*?)</td>`).exec(row(markup, id))?.[1] ?? assert.fail(`no ${column} cell for ${id}`));

  // The matrix is the default view, its columns in delivery order.
  assert.match(html, /aria-label="Where each case runs"/);
  assert.deepEqual([...html.matchAll(/<th scope="col" title="[^"]*">(\w+)<\/th>/g)].map(match => match[1]), ['Trial', 'Main', 'Served', 'Nightly']);
  const all: MatrixFilter = { failing: false, category: 'all', column: 'all', required: 'all' };
  const rows = (markup: string) => [...markup.matchAll(/<tr data-case="([^"]+)"/g)].map(match => match[1]);
  const group = (markup: string, category: string) => text(new RegExp(`<tbody data-category="${category}"><tr class="matrix-group">([\\s\\S]*?)</tr>`).exec(markup)![1]);
  const view = (props: object = {}) => renderToStaticMarkup(createElement(MatrixView, { cases: data.cases, filter: all, setFilter: noop, query: '', setQuery: noop, expanded: new Set<string>(), toggle: noop, openItem: noop, ...props }));
  // GY-4829: the failing case is listed first, above the groups, whatever is folded; the passing one waits behind its group's line,
  // and a group with nothing folded, like dashboard with its one failing case, has no line.
  assert.deepEqual(rows(/<tbody class="matrix-attention">([\s\S]*?)<\/tbody>/.exec(html)![1]), ['case-a']);
  assert.doesNotMatch(html, /data-case="case-b"/);
  assert.deepEqual([...html.matchAll(/<tbody data-category="([^"]+)">/g)].map(match => match[1]), ['review']);
  assert.equal(group(html, 'review'), '▸ review 1 passing · 0 failing');
  // The line unfolds the group under it on click.
  const toggled: string[] = [];
  const lines = expand(createElement(MatrixView, { cases: data.cases, filter: all, setFilter: noop, query: '', setQuery: noop, expanded: new Set<string>(), toggle: (name: string) => toggled.push(name), openItem: noop }));
  find(lines, props => props['aria-expanded'] === false).props.onClick();
  assert.deepEqual(toggled, ['review']);
  const open = view({ expanded: new Set(['review']) });
  assert.match(open, /aria-expanded="true">▾ review/);
  // Case A: passed in Trial and Main, failed Served, never ran Nightly.
  assert.match(cell(html, 'case-a', 'trial'), /^✓ passed 3 h ago$/);
  assert.match(cell(html, 'case-a', 'main'), /^✓ passed 2 h ago$/);
  assert.match(cell(html, 'case-a', 'served'), /^× failed 1 h ago$/);
  assert.equal(cell(html, 'case-a', 'nightly'), '—');
  // Case B ran only Nightly.
  for (const column of ['trial', 'main', 'served']) assert.equal(cell(open, 'case-b', column), '—');
  assert.match(cell(open, 'case-b', 'nightly'), /^✓ passed 5 h ago$/);
  // A place with no record is neutral; the trial cell links to the item whose trial ran it; the served failure names its step.
  assert.match(row(html, 'case-a'), /<td data-column="nightly" class="matrix-cell result-none" title="not run here">—</);
  assert.match(row(html, 'case-a'), new RegExp(`<a href="#${work.key}">✓ passed</a>`));
  assert.match(row(html, 'case-a'), /title="opens the dashboard: status 500"><a href="#case-case-a">× failed<\/a>/, 'the served failure opens the case\'s run history');
  // The header row totals each column.
  const totals = /<tr class="matrix-totals">([\s\S]*?)<\/tr>/.exec(html)![1];
  assert.deepEqual([...totals.matchAll(/<td data-column="(\w+)">([^<]*)<\/td>/g)].map(match => [match[1], match[2]]),
    [['trial', '1 passed · 0 failed'], ['main', '1 passed · 0 failed'], ['served', '0 passed · 1 failed'], ['nightly', '1 passed · 0 failed']]);

  // Only failing leaves case A; one category, or one column, narrows the matrix, and a category picked from the grid shows its cases open.
  assert.deepEqual(rows(render({ matrix: { failing: true, category: 'all', column: 'all' } })), ['case-a']);
  assert.deepEqual(rows(render({ matrix: { failing: false, category: 'review', column: 'all' } })), ['case-b']);
  const nightly = render({ matrix: { failing: false, category: 'all', column: 'nightly' } });
  assert.deepEqual([...nightly.matchAll(/<th scope="col" title="[^"]*">(\w+)<\/th>/g)].map(match => match[1]), ['Nightly']);
  assert.equal(cell(nightly, 'case-a', 'nightly'), '—');
  // AC-4: the summary strip counts the cases per the selected place.
  const summary = (markup: string) => text(/<p class="matrix-summary"[^>]*>([\s\S]*?)<\/p>/.exec(markup)![1]);
  assert.equal(summary(html), '2 cases · 1 required · 1 passing · 1 failing · 0 not run');
  assert.equal(summary(render({ matrix: { failing: false, category: 'all', column: 'served' } })), '2 cases · 1 required · 0 passing · 1 failing · 1 not run in Served');
  // The coverage grid: each category by place, coloured by its worst case, a dot where none of the category runs.
  const grid = (category: string, column: string) => new RegExp(`<td data-grid="${category}:${column}" class="([^"]+)">([\\s\\S]*?)</td>`).exec(html) ?? assert.fail(`no grid cell ${category}:${column}`);
  assert.deepEqual([grid('dashboard', 'served')[1], text(grid('dashboard', 'served')[2])], ['result-fail', '0 ✓ 1 ×']);
  assert.deepEqual([grid('dashboard', 'trial')[1], text(grid('dashboard', 'trial')[2])], ['result-pass', '1 ✓ 0 ×']);
  assert.deepEqual([grid('review', 'served')[1], text(grid('review', 'served')[2])], ['result-none', '·'], 'a dot: no review case runs on the served release');
  // A grid cell is a link that filters the matrix to its category and place.
  let chosen: MatrixFilter | null = null;
  const tree = expand(createElement(MatrixView, { cases: data.cases, filter: all, setFilter: (next: MatrixFilter) => { chosen = next; }, query: '', setQuery: noop, expanded: new Set<string>(), toggle: noop, openItem: noop }));
  find(tree, props => props['data-grid'] === 'dashboard:served').props.children.props.onClick();
  assert.deepEqual(chosen, { ...all, category: 'dashboard', column: 'served' });
  const filtered = render({ matrix: chosen });
  assert.deepEqual(rows(filtered), ['case-a']);
  assert.deepEqual([...filtered.matchAll(/<th scope="col" title="[^"]*">(\w+)<\/th>/g)].map(match => match[1]), ['Served']);
  // GY-3559: one row of chips — the view, only failing, required or optional; the coverage grid picks category and place, and its pick shows as one chip that clears it.
  // GY-4829: the search box sits at the end of that row.
  assert.equal([...html.matchAll(/class="case-filters"/g)].length, 1);
  assert.match(html, /<div class="case-filters" role="group" aria-label="Filter the matrix">[\s\S]*<input type="search" aria-label="Search cases" placeholder="Search cases"(?: value="")?\/><\/div>/);
  assert.match(filtered, /aria-pressed="true">dashboard in Served ×</);
  // Required or optional narrows what the lines count; the cases themselves stay behind their line until it is clicked.
  const optional = render({ matrix: { ...all, required: 'optional' } });
  assert.deepEqual(rows(optional), []);
  assert.equal(group(optional, 'review'), '▸ review 1 passing · 0 failing');
  assert.deepEqual(rows(view({ filter: { ...all, required: 'optional' }, expanded: new Set(['review']) })), ['case-b'], 'the line holds exactly the optional case');
  // GY-4829: the search box filters by name, id or title, across groups folded or not: a match shows open in its group, and a failing match stays on top.
  const searched = view({ query: ' case-b ' });
  assert.deepEqual(rows(searched), ['case-b']);
  assert.match(searched, /aria-expanded="true">▾ review/);
  assert.match(group(searched, 'review'), /^▾ review 1 passing · 0 failing$/);
  assert.doesNotMatch(searched, /matrix-attention/);
  assert.deepEqual(rows(view({ query: 'CASE B' })), ['case-b']);
  assert.deepEqual(rows(view({ query: 'case-' })), ['case-a', 'case-b'], 'failing first');
  assert.match(view({ query: 'no case is called this' }), /No test case matches this search\./);
  assert.equal(summary(view({ query: 'case-b' })), '2 cases · 1 required · 1 passing · 1 failing · 0 not run', 'a search narrows the list, not the headline');
  // GY-4829: with many cases never run, the first ten are listed and the rest wait behind one line that unfolds them.
  const never = Array.from({ length: 12 }, (_, n) => ({ ...data.cases.find((entry: any) => entry.id === 'case-a'), id: `never-${n}`, title: null, matrix: {} }));
  assert.deepEqual(rows(view({ cases: never })), never.map(entry => entry.id).slice(0, 10));
  assert.match(view({ cases: never }), /aria-expanded="false">▸ 2 more not run yet</);
  assert.deepEqual(rows(view({ cases: never, expanded: new Set(['more not run yet']) })), never.map(entry => entry.id));
  // GY-4829: one category is one line with its counts too; its passing cases are behind it.
  const pair = [data.cases.find((entry: any) => entry.id === 'case-b'), { ...data.cases.find((entry: any) => entry.id === 'case-b'), id: 'case-c', title: 'C' }];
  assert.deepEqual(rows(view({ cases: pair })), []);
  assert.equal(group(view({ cases: pair }), 'review'), '▸ review 2 passing · 0 failing');
  assert.doesNotMatch(view({ cases: pair }), /Coverage by category/, 'GY-3485: no grid for one category');
  assert.match(html, /<details class="matrix-help"><summary>How this works<\/summary>/);
  // The by-item view is one click away.
  assert.match(html, /aria-pressed="false">By item and criterion</);
});
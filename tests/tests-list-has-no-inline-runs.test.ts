import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { withDatabase } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { api } from './helpers/api.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { defineScenario, recordCaseRun, type CaseRun } from '../src/scenarios.js';
import { defaultRepositoryPolicy } from '../src/model/repository-policy.js';
import { setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import type { Principal } from '../src/model.js';
import { TestsView } from '../web/pages/tests.js';
import { listItem, listItems, manualProofs } from './helpers/tests-list-items.js';

// GY-5617: GET /api/tests carried every case's window of runs, so a live-sized ledger (669 cases, 20 runs each)
// answered more than 10 MB before the Tests page could show a row. The list carries no run now: it stays under 1 MB
// at that size, the page lists 50 cases with the failing and flaky ones first behind a Show more button, and a
// case's runs are read from tests/ID/runs when the case is opened. The ledger is written through the calls the run
// routes make, as a batch gate records a run. The review then measured the install's own list at 2.28 MB: each case
// carried its items' titles and criteria's words (1.16 MB) and the manual proofs theirs (595 KB). So the ledger also
// holds the items a live one names (tests/helpers/tests-list-items.ts), filed through the create command: the list names
// each item by key, and an opened case reads the items that need it in their own words.

const owner: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' }, token = `owner-${'t'.repeat(32)}`;
const gate: Principal = { id: 'mainworks-merge-writer', role: 'coordinator' };
const repository = 'shopfloor/storefront-platform';
const cases = 669, runsPerCase = 20;
const ids = Array.from({ length: cases }, (_, index) => `ledger-case-${String(index).padStart(3, '0')}`);
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const line = (id: string, n: number) => `  ✓  ${n} [chromium] › browser-tests/${id}.spec.ts:${40 + n}:3 › e2e:${id} — the page reads its seeded items and fits at 390 px (${(n % 9) + 1}.${n % 10}s)`;
/** A case as `mainworks e2e sync` registers it from its file, with the length of a repository case's title and description. */
const caseInput = (id: string) => ({ id, title: `Ledger case ${id.slice(-3)} reads its page, fits a phone and a desktop and leaves no loading line`, purpose: 'A real browser opens the owner\'s page over the seed fixture and runs every spec file under browser-tests/seeded/, one file for each item that extended this guard. Across those files the page shows its seeded items rather than an empty state, fits a phone and a desktop without scrolling sideways, names no internal word outside a closed Details fold, and is never left on a loading line.',
  setup: [], steps: ['open the page'], expected: ['the page reads'], environment: 'any', runner: 'mainworks-e2e', testPath: `e2e/cases/${id}.json`, tags: ['dashboard'], required: false, expectedRevision: 0 });
/** Every 23rd case failed its last three runs; the case after each of them alternates, so it is flaky while its latest run passed; the rest pass. Every fifth run is a served release's, the rest the batch gate's. */
const failed = (index: number, run: number) => index % 23 === 0 ? run >= runsPerCase - 3 : index % 23 === 1 ? run % 2 === 0 : false;
const failing = ids.filter((_, index) => index % 23 === 0), flaky = ids.filter((_, index) => index % 23 === 1);
const expectedOrder = [...failing, ...flaky, ...ids.filter(id => !failing.includes(id) && !flaky.includes(id))];
const failuresOf = (index: number) => Array.from({ length: runsPerCase }, (_, run) => run).filter(run => failed(index, run)).length;
/** The newest run of `index` that failed, or null when none did. */
const lastFailed = (index: number) => failuresOf(index) ? Array.from({ length: runsPerCase }, (_, run) => run).findLast(run => failed(index, run)) ?? null : null;
const noop = () => {};
const itemInput = (n: number) => listItem(ids, n), items = listItems;
const page = (data: unknown, filter: Parameters<typeof TestsView>[0]['filter'] = 'all') => renderToStaticMarkup(createElement(TestsView, { data: data as any, view: 'cases', error: '', loading: false, filter, setFilter: noop, retry: noop, api: async () => ({}), canEdit: false }));

/** Every array under `value` that holds runs: a per-case runs array in the list. */
function runArrays(value: unknown, path = '$'): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.some(run => run && typeof run === 'object' && 'scenarioId' in run && 'seq' in run)
    ? [path] : value.flatMap((entry, at) => runArrays(entry, `${path}[${at}]`));
  return Object.entries(value).flatMap(([key, entry]) => runArrays(entry, `${path}.${key}`));
}

/** Every expected link matched by its actual key, title and AC-1 text exactly once: a missing, duplicate, extra or mismatched one is refused, whatever order the items were created in. */
function assertLinksByIdentity(actual: { key: string; title: string; criteria: { id: string; text: string }[] }[], expected: Map<string, { title: string; text: string }>, what: string) {
  const seen = new Set<string>();
  for (const link of actual) {
    const want = expected.get(link.key);
    assert.ok(want, `${what}: ${link.key} is linked but no item created it (an extra link)`);
    assert.ok(!seen.has(link.key), `${what}: ${link.key} is linked more than once (a duplicate link)`);
    seen.add(link.key);
    assert.deepEqual([link.title, link.criteria], [want.title, [{ id: 'AC-1', text: want.text }]], `${what}: ${link.key}'s title and AC-1 text as the item took them (a mismatched link)`);
  }
  const missing = [...expected.keys()].filter(key => !seen.has(key));
  assert.deepEqual(missing, [], `${what}: every linked item is present (${missing.length} missing, first ${missing[0] ?? 'none'})`);
  assert.equal(actual.length, expected.size, `${what}: no link beyond the items, and none twice`);
}

test('unit:tests-list-has-no-inline-runs — with 669 cases of 20 runs each GET /api/tests is under 1 MB and carries no per-case runs array, the page lists 50 cases failing and flaky first behind Show more, and a case\'s runs page from tests/ID/runs', { timeout: 300_000 }, async () => {
  const store = await withDatabase('tests_list_has_no_inline_runs');
  let close: (() => Promise<void>) | undefined;
  try {
    await store.init();
    const engine = new Engine(store, 120, repository);
    engine.gitRunner = null;
    for (const [index, id] of ids.entries()) await defineScenario(store, owner, caseInput(id), `gy-5617-define-${index}`);
    for (let run = 0; run < runsPerCase; run++) await Promise.all(ids.map(async (id, index) => {
      const steps = Array.from({ length: 1 + index % 3 }, (_, step) => ({ index: step, name: `run browser-tests/${id}.spec.ts part ${step + 1}`, kind: 'command' as const,
        outcome: failed(index, run) && step === 0 ? 'fail' as const : 'pass' as const, output: Array.from({ length: 20 }, (_, n) => line(id, n + step * 20)) }));
      await recordCaseRun(store, gate, id, { revision: 1, runId: `gate-${run}-${id}`, baseUrl: 'http://127.0.0.1:4400', sha: sha(String(run)), environment: run % 5 === 0 ? 'production' : 'batch-gate', durationMs: 42_000,
        outcome: failed(index, run) ? 'fail' : 'pass', executed: steps.length, failingStep: failed(index, run) ? { index: 0, name: steps[0]!.name, reason: 'expected the page to read its items' } : null, steps }, undefined, repository);
    }));
    assert.equal(Number((await store.pool.query('SELECT count(*) AS n FROM scenario_runs')).rows[0].n), cases * runsPerCase, 'the ledger holds every run');
    setRepositoryPolicy({ ...defaultRepositoryPolicy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
    // The items are created in the same concurrent groups of 50, but in a permuted order (a stride over the item
    // numbers, 13 coprime with 1400), so no assertion may read an item's place from the order it was created in.
    const order = Array.from({ length: items }, (_, at) => (at * 13 + 5) % items);
    const workOf = new Map<number, { key: string; title: string }>();
    for (let at = 0; at < items; at += 50) await Promise.all(order.slice(at, at + 50).map(async n => {
      const work = await engine.execute(owner, 'create', null, itemInput(n), `gy-5617-item-${n}`) as { key: string; title: string };
      workOf.set(n, { key: work.key, title: work.title });
    }));
    const served = await listen(server(engine, [{ ...owner, token }]));
    close = served.close;

    // ── The list: under 1 MB, and no case carries its runs. ──
    const response = await fetch(`${served.url}/api/tests`, { headers: { Authorization: `Bearer ${token}` } });
    const text = await response.text();
    assert.equal(response.status, 200);
    const list = JSON.parse(text);
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value ?? null));
    console.log(`GET /api/tests: ${Buffer.byteLength(text)} bytes: ${Object.keys(list).map(key => `${key} ${bytes(list[key])}`).join(", ")}; links ${bytes(list.cases.map((entry: any) => entry.links))}`);
    assert.ok(Buffer.byteLength(text) < 1_000_000, `GET /api/tests is ${Buffer.byteLength(text)} bytes for ${cases} cases: ${Object.keys(list).map(key => `${key} ${bytes(list[key])}`).join(', ')}; links ${bytes(list.cases.map((entry: any) => entry.links))}`);
    const listed = list.cases as Record<string, any>[];
    assert.deepEqual(listed.map(entry => entry.id), ids, 'every case is listed once, in id order');
    assert.deepEqual(listed.flatMap(entry => runArrays(entry, entry.id)), [], 'no case carries a runs array');
    assert.ok(listed.every(entry => !('history' in entry)), 'no case carries its history window');
    // The items that name the cases: each case names them by key and criterion; their titles and criteria's words wait for the case to open.
    assert.deepEqual([listed[0]!.links.length, listed[1]!.links.length], [580, 753], 'the smoke-like and create-work-item-like cases name every item that needs them');
    assert.equal(listed.reduce((sum, entry) => sum + entry.links.length, 0), items + 1333, 'every link once');
    assert.ok(listed.every(entry => entry.links.every((key: unknown) => typeof key === 'string' && key in list.items)), 'each case names its items by key, each in the list\'s items');
    assert.equal(Object.keys(list.items).length, items, 'one entry for each item that names a case or a manual proof');
    assert.equal(list.manual.length, manualProofs, 'every manual proof is listed');
    assert.deepEqual(Object.keys(list.manual[0]).sort(), ['criteria', 'key', 'proof', 'record']);
    assert.ok(!text.includes('seeded items') && !text.includes('The owner walks item') && !text.includes('Item 0:'), 'no criterion text or item title is in the list');
    for (const [index, entry] of listed.entries()) {
      assert.deepEqual([entry.runs, entry.failures, entry.judged], [runsPerCase, failuresOf(index), runsPerCase], `${entry.id}: its counts as the ledger holds them`);
      assert.deepEqual([entry.latest.result, entry.latest.sha, entry.latest.environment], [failed(index, runsPerCase - 1) ? 'fail' : 'pass', sha(String(runsPerCase - 1)), 'batch-gate'], `${entry.id}: its latest result`);
      assert.equal(entry.lastFailure?.sha ?? null, lastFailed(index) === null ? null : sha(String(lastFailed(index))), `${entry.id}: the last failure as the ledger holds it`);
      assert.equal(entry.flaky, index % 23 === 1, `${entry.id}: flaky exactly for the alternating case`);
      assert.ok(entry.matrix.served && entry.matrix.served.at, `${entry.id}: its matrix cells stay in the list`);
    }

    // ── The page: 50 rows, the failing cases first, then the flaky ones, and a Show more button under them; no run in the markup. ──
    const html = page(list);
    const rows = [...html.matchAll(/<tr data-case="([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(rows, expectedOrder.slice(0, 50), 'the first 50 cases, failing first, then flaky');
    assert.match(html, /<button type="button" class="show-more">Show 50 more<\/button>/);
    assert.ok(!html.includes('gate-') && !html.includes('run-history') && !html.includes('expected the page to read its items'), 'no run is in the page until a case is opened');

    // ── A case opened: its runs from tests/ID/runs, newest first, a failure with its failing step and output. ──
    const opened = await api(served.url, token, `tests/${failing[1]}/runs`);
    assert.equal(opened.status, 200, JSON.stringify(opened.body).slice(0, 300));
    assert.equal(opened.body.purpose, caseInput(failing[1]!).purpose, 'what the case checks is read with its runs');
    const smoke = (await api(served.url, token, `tests/${ids[0]}/runs`)).body.links as { key: string; title: string; criteria: { id: string; text: string }[] }[];
    assert.equal(smoke.length, 580, 'an opened case names every item that needs it');
    // Every one of the 580 links checked against the item that created it, by its actual key, title and AC-1 text,
    // exactly once — whatever order the concurrent creation gave the items their numbers in.
    assertLinksByIdentity(smoke, new Map(Array.from({ length: 580 }, (_, n) => [workOf.get(n)!.key, { title: workOf.get(n)!.title, text: itemInput(n).criteria[0]!.text }])), `${ids[0]}`);
    assert.deepEqual(new Set(smoke.map(link => link.key)), new Set(listed.find(entry => entry.id === ids[0])!.links), 'the case the list names is the case that opened, key for key');
    assert.equal(opened.body.next, null);
    const runs = opened.body.runs as CaseRun[];
    assert.deepEqual(runs.map(run => [run.scenarioId, run.result]), Array.from({ length: runsPerCase }, (_, n) => [failing[1], n < 3 ? 'fail' : 'pass']), 'the newest run first');
    assert.ok(runs.every((run, at) => at === 0 || run.seq < runs[at - 1]!.seq), 'newest first by ledger sequence');
    assert.deepEqual([runs[0]!.e2e!.failingStep, runs[0]!.steps!.length, runs[0]!.steps![0]!.output!.length], [{ index: 0, name: 'run browser-tests/ledger-case-023.spec.ts part 1', reason: 'expected the page to read its items' }, 3, 20], 'a failed run names its failing step and carries its output');
    const passing = (await api(served.url, token, `tests/${ids[2]}/runs`)).body as { runs: CaseRun[]; next: number | null };
    assert.deepEqual([passing.runs.length, passing.next, passing.runs[0]!.result], [runsPerCase, null, 'pass']);

    // ── A case with no run opens on none, and an unknown case on none either; the page still opens a case with no run. ──
    await defineScenario(store, owner, { ...caseInput('never-run'), title: 'A case that never ran', purpose: 'It has not run yet.' }, 'gy-5617-define-never-run');
    assert.deepEqual([(await api(served.url, token, 'tests/never-run/runs')).body, (await api(served.url, token, 'tests/no-such-case/runs')).body],
      [{ purpose: 'It has not run yet.', links: [], runs: [], next: null }, { purpose: null, links: [], runs: [], next: null }], 'no runs, no item, and what the case checks only when it exists');
    const neverRow = /<tr data-case="never-run">([\s\S]*?)<\/tr>/.exec(page((await api(served.url, token, 'tests')).body, 'never'))?.[1] ?? assert.fail('the never-run case is listed under Never run');
    assert.match(neverRow, /○ never run/);
    assert.match(neverRow, /History<\/a> · 0 runs/, 'a case with no run still opens, on what it checks and the items that need it');

    // ── A case with more runs than one page: the first 50, then the rest by `next`. ──
    for (let run = runsPerCase; run < runsPerCase + 40; run++) await recordCaseRun(store, gate, ids[0]!, { revision: 1, runId: `gate-${run}-${ids[0]}`, baseUrl: 'http://127.0.0.1:4400', sha: sha(String(run)), environment: 'batch-gate', durationMs: 42_000,
      outcome: 'fail', executed: 1, failingStep: { index: 0, name: 'run browser-tests/ledger-case-000.spec.ts part 1', reason: 'expected the page to read its items' } }, undefined, repository);
    const first = (await api(served.url, token, `tests/${ids[0]}/runs`)).body as { runs: CaseRun[]; next: number | null };
    const older = (await api(served.url, token, `tests/${ids[0]}/runs?before=${first.next}`)).body as { runs: CaseRun[]; next: number | null };
    assert.deepEqual([first.runs.length, first.next !== null, older.runs.length, older.next], [50, true, 10, null], 'a page of 50, then the 10 older ones');
    assert.deepEqual([...first.runs, ...older.runs].map(run => run.run.id), Array.from({ length: runsPerCase + 40 }, (_, run) => `gate-${run}-${ids[0]}`).reverse(), 'every run once, newest first');
    assert.equal(((await api(served.url, token, 'tests')).body.cases as Record<string, any>[])[0]!.runs, runsPerCase + 40, 'the list counts the runs it leaves to the case');
  } finally { await close?.(); await store.close(); }
});

test('unit:tests-list-links-by-identity — a missing, duplicate, extra or mismatched link is refused', () => {
  const expected = new Map([['GY-1', { title: 'Item 0: first', text: 'With 0 seeded items the page reads' }], ['GY-2', { title: 'Item 1: second', text: 'With 1 seeded item the page reads' }]]);
  const link = (key: string, title?: string, text?: string) => ({ key, title: title ?? expected.get(key)!.title, criteria: [{ id: 'AC-1', text: text ?? expected.get(key)?.text ?? 'unused' }] });
  assert.doesNotThrow(() => assertLinksByIdentity([link('GY-2'), link('GY-1')], expected, 'case'), 'the same links in a changed order pass');
  assert.throws(() => assertLinksByIdentity([link('GY-1')], expected, 'case'), /missing/, 'a missing link is refused');
  assert.throws(() => assertLinksByIdentity([link('GY-1'), link('GY-1'), link('GY-2')], expected, 'case'), /more than once/, 'a duplicate link is refused');
  assert.throws(() => assertLinksByIdentity([link('GY-1'), link('GY-2'), link('GY-3', 'Item 2: third')], expected, 'case'), /no item created it/, 'an extra link is refused');
  assert.throws(() => assertLinksByIdentity([link('GY-1'), link('GY-2', 'Item 1: renamed')], expected, 'case'), /mismatched/, 'a mismatched title is refused');
  assert.throws(() => assertLinksByIdentity([link('GY-1'), link('GY-2', expected.get('GY-2')!.title, 'another criterion text')], expected, 'case'), /mismatched/, 'a mismatched criterion text is refused');
});

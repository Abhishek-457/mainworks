import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { startSeededPostgres } from '../src/e2e/realistic-seed.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { advisoryLocks } from '../src/store/locks.js';
import { defineScenario, recordCaseRun } from '../src/scenarios.js';
import type { Observation, Principal, Work } from '../src/model.js';
import { defaultRepositoryPolicy } from '../src/model/repository-policy.js';
import { setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { api } from './helpers/api.js';
import { planAsRows } from './helpers/postgres.js';
import { explainAnalyzeBuffers } from './helpers/query-plan.js';
import { listen } from './helpers/http-server.js';
import { lifecycle } from './helpers/work-lifecycle.js';

// The fixture items carry e2e: proofs, so this process declares the serve a head would use.
setRepositoryPolicy({ ...defaultRepositoryPolicy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-5439: the reads behind "Loading tests…" and "Loading test cases…" — GET /api/tests and GET /api/scenarios/library —
// stayed on a loading line for the QA walk's 15 s on the live install. Each read opened every work document four times
// (the criteria naming a proof, the judged manual proofs, the withdrawn evidence, twice) and every run document four
// times, and the library read waited for the coordination lock. Over the realistic seed (5,000 items) and a live-sized
// run ledger (600 cases, 20 runs each), neither read opens a work document or scans the run ledger, both answer what the
// ledger holds, and both answer while the coordination lock is held by another writer.

const day = 86_400_000, hour = 3_600_000;
const owner: Principal = { id: 'seed-owner', role: 'admin', sessionKind: 'human' }, ownerToken = `owner-${'o'.repeat(32)}`;
const loop: Principal = { id: 'seed-loop', role: 'coordinator' };
const producer: Principal = { id: 'seed-producer', role: 'producer', proofs: ['e2e:*', 'manual:*'] };
const builder: Principal = { id: 'seed-builder', role: 'worker' };
const tokens: Record<string, string> = { [owner.id]: ownerToken };
const repository = 'shopfloor/storefront-platform';
const cases = 600, runsPerCase = 20;
const ids = Array.from({ length: cases }, (_, index) => `ledger-case-${String(index).padStart(3, '0')}`);
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const line = (id: string, n: number) => `  ✓  ${n} [chromium] › browser-tests/${id}.spec.ts:${40 + n}:3 › e2e:${id} — the page reads its seeded items and fits at 390 px (${(n % 9) + 1}.${n % 10}s)`;
const stepsOf = (id: string, index: number, failed: boolean) => Array.from({ length: 1 + index % 3 }, (_, step) => ({ index: step, name: `run browser-tests/${id}.spec.ts part ${step + 1}`, kind: 'command' as const,
  outcome: failed && step === 0 ? 'fail' as const : 'pass' as const, output: Array.from({ length: 20 }, (_, n) => line(id, n + step * 20)) }));
const failingStep = (id: string) => ({ index: 0, name: `run browser-tests/${id}.spec.ts part 1`, reason: 'expected the page to read its items' });
/** A case as `mainworks e2e sync` registers it from its file. */
const caseInput = (id: string, title = `Ledger case ${id.slice(-3)} reads its page`) => ({ id, title, purpose: 'A seeded repository case.', setup: [], steps: ['open the page'], expected: ['the page reads'],
  environment: 'any', runner: 'mainworks-e2e', testPath: `e2e/cases/${id}.json`, tags: ['dashboard'], required: false, expectedRevision: 0 });
/** Where each run of the ledger ran: every fifth a served run of a release, every seventh a merge trial's, the rest the batch gate on main. */
const placeOf = (run: number) => run % 5 === 0 ? 'served' : run % 7 === 0 ? 'trial' : null;
const failedAt = (index: number, run: number) => (index + run) % 17 === 0;

/** The run ledger a live install builds: 600 cases with 20 runs each. The first run of the first three cases is recorded through the route's own function, as `mainworks e2e run` records one; the rest are written in bulk, since the index the read depends on is kept by the ledger's own trigger at every insert. */
async function seedRuns(store: Store) {
  for (const id of ids.slice(0, 3)) await defineScenario(store, owner, caseInput(id), `tests-read-${id}`);
  await store.pool.query(`INSERT INTO scenarios(id,revision,document) SELECT d->>'id', 1, d || jsonb_build_object('revision', 1, 'hash', md5(d->>'id'), 'createdAt', $2::text, 'createdBy', $3::text) FROM jsonb_array_elements($1::jsonb) d`, [JSON.stringify(ids.slice(3).map(id => caseInput(id))), new Date(Date.now() - day).toISOString(), owner.id]);
  const bulk: unknown[] = [];
  for (let run = 0; run < runsPerCase; run++) for (const [index, id] of ids.entries()) {
    const failed = failedAt(index, run), place = placeOf(run), steps = stepsOf(id, index, failed), at = new Date(Date.now() - (runsPerCase - run) * hour).toISOString();
    if (run === 0 && index < 3) {
      await recordCaseRun(store, loop, id, { revision: 1, runId: `served-${run}-${id}`, baseUrl: 'http://127.0.0.1:4400', sha: sha(`${run}`), environment: 'production', durationMs: 42_000, outcome: failed ? 'fail' : 'pass', executed: steps.length, failingStep: failed ? failingStep(id) : null, steps }, undefined, repository);
      continue;
    }
    const common = { scenarioId: id, proof: `e2e:${id}`, result: failed ? 'fail' : 'pass', scenarioRevision: 1, executed: steps.length, skipped: 0, sha: sha(`${run}`), baseSha: '', policyRevision: 0, producer: loop.id, at, steps,
      e2e: { baseUrl: 'http://127.0.0.1:4400', durationMs: 42_000, failingStep: failed ? failingStep(id) : null } };
    bulk.push(place === 'trial'
      ? { ...common, environment: null, workId: randomUUID(), workKey: `GY-${900_000 + index}`, pr: 7, evidenceId: `evidence-${run}-${id}`, run: { kind: 'producer', id: `trial-${run}-${id}`, attempt: null, url: null } }
      : { ...common, workId: '', workKey: '', pr: null, evidenceId: '', run: { kind: 'e2e', id: `${place}-${run}-${id}`, attempt: null, url: null }, environment: place === 'served' ? 'production' : 'batch-gate' });
  }
  for (let at = 0; at < bulk.length; at += 5000) await store.pool.query(`INSERT INTO scenario_runs(scenario,run_key,document) SELECT d->>'scenarioId', d->>'scenarioId' || '-' || (d->'run'->>'id'), d FROM jsonb_array_elements($1::jsonb) d`, [JSON.stringify(bulk.slice(at, at + 5000))]);
  await store.pool.query('ANALYZE scenario_runs');
}

test('integration:tests-read-indexed — over the realistic seed and a live-sized run ledger, GET /api/tests and GET /api/scenarios/library open no work document and scan no run ledger, answer what the ledger holds, and answer while the coordination lock is held', { timeout: 900_000 }, async () => {
  const postgres = await startSeededPostgres();
  let store: Store | undefined, close: (() => Promise<void>) | undefined;
  try {
    const url = await postgres.restore('tests_read_indexed');
    store = new Store(url); await store.init();
    const engine = new Engine(store, 365 * day / 1000, repository);
    engine.gitRunner = null;
    await seedRuns(store);

    // Real writes beside the seed: an item whose e2e evidence was revoked after its runs were recorded, so both runs
    // stay in history marked withdrawn and decide nothing; and one whose manual proof is judged on record.
    const revokedCase = 'revoked-evidence', head = sha('head'), base = sha('base');
    await defineScenario(store, owner, caseInput(revokedCase, 'A case whose evidence was revoked'), 'tests-read-revoked');
    let revoked = await lifecycle(engine, owner, { title: 'Ship the revoked run', criteria: [{ id: 'AC-1', text: 'The page reads', proofs: [`e2e:${revokedCase}`] }] }, { claim: builder, submit: { pr: 990_001 } });
    /** The control plane's observation of a submitted pull request: checks passing, no review yet. */
    const observed = (pr: number, work: Work): Observation => ({ clockOffset: { min: 0, max: 0 }, candidate: { sha: head, baseSha: base, pr, branch: work.workspaces.at(-1)!.branch, author: builder.id },
      checks: [], reviews: [], protected: true, mergeable: true, merged: false, mergeSha: null, files: ['src/app.ts'], scopeFiles: [], at: new Date().toISOString() } as Observation);
    revoked = await engine.observe(revoked.id, revoked.revision, observed(990_001, revoked));
    const runBody = (result: 'pass' | 'fail') => ({ proof: `e2e:${revokedCase}`, sha: head, baseSha: base, policyRevision: revoked.policyRevision, result, executed: 4, skipped: 0, scenarioRevision: revoked.scenarioRequirements[0].revision, environment: revoked.scenarioRequirements[0].environment, exercise: { behaviour: 'the page reading its items', result: 'fail', executed: 4 } });
    revoked = await engine.execute(producer, 'evidence', revoked.id, runBody('pass'), randomUUID());
    revoked = await engine.execute(producer, 'evidence', revoked.id, runBody('fail'), randomUUID());
    revoked = await engine.execute(producer, 'revoke', revoked.id, { proof: `e2e:${revokedCase}`, sha: head, baseSha: base, policyRevision: revoked.policyRevision, reason: 'The staging target was misconfigured' }, randomUUID());
    assert.equal(revoked.evidence.length, 2); assert.ok(revoked.evidence.every(entry => entry.revocation), 'both runs are withdrawn');
    const manualProof = 'manual:post-deploy/live-pages-leave-loading';
    let manual = await lifecycle(engine, owner, { title: 'Ship the judged page', criteria: [{ id: 'AC-1', text: 'The page reads', proofs: ['e2e:ledger-case-000'] }, { id: 'AC-2', text: 'The live page leaves its loading line', proofs: [manualProof] }] }, { claim: builder, submit: { pr: 990_002 } });
    manual = await engine.observe(manual.id, manual.revision, observed(990_002, manual));
    manual = await engine.execute(producer, 'evidence', manual.id, { proof: manualProof, sha: head, baseSha: base, policyRevision: manual.policyRevision, result: 'pass', executed: 3, skipped: 0, reason: 'The walk found no loading line', exercise: { criterion: 'AC-2', behaviour: 'the read that no longer scans the ledger', result: 'fail', executed: 3 } }, randomUUID());
    assert.equal(manual.evidence.at(-1)!.trusted, true, 'the manual proof is judged on record');

    // The planner judges the run ledger at its live size, as tests prove their plans on 50,000 (GY-3763).
    await planAsRows(store.pool, 'scenario_runs', 1_000_000);
    const served = await listen(server(engine, [owner, loop, producer, builder].map(principal => ({ ...principal, token: tokens[principal.id] ?? (tokens[principal.id] = `${principal.id}-${randomUUID()}`) }))));
    close = served.close;
    // The item is then closed as obsolete: a closed item links no case, but its revoked records still withdraw their runs.
    const closed = await api(served.url, ownerToken, `work/${revoked.id}/close`, { body: { kind: 'obsolete', reason: 'The judged page ships the change instead' } });
    assert.equal(closed.status, 200, JSON.stringify(closed.body).slice(0, 300));

    // Every statement the read runs, as the route ran it, is explained afterwards.
    const recorded: { text: string; values: unknown[] }[] = [], wrapped = new WeakSet<pg.PoolClient>();
    let recording = false;
    const record = (client: pg.PoolClient) => {
      if (wrapped.has(client)) return; wrapped.add(client);
      const query = client.query.bind(client) as (...args: any[]) => any;
      (client as unknown as { query: (...args: any[]) => any }).query = (...args: any[]) => {
        const config = args[0], text = typeof config === 'string' ? config : config?.text;
        if (recording && typeof text === 'string') recorded.push({ text, values: (Array.isArray(args[1]) ? args[1] : config?.values) ?? [] });
        return query(...args);
      };
    };
    store.pool.on('connect', record); store.pool.on('acquire', record);

    // ── GET /api/tests: what it answers is what the ledger holds. ──
    recording = true;
    const tests = await api(served.url, ownerToken, 'tests');
    recording = false;
    store.pool.off('connect', record); store.pool.off('acquire', record);
    assert.equal(tests.status, 200, JSON.stringify(tests.body).slice(0, 300));
    const withdrawn = revoked.evidence.map(entry => entry.id);
    // The ledger's own answers, as the read computed them before it had projections: every count, failure and newest run per case from scenario_runs itself.
    const ledgerTotals = new Map<string, { runs: number; failures: number }>((await store.pool.query(`SELECT scenario, count(*) AS runs, count(*) FILTER (WHERE document->>'result' = 'fail' AND NOT (document->>'evidenceId' = ANY($1::text[]))) AS failures FROM scenario_runs GROUP BY scenario`, [withdrawn])).rows.map((row: any) => [row.scenario, { runs: Number(row.runs), failures: Number(row.failures) }]));
    const ledgerLastFailure = new Map<string, string>((await store.pool.query(`SELECT DISTINCT ON (scenario) scenario, document->>'at' AS at FROM scenario_runs WHERE document->>'result' = 'fail' AND NOT (document->>'evidenceId' = ANY($1::text[])) ORDER BY scenario, seq DESC`, [withdrawn])).rows.map((row: any) => [row.scenario, row.at]));
    const ledgerPlaced = new Map<string, string>((await store.pool.query(`SELECT DISTINCT ON (scenario, place) scenario, place, document->>'at' AS at FROM (
        SELECT seq, scenario, document, CASE WHEN document->'run'->>'kind' <> 'e2e' THEN 'trial' WHEN document->>'environment' NOT IN ('uat', 'batch-gate') THEN 'served' END AS place
        FROM scenario_runs WHERE NOT (COALESCE(document->>'evidenceId', '') = ANY($1::text[]))) runs
      WHERE place IS NOT NULL ORDER BY scenario, place, seq DESC`, [withdrawn])).rows.map((row: any) => [`${row.scenario}:${row.place}`, row.at]));
    const ledgerWindow = new Map<string, string[]>();
    for (const row of (await store.pool.query(`SELECT scenario, document->>'at' AS at FROM (SELECT seq, scenario, document, row_number() OVER (PARTITION BY scenario ORDER BY seq DESC) AS n FROM scenario_runs) ranked WHERE n <= $1 ORDER BY scenario, seq DESC`, [runsPerCase])).rows) ledgerWindow.set(row.scenario, [...(ledgerWindow.get(row.scenario) ?? []), row.at]);
    const criterionRows = `FROM work_items, jsonb_array_elements(document->'criteria') c, jsonb_array_elements_text(c->'proofs') p
      WHERE COALESCE(document->'closure', 'null'::jsonb) = 'null'::jsonb AND (`;
    const ledgerLinks = new Map<string, { id: string; key: string; title: string; stage: string; criterion: string; text: string }[]>();
    for (const row of (await store.pool.query(`SELECT p AS proof, document->>'id' AS id, document->>'key' AS key, document->>'title' AS title, document->>'stage' AS stage, c->>'id' AS criterion, c->>'text' AS text ${criterionRows}p = ANY($1::text[])) ORDER BY number`, [ids.concat(revokedCase, 'realistic-seed').map(id => `e2e:${id}`)])).rows) ledgerLinks.set(row.proof.slice(4), [...(ledgerLinks.get(row.proof.slice(4)) ?? []), row]);
    const judgedRows = (await store.pool.query(`SELECT p AS proof, document->>'id' AS id, document->>'key' AS key, document->>'title' AS title, document->>'stage' AS stage, c->>'id' AS criterion, c->>'text' AS text, document->'evidence' AS evidence ${criterionRows}p LIKE 'manual:%' OR p IN (SELECT q->>'proof' FROM jsonb_array_elements(COALESCE(document->'closedQuestions', '[]'::jsonb)) q)) ORDER BY number`)).rows;
    const judged = new Map<string, { proof: string; key: string; criteria: string[]; record: any }>();
    for (const row of judgedRows) {
      const existing = judged.get(`${row.key} ${row.proof}`);
      if (existing) { existing.criteria.push(row.criterion); continue; }
      const latest = ((row.evidence ?? []) as Work['evidence']).filter(entry => entry.proof === row.proof && entry.trusted && !entry.revocation).at(-1);
      judged.set(`${row.key} ${row.proof}`, { proof: row.proof, key: row.key, criteria: [row.criterion], record: latest ? { result: latest.result, producer: latest.producer, at: latest.at } : null });
    }
    // GY-5617: the list names each item by key, its id and stage once in `items`; its title and criteria's words come with the opened case.
    const items = tests.body.items as Record<string, { id: string; stage: string }>;
    const linkFacts = (id: string) => (ledgerLinks.get(id) ?? []).map((row: any) => [row.id, row.key, row.title, row.stage, [{ id: row.criterion, text: row.text }]]);

    const byId = new Map<string, any>(tests.body.cases.map((entry: any) => [entry.id, entry]));
    assert.equal(tests.body.cases.filter((entry: any) => ids.includes(entry.id)).length, cases, 'every case of the ledger is listed');
    for (const id of ids) {
      const entry = byId.get(id), totals = ledgerTotals.get(id)!;
      assert.deepEqual([entry.runs, entry.failures], [totals.runs, totals.failures], `${id}: runs and failures as the ledger counts them`);
      assert.equal(entry.lastFailure?.at ?? null, ledgerLastFailure.get(id) ?? null, `${id}: the last failure as the ledger holds it`);
      assert.equal(entry.history, undefined, `${id}: the list carries no run (GY-5617)`);
      assert.equal(entry.latest?.at ?? null, ledgerWindow.get(id)![0], `${id}: the latest run is the newest`);
      for (const place of ['trial', 'served']) assert.equal(entry.matrix[place]?.at ?? null, ledgerPlaced.get(`${id}:${place}`) ?? null, `${id}: its newest ${place} run as the ledger holds it`);
      assert.deepEqual(entry.links.map((key: string) => [items[key]!.id, key, items[key]!.stage]), (ledgerLinks.get(id) ?? []).map((row: any) => [row.id, row.key, row.stage]), `${id}: no item's criterion names it`);
    }
    const revokedEntry = byId.get(revokedCase);
    assert.deepEqual([revokedEntry.runs, revokedEntry.failures, revokedEntry.latest, revokedEntry.lastFailure], [2, 0, null, null], 'a withdrawn failure is no failure and decides no result');
    const revokedRuns = (await api(served.url, ownerToken, `tests/${revokedCase}/runs`)).body.runs;
    assert.deepEqual([revokedRuns.length, revokedRuns.every((run: any) => run.withdrawn)], [2, true], "closed or not, the item's revoked records withdraw its runs, which a case opened reads marked");

    // ── A case opened: its runs page from its own read, the newest first, as the ledger holds them. ──
    for (let at = 0; at < ids.length; at += 50) await Promise.all(ids.slice(at, at + 50).map(async id => {
      const page = await api(served.url, ownerToken, `tests/${id}/runs?limit=${runsPerCase}`);
      assert.equal(page.status, 200, JSON.stringify(page.body).slice(0, 300));
      assert.deepEqual(page.body.runs.map((run: any) => run.at), ledgerWindow.get(id), `${id}: the newest runs, newest first`);
      assert.equal(page.body.runs[0].result, byId.get(id).latest.result, `${id}: the newest run is the result the list shows`);
      assert.deepEqual(page.body.links.map((link: any) => [link.id, link.key, link.title, link.stage, link.criteria]), linkFacts(id), `${id}: the items that need it, in their own words`);
    }));
    assert.deepEqual(revokedEntry.links, [], 'a closed item links no case');
    assert.deepEqual(tests.body.manual, [{ proof: manualProof, key: manual.key, criteria: ['AC-2'], record: { result: 'pass', producer: producer.id, at: manual.evidence.at(-1)!.at } }], 'the manual proof is judged on its record');
    assert.deepEqual(items[manual.key], { id: manual.id, stage: manual.stage }, "the manual proof's item is in the list's items");
    assert.deepEqual([...judged.values()], tests.body.manual, 'the ledger holds exactly the judged proofs the read answers');
    assert.deepEqual(byId.get('realistic-seed').links, ledgerLinks.get('realistic-seed')!.map((row: any) => row.key), "the seed's delivered items link their case");

    // ── What the read touches: no statement opens work_items or scans scenario_runs. ──
    const onLedger = recorded.filter(statement => /\b(work_items|scenario_runs)\b/.test(statement.text));
    assert.ok(onLedger.some(statement => /scenario_runs/.test(statement.text)), 'the read reaches the run ledger by its indexes');
    assert.ok(onLedger.every(statement => !/work_items/.test(statement.text)), `no statement of the read opens a work document: ${onLedger.filter(statement => /work_items/.test(statement.text)).map(statement => statement.text.slice(0, 90)).join(' | ')}`);
    for (const { text, values } of onLedger) {
      const plan = await explainAnalyzeBuffers(store.pool, text, values);
      assert.ok(!plan.seqScans.includes('scenario_runs'), `the statement scans no run ledger: ${text.slice(0, 90)} — ${plan.summary}`);
      assert.equal(plan.rowsScanned('work_items'), 0, `the statement reads no work document: ${text.slice(0, 90)} — ${plan.summary}`);
    }

    // ── GET /api/scenarios/library: the same ledger, one line per case. ──
    const library = await api(served.url, ownerToken, 'scenarios/library');
    assert.equal(library.status, 200, JSON.stringify(library.body).slice(0, 300));
    assert.equal(library.body.cases.filter((entry: any) => ids.includes(entry.id)).length, cases);
    for (const id of [ids[0], ids[300], ids[599]]) {
      const entry = library.body.cases.find((candidate: any) => candidate.id === id);
      assert.deepEqual([entry.runs.count, entry.runs.latest.result, entry.runs.latest.at], [byId.get(id).runs, byId.get(id).latest.result, ledgerWindow.get(id)![0]], `${id}: the library counts and dates the ledger's runs`);
    }

    // ── Another writer holds the coordination lock, as a slow coordination transaction does on a loaded install: the reads answer anyway. ──
    const holder = new pg.Client({ connectionString: url }); await holder.connect();
    try {
      await holder.query('BEGIN'); await holder.query('SELECT pg_advisory_xact_lock($1)', [advisoryLocks.coordination]);
      for (const path of ['scenarios/library', 'scenarios', 'tests']) {
        const answer = await api(served.url, ownerToken, path, { signal: AbortSignal.timeout(10_000) }).catch((error: Error) => ({ status: 0, body: { error: error.message } }));
        assert.equal(answer.status, 200, `${path} answers while the coordination lock is held: ${JSON.stringify(answer.body).slice(0, 200)}`);
      }
    } finally { await holder.query('ROLLBACK'); await holder.end(); }
  } finally { await close?.(); await store?.close(); await postgres.stop(); }
});

import { once } from './store/mutations.js';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { admin, demand, type Principal } from './model.js';
import { legacyName } from '../bin/legacy-names.mjs';
import { flakiness, type RunIdentity, type ScenarioRun } from './model/test-cases.js';
import { runScreenshotsMax, trialScreenshotBytesMax } from './merge-writer/e2e-trial.js';
import { keepTestRunScreenshots } from './server/trial-screenshots.js';
import { proofIndex, testSummary, type CaseSummary, type JudgedProof } from './test-runs.js';
import { caseCategory, filedItems, gateCells, type CaseMatrix } from './test-matrix.js';
import type { GateRecord } from './batch-gate.js';
import { caseDirectory, caseRunner, caseSchema, registeredRevision, scenarioDefinition, type CaseFile, type CaseScenario, type E2eCase } from './e2e/case.js';
import type { Store } from './store.js';

/**
 * GY-1708: scenario id the capacity fault-class filing cites as `e2e:capacity-limit-redispatch`.
 * Revision 1 ships in this module (`capacityLimitRedispatchRevision`); listing, create and
 * run-recording materialize it into the scenarios table so filings, e2e sync and case runs work
 * on a fresh install without a prior sync. The matching case under `e2e/cases/` stays
 * the source e2e sync revises later.
 */
export const capacityLimitRedispatchScenario = 'capacity-limit-redispatch';

/**
 * The GitHub repository this code ships from (GY-2964): the scenario revisions shipped in this
 * module are its own `e2e/cases/` cases, so they are materialized only for an install that manages
 * this repository itself. An install managing another repository registers only the cases synced
 * from that repository's `e2e/cases/`, and its Tests page shows no cases until it has some.
 */
export { mainworksRepository } from './release.js';
import { mainworksRepository } from './release.js';

/** Query surface used to resolve a scenario revision (pool or a transaction client). */
type ScenarioDb = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * GY-1708: revision 1 of `capacity-limit-redispatch`, shipped with the release so master create
 * accepts `e2e:capacity-limit-redispatch` before any e2e sync. Fields match
 * `scenarioDefinition` of `e2e/cases/capacity-limit-redispatch.json`.
 */
export function capacityLimitRedispatchRevision(createdAt = new Date().toISOString(), createdBy = 'mainworks'): Scenario {
  const listStep = JSON.stringify({
    kind: 'http', name: 'shipped scenario revision is listed', method: 'GET', path: '/api/scenarios', status: 200,
    expect: [{ path: '', includes: { id: capacityLimitRedispatchScenario, revision: 1, runner: caseRunner, testPath: `e2e/cases/${capacityLimitRedispatchScenario}.json` } }],
  });
  const proofStep = JSON.stringify({
    kind: 'command', name: 'mid-attempt capacity redispatch proofs',
    // Through the reserving harness: e2e stepEnvironment omits MAINWORKS_TEST_PORT, so
    // `node --test` would bind fixed ports outside any reserved window.
    run: 'node --import tsx tests/helpers/run-tests.ts tests/capacity-hold-respects-machine-bounds.test.ts tests/capacity-silent-exhaustion.test.ts tests/outside-sigterm-relaunch-once.test.ts tests/zai-repeat-limit-long-hold.test.ts',
    timeoutSeconds: 600,
  });
  const definition = {
    id: capacityLimitRedispatchScenario,
    title: 'Mid-attempt provider limit exhaustion redispatches without losing work',
    purpose: 'Asserts the shipped capacity-limit-redispatch scenario revision is listed and runs the mid-attempt redispatch proofs (hold, a repeat Z.AI 1302 held 5 hours, failover on silent exhaustion, truthful role bounds) without creating backlog items.',
    setup: [] as string[],
    steps: [listStep, proofStep],
    expected: [
      'GET /api/scenarios answers 200',
      `(body) includes ${JSON.stringify({ id: capacityLimitRedispatchScenario, revision: 1, runner: caseRunner, testPath: `e2e/cases/${capacityLimitRedispatchScenario}.json` })}`,
      'mid-attempt capacity redispatch proofs exits 0',
    ],
    environment: 'any',
    runner: caseRunner,
    testPath: `e2e/cases/${capacityLimitRedispatchScenario}.json`,
    tags: ['capacity'],
    required: true,
  };
  return { ...definition, revision: 1, hash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'), createdAt, createdBy };
}

/**
 * GY-1800: the fixture project's declared application cases. GOAL-1's required uat cases
 * (preview-serves-change, previews-for-declared-apps and preview-isolation-cleanup) create work whose
 * criteria cite `e2e:fixture-static-home` and `e2e:fixture-compose-app`, and create refuses a proof
 * naming a scenario the registry lacks, so each failed at its first create until revision 1 of each
 * shipped here. They target
 * `any`: each runs against a change's preview of the fixture site or app, never UAT itself. The
 * matching files under `e2e/cases/` stay the source e2e sync revises later.
 */
const fixtureStaticHomeScenario = 'fixture-static-home';
const fixtureComposeAppScenario = 'fixture-compose-app';
const fixtureNodeHomeScenario = 'fixture-node-home';
const fixtureCase = (id: string, what: string, title: string, description: string, heading: string): E2eCase => caseSchema.parse({
  id, title, description, tags: ['fixture', 'preview'], target: 'any', required: false,
  steps: [{ kind: 'browser', name: `open the ${what}'s preview`, action: 'open', path: '/' }, { kind: 'browser', action: 'expectText', text: heading, exact: false }],
});
/** The fixture cases exactly as their files under `e2e/cases/` define them. */
export const fixtureCases = (): E2eCase[] => [
  fixtureCase(fixtureStaticHomeScenario, 'static site', "The fixture static site's home shows the change",
    "The declared static site of the fixture project, served in a change's local preview: its home page shows the site, and the change on it.", 'Fixture static site'),
  fixtureCase(fixtureComposeAppScenario, 'compose app', "The fixture compose app's page shows the change",
    "The declared Compose-backed application of the fixture project, served in a change's local preview against its own database: its page shows the running app, and the change on it.", 'Fixture compose app'),
  fixtureCase(fixtureNodeHomeScenario, 'node app', "The fixture node app's page shows the change",
    "The declared node application of the fixture project, started on the port Mainworks gives it in a change's local preview: its page shows the app, and the change on it.", 'Fixture node app'),
];

/** Revision 1 of a case shipped in code: exactly the revision `e2e sync` registers from its file under `e2e/cases/`. The timestamp is real (GY-2964): a seeded revision never reads as the epoch. */
function shippedCaseRevision(definition: E2eCase, createdAt = new Date().toISOString(), createdBy = 'mainworks'): Scenario {
  const scenario = scenarioDefinition({ file: `${caseDirectory}/${definition.id}.json`, definition });
  return { ...scenario, revision: 1, hash: createHash('sha256').update(JSON.stringify(scenario)).digest('hex'), createdAt, createdBy };
}

/**
 * Every scenario revision this release ships in code (GY-1708, GY-1800), for an install managing
 * Mainworks's own repository. Another managed repository ships none (GY-2964): its cases come from
 * its own `e2e/cases/`, and Mainworks's internal cases never stand in for them.
 */
export const shippedScenarioRevisions = (repository: string | null | undefined = mainworksRepository): Scenario[] =>
  repository?.toLowerCase() === mainworksRepository ? [capacityLimitRedispatchRevision(), ...fixtureCases().map(definition => shippedCaseRevision(definition))] : [];

/** The shipped revision for `id`, or undefined when this release does not ship one to `repository`. */
export const shippedScenario = (id: string, repository?: string | null): Scenario | undefined => shippedScenarioRevisions(repository).find(entry => entry.id === id);

/**
 * Insert every shipped revision that is not yet a row, appending `scenario.defined` when the insert
 * lands. Listing, create and run-recording call this so a fresh install has a usable registered
 * revision for sync and `recordCaseRun`, not a virtual GET-only entry that leaves the table empty
 * (GY-1708 AC-3).
 */
export async function ensureShippedScenarios(db: ScenarioDb, repository: string | null | undefined = mainworksRepository, actor = 'mainworks'): Promise<void> {
  for (const shipped of shippedScenarioRevisions(repository)) {
    const inserted = (await db.query(
      'INSERT INTO scenarios(id,revision,document) VALUES($1,$2,$3) ON CONFLICT (id,revision) DO NOTHING RETURNING document',
      [shipped.id, shipped.revision, JSON.stringify(shipped)],
    )).rows[0];
    if (inserted) await db.query('INSERT INTO events(actor,kind,payload) VALUES($1,$2,$3)', [actor, 'scenario.defined', JSON.stringify({ scenario: shipped })]);
  }
}

/**
 * Latest revision of `id`: the scenarios table when present, else the shipped revision. When
 * `persist` is set and only the shipped revision exists, it is inserted so create pins a real row
 * without a test-only or operator e2e sync.
 */
export async function resolveScenario(db: ScenarioDb, id: string, persist?: { at: Date; by: string }, repository?: string | null): Promise<Scenario | undefined> {
  const latest = (await db.query('SELECT document FROM scenarios WHERE id=$1 ORDER BY revision DESC LIMIT 1', [id])).rows[0]?.document as Scenario | undefined;
  if (latest) return latest;
  const shipped = shippedScenario(id, repository);
  if (!shipped) return undefined;
  if (!persist) return shipped;
  const document: Scenario = { ...shipped, createdAt: persist.at.toISOString(), createdBy: persist.by };
  const inserted = (await db.query(
    'INSERT INTO scenarios(id,revision,document) VALUES($1,$2,$3) ON CONFLICT (id,revision) DO NOTHING RETURNING document',
    [document.id, document.revision, JSON.stringify(document)],
  )).rows[0];
  if (inserted) await db.query('INSERT INTO events(actor,kind,payload) VALUES($1,$2,$3)', [persist.by, 'scenario.defined', JSON.stringify({ scenario: document })]);
  return (await db.query('SELECT document FROM scenarios WHERE id=$1 ORDER BY revision DESC LIMIT 1', [id])).rows[0]?.document as Scenario | undefined ?? document;
}

const scenarioSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/).max(100),
  title: z.string().min(1).max(200),
  purpose: z.string().min(1).max(5000),
  setup: z.array(z.string().min(1).max(2000)).max(30).default([]),
  // GY-4435: a repository case appends its <case>.d/ step files (GY-4138) to the 50 its own file holds, so the registry takes more.
  steps: z.array(z.string().min(1).max(2000)).min(1).max(500),
  expected: z.array(z.string().min(1).max(2000)).min(1).max(50),
  environment: z.string().regex(/^[a-zA-Z0-9._-]+$/).max(100),
  runner: z.string().min(1).max(100),
  testPath: z.string().min(1).max(1000),
  /** Set by the E2E case repository (src/e2e/case.ts); a case defined by hand has none. */
  tags: z.array(z.string().min(1).max(40)).max(20).optional(),
  /** Whether a release requires the case (GY-1378); an optional case runs and is recorded but never blocks. */
  required: z.boolean().optional(),
  expectedRevision: z.number().int().min(0).default(0),
}).strict();
export type Scenario = Omit<z.infer<typeof scenarioSchema>, 'expectedRevision'> & { revision: number; hash: string; createdAt: string; createdBy: string };
export async function scenarios(store: Store, repository: string | null | undefined = mainworksRepository): Promise<Scenario[]> {
  // GY-1708: materialize shipped revisions into the table so GET never advertises a virtual row
  // that e2e sync would treat as unchanged while leaving recordCaseRun with nothing to look up.
  // Only Mainworks's own repository install ships them (GY-2964); another managed repository
  // lists exactly the cases its own e2e sync registered. The revision row and scenario.defined
  // append in one Store.transaction: a failed event write rolls both back so a later listing
  // retries instead of leaving an unaudited durable row.
  // A listing is no coordination decision (GY-5439): it takes no coordination lock, so the dashboard's reads answer while a slow
  // coordination transaction holds it; the insert is idempotent under concurrent listings.
  await store.transaction(async db => { await ensureShippedScenarios(db, repository); }, { coordinationLock: false });
  return (await store.pool.query('SELECT document FROM scenarios ORDER BY id,revision DESC')).rows.map(r => r.document as Scenario);
}
/** GY-5660: how many test cases the registry holds, for the dashboard's probe of whether the Tests page has anything to show. */
export async function scenarioCount(store: Store, repository: string | null | undefined = mainworksRepository): Promise<{ count: number }> {
  await store.transaction(async db => { await ensureShippedScenarios(db, repository); }, { coordinationLock: false });
  return { count: Number((await store.pool.query('SELECT count(DISTINCT id) AS count FROM scenarios')).rows[0].count) };
}
/**
 * An operator, or an operator agent holding `e2e:record` (GY-1614): the uat job records a candidate's
 * case runs with that narrow identity, since the candidate's own checkout runs the recording command
 * and must never hold an admin credential. It reaches repository E2E cases only, never a case
 * defined by hand; the route guard (src/server/auth.ts) and authentication already confine it to
 * these routes and its repository.
 */
const caseRecorder = (actor: Principal) => actor.role === 'operator-agent' && !!actor.capabilities?.includes('e2e:record');
type OperatorAuthorizer = (db: pg.PoolClient, now: Date, actor: Principal) => Promise<Principal>;
/** The recorder is read again under the transaction's lock, so one revoked, expired or stripped of e2e:record since it authenticated writes nothing. */
async function revalidateRecorder(db: pg.PoolClient, now: Date, actor: Principal, authorize: OperatorAuthorizer | undefined) {
  demand(authorize, 'Operator-agent authorization is unavailable', 503);
  demand(caseRecorder(await authorize!(db, now, actor)), 'Operator agent no longer holds e2e:record', 403);
}
const repositoryCase = (runner: string | undefined) => demand(runner === caseRunner, `An e2e:record operator agent records repository E2E cases (runner ${caseRunner}) only`, 403);
export async function defineScenario(store: Store, actor: Principal, input: unknown, key: string, authorize?: OperatorAuthorizer) {
  const recorder = caseRecorder(actor);
  if (!recorder) admin(actor);
  demand(key && key.length <= 200, 'An Idempotency-Key is required', 400);
  const data = scenarioSchema.parse(input);
  if (recorder) repositoryCase(data.runner);
  const receiptInput = { command: 'scenario.define', data };
  return store.transaction(async (db, now) => {
    if (recorder) await revalidateRecorder(db, now, actor, authorize);
    return once(db, actor, key, receiptInput, async () => {
    const latest = (await db.query('SELECT revision, document FROM scenarios WHERE id=$1 ORDER BY revision DESC LIMIT 1', [data.id])).rows[0];
    // Nor may it turn a case defined by hand into a repository case by revising it.
    if (recorder && latest) repositoryCase(latest.document.runner);
    demand((latest?.revision ?? 0) === data.expectedRevision, 'Scenario changed; read the latest revision before publishing a new version');
    const { expectedRevision, ...definition } = data;
    const scenario: Scenario = { ...definition, revision: expectedRevision + 1, hash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'), createdAt: now.toISOString(), createdBy: actor.id };
    await db.query('INSERT INTO scenarios(id,revision,document) VALUES($1,$2,$3)', [scenario.id, scenario.revision, JSON.stringify(scenario)]);
    await db.query('INSERT INTO events(actor,kind,payload) VALUES($1,$2,$3)', [actor.id, 'scenario.defined', JSON.stringify({ scenario })]);
    return scenario;
    });
  });
}

/** Compact per-step summary schema for completed test runs (GY-4732). */
export const runStepEvidenceSchema = z.object({
  index: z.number().int().min(0).max(499),
  name: z.string().min(1).max(500),
  kind: z.enum(['http', 'browser', 'command', 'agent']),
  outcome: z.enum(['pass', 'fail']),
  output: z.array(z.string().max(500)).max(20).default([]),
  verdict: z.string().max(500).optional(),
}).strict();

const runScreenshotInputSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/),
  data: z.string().max(Math.ceil(trialScreenshotBytesMax / 3) * 4),
  stepIndex: z.number().int().min(0).max(499).optional(),
}).strict();

/** Maximum JSON body size for POST /api/scenarios/:id/runs when carrying captured PNG screenshots (GY-4732). */
export const testRunScreenshotBodyLimit = runScreenshotsMax * Math.ceil(trialScreenshotBytesMax / 3) * 4 + 500_000;

/** One E2E case run (GY-1351) as `mainworks e2e run` or the batch gate reports it against a registered revision. */
const caseRunSchema = z.object({
  revision: z.number().int().min(1).optional(),
  runId: z.string().regex(/^[a-zA-Z0-9._:-]+$/).max(100),
  baseUrl: z.string().url().max(500),
  /** The commit the target's /healthz reported serving, or null when it reported none. */
  sha: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
  environment: z.string().regex(/^[a-zA-Z0-9._:-]+$/).max(100),
  durationMs: z.number().int().min(0).max(86_400_000),
  outcome: z.enum(['pass', 'fail']),
  /** The steps that ran, the failing one included. */
  executed: z.number().int().min(0).max(500),
  failingStep: z.object({ index: z.number().int().min(0).max(499), name: z.string().min(1).max(500), reason: z.string().min(1).max(2500) }).strict().nullable(),
  steps: z.array(runStepEvidenceSchema).max(50).optional(),
  screenshots: z.array(runScreenshotInputSchema).max(runScreenshotsMax).optional(),
}).strict().refine(run => (run.outcome === 'fail') === (run.failingStep !== null), 'A failed run names its failing step, and a passing run names none');

/** The detail an E2E case run adds to a scenario run: where it ran, how long it took, the step that failed. */
interface E2eRunDetail { baseUrl: string; durationMs: number; failingStep: { index: number; name: string; reason: string } | null }
/** A scenario run as the Tests page reads it: a trusted evidence run, or an E2E case run (`run.kind` `e2e`). */
export type CaseRun = Omit<ScenarioRun, 'run'> & { run: Omit<RunIdentity, 'kind'> & { kind: RunIdentity['kind'] | 'e2e' }; e2e?: E2eRunDetail };
/** One case as the Tests page reads it: its summary, its pass rate and whether it is a repository E2E case. */
export type TrackedCase = Omit<CaseSummary, 'latest' | 'lastFailure' | 'history'> & {
  /** The newest run as a row shows it: its result, commit, pull request, environment, time and the revision it measured. */
  latest: Pick<CaseRun, 'result' | 'sha' | 'pr' | 'environment' | 'at' | 'scenarioRevision'> | null;
  /** The newest failure's time and commit. */
  lastFailure: Pick<CaseRun, 'at' | 'sha'> | null;
  /** The runs in the window the pass rate is over: neither skipped nor withdrawn. */
  judged: number;
  /** Passed runs over judged runs in the history window, or null when none was judged. */
  passRate?: number | null;
  /** A repository E2E case (src/e2e/case.ts): its file's tags, target and whether a release requires it; null for a case defined by hand. */
  e2e?: { tags: string[]; target: string; required: boolean } | null;
  /** Whether `e2e/cases/ID.json` is on the served main (GY-3278); without a checkout to read, whether the registry or the run ledger knows the case. */
  onMain?: boolean;
  /** GY-3278 AC-3: the case's category (its first tag, else 'other') and its latest result in each place it runs. */
  category?: string;
  matrix?: CaseMatrix;
};

/**
 * The Tests page's read (GY-1351): every case's bounded summary, each with its pass rate over the
 * history window and, for a repository E2E case, its tags, target and required mark from the latest
 * revision. No run is in the list (GY-5617): a case's runs page from `runHistory` when it is opened.
 * An install managing a repository other than Mainworks's own never lists that release's
 * seeded built-in scenarios (GY-2964): rows an older release seeded there (by `mainworks`, with no
 * runs of their own) stay in the registry but are not the repository's cases, so they are left out.
 * `mainCases` names the case files on the served main (GY-3278), so a case written there never reads
 * as missing; the read also lists every manual and closed-question proof with its state.
 */
export async function trackedCases(db: Store['pool'], repository?: string | null, mainCases: Set<string> | null = null, gate: GateRecord | null = null): Promise<{ window: number; cases: TrackedCase[]; manual: JudgedProof[]; items: Record<string, { id: string; stage: string }> }> {
  // GY-5439: one read of the work index (the criteria, the judged proofs and the withdrawn evidence) and one of the
  // run ledger's indexes; neither ledger is opened whole.
  const proofs = await proofIndex(db);
  const summary = await testSummary(db, proofs);
  const filed = await filedItems(db, gate);
  const seededElsewhere = repository?.toLowerCase() !== mainworksRepository;
  // The system actor id is recorded history: a release before GY-5025's rename seeded cases under the former name.
  const seededByMainworks = (by: string | undefined) => by === 'mainworks' || by === legacyName;
  return { window: summary.window, manual: proofs.manual, items: proofs.items, cases: summary.cases.filter(entry => !(seededElsewhere && !entry.runs && seededByMainworks(entry.changed?.by))).map(entry => {
    const { latest, lastFailure, history, ...facts } = entry;
    const judged = history.filter(run => !run.withdrawn && run.result !== 'skipped');
    const definition = summary.definitions.get(entry.id);
    // A run whose target reported no commit is stored on `unknown`; such runs share no commit, so they never make a case flaky together.
    const unknown = history.some(run => run.sha === 'unknown')
      && (({ flaky, reason }) => ({ flaky, flakyReason: reason }))(flakiness(history.map(run => run.sha === 'unknown' ? { ...run, sha: `unknown-${run.seq}` } : run) as ScenarioRun[]));
    return { ...facts, ...(unknown || {}), latest: latest && { result: latest.result, sha: latest.sha, pr: latest.pr, environment: latest.environment, at: latest.at, scenarioRevision: latest.scenarioRevision },
      lastFailure: lastFailure && { at: lastFailure.at, sha: lastFailure.sha }, judged: judged.length,
      passRate: judged.length ? judged.filter(run => run.result === 'pass').length / judged.length : null,
      e2e: definition?.runner === caseRunner ? { tags: definition.tags ?? [], target: definition.environment, required: definition.required ?? false } : null,
      onMain: mainCases ? mainCases.has(entry.id) : !!definition || entry.runs > 0, category: caseCategory(definition?.tags),
      // The nightly run covers the whole catalog on main: a case it did not fail passed, when its file was there and registered before that run.
      matrix: { ...summary.placed.get(entry.id), ...gateCells(gate, entry.id, (mainCases?.has(entry.id) ?? true) && !!definition && !!gate?.diagnosticsAt && definition.createdAt <= gate.diagnosticsAt, filed) } };
  }) };
}

/** GY-5030: one row of the Test-case library: its definition, the registered revision that is exactly it (null when none is yet), every registered revision, and its runs. */
export type LibraryCase = Omit<Scenario, 'revision' | 'createdAt' | 'createdBy'> & {
  /** `repository`: a file under e2e/cases/ at the read commit; `registry`: defined only in this control plane. */
  source: 'repository' | 'registry';
  revision: number | null; revisions: Scenario[];
  runs: { count: number; latest: { result: string; at: string; sha: string } | null; flaky: boolean; flakyReason: string | null };
};
export interface CaseLibrary { commit: string | null; cases: LibraryCase[]; invalid: { id: string; file: string; error: string }[] }

/**
 * GY-5030: the Test-case library: every case the repository defines at `commit`, read from its files,
 * so a case shows the moment it lands with no registration step, beside the cases defined only in
 * this registry. Registered revisions are only history: a run creates or pins one when it is recorded.
 */
export async function caseLibrary(store: Store, repository: string | null | undefined, commit: string | null, files: { cases: readonly CaseFile[]; invalid: CaseLibrary['invalid'] }): Promise<CaseLibrary> {
  const registered = await scenarios(store, repository);
  const summaries = new Map((await testSummary(store.pool)).cases.map(entry => [entry.id, entry]));
  const runs = (id: string): LibraryCase['runs'] => {
    const entry = summaries.get(id);
    return { count: entry?.runs ?? 0, latest: entry?.latest ? { result: entry.latest.result, at: entry.latest.at, sha: entry.latest.sha } : null, flaky: entry?.flaky ?? false, flakyReason: entry?.flakyReason ?? null };
  };
  const defined: LibraryCase[] = files.cases.map(file => {
    const definition = scenarioDefinition(file), revisions = registered.filter(entry => entry.id === definition.id);
    return { ...definition, hash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'), source: 'repository', revision: registeredRevision(revisions, definition), revisions, runs: runs(definition.id) };
  });
  const ids = new Set(defined.map(entry => entry.id));
  const only: LibraryCase[] = registered.filter((entry, index) => !ids.has(entry.id) && registered.findIndex(other => other.id === entry.id) === index)
    .map(({ createdAt, createdBy, ...latest }) => ({ ...latest, source: 'registry', revisions: registered.filter(entry => entry.id === latest.id), runs: runs(latest.id) }));
  return { commit, cases: [...defined, ...only].sort((a, b) => a.id.localeCompare(b.id)), invalid: files.invalid };
}

/**
 * Append one E2E case run to its scenario revision's history, an operator's command like defining
 * the case. The run is bound to the revision it measured, the base URL and the commit that URL
 * served; a retried report of the same run is the same row.
 */
export async function recordCaseRun(store: Store, actor: Principal, id: string, input: unknown, authorize?: OperatorAuthorizer, repository: string | null | undefined = mainworksRepository, caseAtCommit?: (sha: string, id: string) => Promise<CaseScenario | undefined>): Promise<CaseRun> {
  const recorder = caseRecorder(actor);
  const coordinator = actor.role === 'coordinator';
  if (!recorder && !coordinator) admin(actor);
  const data = caseRunSchema.parse(input);
  const definition = data.sha && caseAtCommit ? await caseAtCommit(data.sha, id) : undefined;
  return store.transaction(async (db, now) => {
    if (recorder) await revalidateRecorder(db, now, actor, authorize);
    // GY-1708: a shipped revision must be a real row before lookup, so a fresh install can record
    // a case run without a prior sync (or a create that happened to persist it). Only Mainworks's
    // own repository install ships them (GY-2964).
    await ensureShippedScenarios(db, repository);
    let scenario: Scenario | undefined = data.revision !== undefined
      ? (await db.query('SELECT document FROM scenarios WHERE id=$1 AND revision=$2', [id, data.revision])).rows[0]?.document
      : (await db.query('SELECT document FROM scenarios WHERE id=$1 ORDER BY revision DESC LIMIT 1', [id])).rows[0]?.document;
    if (definition) {
      const versions: Scenario[] = (await db.query('SELECT document FROM scenarios WHERE id=$1 ORDER BY revision DESC', [id])).rows.map(row => row.document);
      if (recorder && versions[0]) repositoryCase(versions[0].runner);
      const revision = registeredRevision(versions, definition);
      scenario = versions.find(version => version.revision === revision);
      if (!scenario) {
        scenario = { ...definition, revision: (versions[0]?.revision ?? 0) + 1, hash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'), createdAt: now.toISOString(), createdBy: actor.id };
        await db.query('INSERT INTO scenarios(id,revision,document) VALUES($1,$2,$3)', [id, scenario.revision, JSON.stringify(scenario)]);
        await db.query('INSERT INTO events(actor,kind,payload) VALUES($1,$2,$3)', [actor.id, 'scenario.defined', JSON.stringify({ scenario })]);
      }
    }
    if (recorder && scenario) repositoryCase(scenario.runner);
    demand(scenario, data.revision !== undefined ? `Scenario ${id} has no revision ${data.revision} or case file at ${data.sha ?? "an unknown commit"}` : `Case ${id} is unavailable at ${data.sha ?? "an unknown commit"}; record the run with its case commit`, 404);
    const screenshots = await keepTestRunScreenshots(db, data.runId, data.screenshots ?? []);
    const run: Omit<CaseRun, 'seq'> = { scenarioId: id, proof: `e2e:${id}`, result: data.outcome, scenarioRevision: scenario.revision, environment: data.environment,
      executed: data.executed, skipped: 0, sha: data.sha ?? 'unknown', baseSha: '', policyRevision: 0, workId: '', workKey: '', pr: null,
      run: { kind: 'e2e', id: data.runId, attempt: null, url: null }, evidenceId: '', producer: actor.id, at: now.toISOString(),
      e2e: { baseUrl: data.baseUrl, durationMs: data.durationMs, failingStep: data.failingStep },
      ...(data.steps?.length ? { steps: data.steps } : {}),
      ...(screenshots.length ? { screenshots } : {}) };
    // The key a trusted run's would be (src/model/test-cases.ts runKey), in the e2e lane: one row per reported run.
    const key = [run.proof, run.sha, run.baseSha, run.run.kind, run.run.id, 0].join(':');
    const inserted = (await db.query('INSERT INTO scenario_runs(scenario,run_key,document) VALUES($1,$2,$3) ON CONFLICT (run_key) DO NOTHING RETURNING seq', [id, key, JSON.stringify(run)])).rows[0];
    if (!inserted) {
      const existing = (await db.query('SELECT seq, document FROM scenario_runs WHERE run_key=$1', [key])).rows[0];
      return { ...existing.document, seq: Number(existing.seq) };
    }
    await db.query('INSERT INTO events(actor,kind,payload) VALUES($1,$2,$3)', [actor.id, 'scenario.run-recorded', JSON.stringify({ scenario: id, revision: scenario.revision, runId: data.runId, outcome: data.outcome, sha: data.sha, environment: data.environment })]);
    return { ...run, seq: Number(inserted.seq) };
  });
}

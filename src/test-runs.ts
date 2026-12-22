import type { Evidence, Work } from './model.js';
import { demand } from './model.js';
import { flakiness, flakyWindow, runKey, runScreenshotRef, runScreenshotUrl, scenarioRun, type RunScreenshotMeta, type RunStepEvidence, type ScenarioRun } from './model/test-cases.js';
import type { Scenario } from './scenarios.js';
import type { CaseMatrix, MatrixCell, MatrixColumn } from './test-matrix.js';

type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> };
/** A read of the work index's `criteria` column (store/tables/work-index.ts): an open or delivered item's title, its criteria with their proofs, the trusted records of its manual and closed-question proofs and its closed questions' proofs; for any item, its withdrawn e2e records with the case each ran. */
interface IndexedCriteria { title: string | null; criteria: { id: string; text: string; proofs?: string[] }[]; judged: { proof: string; result: 'pass' | 'fail'; producer: string; at: string }[]; closed: string[]; withdrawn?: { id: string; scenario: string }[] }
/** The run index's row for one case (store/tables/scenarios.ts): its counts and its newest failure, trial and served run. */
interface RunIndexRow { scenario: string; runs: number; failures: number; last_failure_seq: string | null; last_trial_seq: string | null; last_served_seq: string | null }
/** A run row with its ledger sequence. */
type RunRow = { seq: string; scenario: string; document: Omit<ScenarioRun, 'seq'> };

/**
 * A run lists a screenshot only while its PNG is kept: retention took back the rest (GY-4732), so a
 * summary counts what the page can still show.
 */
export async function withoutDroppedScreenshots(db: Queryable, rows: readonly { document: Pick<ScenarioRun, 'screenshots'> }[]): Promise<void> {
  const refs = new Map<string, [string, string]>();
  for (const row of rows) for (const shot of row.document.screenshots ?? []) { const ref = runScreenshotRef(shot.url); if (ref) refs.set(shot.url, ref); }
  if (!refs.size) return;
  const ids = [...new Set([...refs.values()].map(([runId]) => runId))];
  const kept = new Set(((await db.query('SELECT run_id, name FROM test_run_screenshots WHERE run_id = ANY($1::text[])', [ids])).rows as { run_id: string; name: string }[])
    .map(row => runScreenshotUrl(row.run_id, row.name)));
  for (const row of rows) if (row.document.screenshots) row.document.screenshots = row.document.screenshots.filter(shot => kept.has(shot.url));
}

/**
 * Append the run a just-accepted evidence record projects, inside the transaction that accepted
 * it. Only trusted records project, so a worker's own assertion is never a run; a retried publish
 * of the same lane run on the same commit is the same row.
 */
export async function recordScenarioRun(
  db: Queryable,
  work: Pick<Work, 'id' | 'key' | 'candidate'>,
  evidence: Evidence,
  extra?: { steps?: RunStepEvidence[]; screenshots?: RunScreenshotMeta[] },
) {
  const base = scenarioRun(work, evidence);
  if (!base) return;
  const run = { ...base, ...(extra?.steps?.length ? { steps: extra.steps } : {}), ...(extra?.screenshots?.length ? { screenshots: extra.screenshots } : {}) };
  await db.query('INSERT INTO scenario_runs(scenario,run_key,document) VALUES($1,$2,$3) ON CONFLICT (run_key) DO NOTHING', [run.scenarioId, runKey(run), JSON.stringify(run)]);
}

/**
 * Evidence revoked after its run was recorded (GY-162): each record's id with the case it ran. The work index
 * holds them (GY-5439), so a read never opens every work document to find the few; the run stays in history,
 * marked, and never decides a result.
 */
export async function withdrawnEvidence(db: Queryable): Promise<Map<string, string>> {
  const rows = (await db.query(`SELECT entry->>'id' AS id, entry->>'scenario' AS scenario FROM work_index, jsonb_array_elements(criteria->'withdrawn') AS w(entry) WHERE criteria->'withdrawn' <> '[]'::jsonb`)).rows;
  return new Map(rows.map(row => [row.id, row.scenario]));
}
const toRun = (row: RunRow, withdrawn: ReadonlyMap<string, string>): ScenarioRun =>
  ({ ...row.document, seq: Number(row.seq), ...(withdrawn.has(row.document.evidenceId) ? { withdrawn: true } : {}) });
/** Where a run ran, as the Tests page's matrix places it (store/tables/scenarios.ts keeps the same rule in SQL): a merge trial's (any run but an operator's `e2e run`), else a served release's; a batch gate or UAT run has no place. */
const placeSql = `CASE WHEN document->'run'->>'kind' <> 'e2e' THEN 'trial' WHEN document->>'environment' NOT IN ('uat', 'batch-gate') THEN 'served' END`;
/** One matrix cell: the run's result and time, and where its output opens. */
const cellOf = (run: ScenarioRun & { e2e?: { failingStep: { name: string; reason: string } | null } }): MatrixCell => {
  const step = run.e2e?.failingStep;
  return { result: run.result, at: run.at, link: run.run.url ? { url: run.run.url } : run.workId ? { item: run.workId, key: run.workKey } : null,
    detail: step ? `${step.name}: ${step.reason}` : run.environment ? `on ${run.environment}` : null };
};

/** One case's facts as the Tests list reads them (GY-5617): no run leaves this shape whole; `trackedCases` answers what a row shows, and a case's runs page from `runHistory`. */
export interface CaseSummary {
  id: string; title: string | null; testPath: string | null; environment: string | null;
  /** Null for a case with recorded runs but no definition in the registry. */
  revision: number | null;
  /** The latest definition: when it changed and who published it. */
  changed: { at: string; by: string } | null;
  /** The keys of the items whose criteria name this case, closed-unmerged items left out (GY-5617: each item's id and stage are in the list's `items`; its title and the criteria that need the case are read when the case is opened). */
  links: string[];
  latest: ScenarioRun | null;
  /** Whether the latest run measured an older revision than the case now defines. */
  staleRevision: boolean;
  runs: number; failures: number; lastFailure: ScenarioRun | null;
  flaky: boolean; flakyReason: string | null;
  /** The newest runs, newest first, `historyWindow` at most, without their steps: the latest result, flakiness and pass rate are read from them here. */
  history: ScenarioRun[];
}
const historyWindow = flakyWindow;
/** An item a proof belongs to, as an opened case reads it: its id (to open it), key, title, stage and the criteria naming the proof, with their text. */
export interface ProofLink { id: string; key: string; title: string; stage: string; criteria: { id: string; text: string }[] }
/** One criterion's proof as the work index lists it: the proof, the case it names, the item and the criterion. */
interface LinkRow { proof: string; scenario: string; id: string; key: string; title: string | null; stage: string | null; criterion: string; text: string }
/** A manual or closed-question proof (GY-3278): its item's key and the criteria naming it, and the latest trusted record of it, or null while it waits. */
export interface JudgedProof { proof: string; key: string; criteria: string[]; record: { result: 'pass' | 'fail'; producer: string; at: string } | null }
/** What the Tests page takes from the work index in one read: the criteria rows, the judged proofs, each listed item's id and stage by key, and the withdrawn evidence. */
export interface ProofIndex { links: LinkRow[]; manual: JudgedProof[]; items: Record<string, { id: string; stage: string }>; withdrawn: Map<string, string> }
/** Group criterion rows by item, one link per item. */
function linksOf(rows: LinkRow[]): ProofLink[] {
  const byWork = new Map<string, ProofLink>();
  for (const row of rows) {
    const entry = byWork.get(row.key) ?? { id: row.id, key: row.key, title: row.title ?? '', stage: row.stage ?? '', criteria: [] };
    if (!entry.criteria.some(criterion => criterion.id === row.criterion)) entry.criteria.push({ id: row.criterion, text: row.text });
    byWork.set(row.key, entry);
  }
  return [...byWork.values()];
}
/** The criterion rows of the open and delivered items whose criteria name `proof`, in number order. */
const linkRows = (items: IndexRow[], proof: (proof: string) => boolean): LinkRow[] => items.flatMap(item => (item.criteria.criteria ?? []).flatMap(criterion => (criterion.proofs ?? []).filter(proof)
  .map(named => ({ proof: named, scenario: named.slice(4), id: item.id, key: item.key, title: item.criteria.title, stage: item.stage, criterion: criterion.id, text: criterion.text }))));
type IndexRow = { id: string; key: string; stage: string | null; criteria: IndexedCriteria };

/** The items whose criteria name case `id`, each with its title and the criteria in their own words: what an opened case shows (GY-5617). */
async function caseLinks(db: Queryable, id: string): Promise<ProofLink[]> {
  const items = (await db.query(`SELECT id::text AS id, key, stage, criteria FROM work_index WHERE criteria IS NOT NULL AND criteria->'criteria' @> $1::jsonb ORDER BY number`, [JSON.stringify([{ proofs: [`e2e:${id}`] }])])).rows as IndexRow[];
  return linksOf(linkRows(items, proof => proof === `e2e:${id}`));
}

/**
 * Every open and delivered item's criteria with their proofs (one row per item, criterion and proof, in number
 * order), every manual and closed-question proof with its item, criterion and state, and the withdrawn evidence:
 * read from the work index, never from a document (GY-5439: each document is 20-60 kB, and the Tests page opened
 * all of them, four times, on every read).
 */
export async function proofIndex(db: Queryable): Promise<ProofIndex> {
  const items = (await db.query('SELECT id::text AS id, key, stage, criteria FROM work_index WHERE criteria IS NOT NULL ORDER BY number')).rows as IndexRow[];
  const links = linkRows(items, proof => proof.startsWith('e2e:')), manual = new Map<string, JudgedProof>(), withdrawn = new Map<string, string>(), listed: ProofIndex['items'] = {};
  for (const item of items) {
    const indexed = item.criteria, criteria = indexed.criteria ?? [], closed = indexed.closed ?? [];
    for (const entry of indexed.withdrawn ?? []) withdrawn.set(entry.id, entry.scenario);
    const judged = new Map<string, JudgedProof>();
    for (const criterion of criteria) for (const proof of criterion.proofs ?? []) {
      if (!proof.startsWith('manual:') && !closed.includes(proof)) continue;
      const existing = judged.get(proof);
      if (existing) existing.criteria.push(criterion.id);
      else judged.set(proof, { proof, key: item.key, criteria: [criterion.id], record: null });
    }
    for (const entry of judged.values()) {
      const last = (indexed.judged ?? []).findLast(record => record.proof === entry.proof);
      entry.record = last ? { result: last.result, producer: last.producer, at: last.at } : null;
      manual.set(`${item.key} ${entry.proof}`, entry);
    }
    if (judged.size || criteria.some(criterion => criterion.proofs?.some(proof => proof.startsWith('e2e:')))) listed[item.key] = { id: item.id, stage: item.stage ?? '' };
  }
  return { links, manual: [...manual.values()], items: listed, withdrawn };
}

/**
 * The ledger's own answers for the cases whose evidence was revoked: their counts and newest failure, trial and
 * served runs, read from scenario_runs restricted to them (the index counts a run before its evidence is revoked,
 * and a withdrawn run decides nothing). The statements are the ones every case read before the index existed.
 */
async function revokedLedger(db: Queryable, scenarios: string[], withdrawn: string[]) {
  const [totals, failures, placed] = await Promise.all([
    db.query(`SELECT scenario, count(*) AS runs, count(*) FILTER (WHERE document->>'result' = 'fail' AND NOT (document->>'evidenceId' = ANY($2::text[]))) AS failures FROM scenario_runs WHERE scenario = ANY($1::text[]) GROUP BY scenario`, [scenarios, withdrawn]),
    db.query(`SELECT DISTINCT ON (scenario) seq, scenario, document FROM scenario_runs WHERE scenario = ANY($1::text[]) AND document->>'result' = 'fail' AND NOT (document->>'evidenceId' = ANY($2::text[])) ORDER BY scenario, seq DESC`, [scenarios, withdrawn]),
    db.query(`SELECT DISTINCT ON (scenario, place) seq, scenario, place, document FROM (
        SELECT seq, scenario, document, ${placeSql} AS place FROM scenario_runs WHERE scenario = ANY($1::text[]) AND NOT (COALESCE(document->>'evidenceId', '') = ANY($2::text[]))) runs
      WHERE place IS NOT NULL ORDER BY scenario, place, seq DESC`, [scenarios, withdrawn]),
  ]);
  return {
    totals: new Map<string, { runs: number; failures: number }>(totals.rows.map((row: any) => [row.scenario, { runs: Number(row.runs), failures: Number(row.failures) }])),
    lastFailures: new Map<string, RunRow>(failures.rows.map((row: RunRow) => [row.scenario, row])),
    placed: (placed.rows as (RunRow & { place: MatrixColumn })[]).map(row => ({ scenario: row.scenario, place: row.place, run: { ...row.document, seq: Number(row.seq) } as ScenarioRun })),
  };
}

/**
 * Every test case with its latest result, last change, failure history and flakiness, and the items whose criteria
 * name it: the Tests page. GY-5439: the counts and the newest failure, trial and served run come from the run index,
 * the history window from the ledger's own index per case, and the criteria from the work index; no ledger is read whole.
 */
export async function testSummary(db: Queryable, proofs?: ProofIndex): Promise<{ window: number; cases: CaseSummary[]; placed: Map<string, CaseMatrix>; definitions: Map<string, Scenario> }> {
  proofs ??= await proofIndex(db);
  const withdrawn = proofs.withdrawn, excluded = [...withdrawn.keys()];
  const definitions = new Map<string, Scenario>((await db.query('SELECT DISTINCT ON (id) document FROM scenarios ORDER BY id, revision DESC')).rows.map(row => [row.document.id, row.document]));
  const index = new Map<string, RunIndexRow>((await db.query('SELECT scenario, runs, failures, last_failure_seq, last_trial_seq, last_served_seq FROM scenario_run_index')).rows.map(row => [row.scenario, row]));
  // A case work links to is listed even before its definition is synced or it has run (GY-3194).
  const ids = [...new Set([...definitions.keys(), ...index.keys(), ...proofs.links.map(row => row.scenario)])].sort();
  // GY-5617: the window and the runs the index names come without their steps, since the list carries no run; a run's steps and output are read when it is opened.
  const history = new Map<string, RunRow[]>();
  for (const row of (await db.query(`SELECT r.seq, r.scenario, r.document - 'steps' AS document
    FROM unnest($1::text[]) AS c(id) CROSS JOIN LATERAL (SELECT seq, scenario, document FROM scenario_runs WHERE scenario = c.id ORDER BY seq DESC LIMIT $2) r`, [ids, historyWindow])).rows as RunRow[])
    history.set(row.scenario, [...(history.get(row.scenario) ?? []), row]);
  // The runs the index names, each by its sequence: every case's newest failure, trial and served run.
  const newest = [...new Set([...index.values()].flatMap(row => [row.last_failure_seq, row.last_trial_seq, row.last_served_seq]).filter((seq): seq is string => seq !== null))];
  const named = new Map<string, RunRow>((await db.query('SELECT seq, scenario, document - \'steps\' AS document FROM scenario_runs WHERE seq = ANY($1::bigint[])', [newest.map(Number)])).rows.map((row: RunRow) => [String(row.seq), row]));
  const totals = new Map([...index].map(([scenario, row]) => [scenario, { runs: Number(row.runs), failures: Number(row.failures) }]));
  const lastFailures = new Map<string, RunRow>(), placed = new Map<string, CaseMatrix>();
  const cell = (scenario: string, run: RunRow, place: MatrixColumn) => (placed.get(scenario) ?? placed.set(scenario, {}).get(scenario)!)[place] = cellOf(toRun(run, withdrawn));
  for (const [scenario, row] of index) {
    const failure = row.last_failure_seq === null ? undefined : named.get(String(row.last_failure_seq));
    // A run whose evidence was revoked decides nothing; its case is re-read from the ledger below.
    if (failure && !withdrawn.has(failure.document.evidenceId)) lastFailures.set(scenario, failure);
    for (const [place, seq] of [['trial', row.last_trial_seq], ['served', row.last_served_seq]] as const) {
      const run = seq === null ? undefined : named.get(String(seq));
      if (run && !withdrawn.has(run.document.evidenceId)) cell(scenario, run, place);
    }
  }
  const revoked = [...new Set(withdrawn.values())].filter(scenario => index.has(scenario));
  if (revoked.length) {
    const ledger = await revokedLedger(db, revoked, excluded);
    for (const [scenario, counts] of ledger.totals) totals.set(scenario, counts);
    for (const [scenario, failure] of ledger.lastFailures) lastFailures.set(scenario, failure);
    for (const { scenario, place, run } of ledger.placed) (placed.get(scenario) ?? placed.set(scenario, {}).get(scenario)!)[place] = cellOf(run);
  }
  const links = new Map<string, LinkRow[]>();
  for (const row of proofs.links) (links.get(row.scenario) ?? links.set(row.scenario, []).get(row.scenario)!).push(row);
  const cases: CaseSummary[] = [];
  for (const id of ids) {
    const definition = definitions.get(id);
    const runs = (history.get(id) ?? []).map(row => toRun(row, withdrawn));
    const total = totals.get(id), failure = lastFailures.get(id);
    const lastFailure = failure ? toRun(failure, withdrawn) : null;
    const latest = runs.find(run => !run.withdrawn) ?? null;
    cases.push({ id, title: definition?.title ?? null, testPath: definition?.testPath ?? null, environment: definition?.environment ?? null,
      revision: definition?.revision ?? null, changed: definition ? { at: definition.createdAt, by: definition.createdBy } : null, links: [...new Set((links.get(id) ?? []).map(row => row.key))],
      latest, staleRevision: !!latest && !!definition && latest.scenarioRevision !== null && latest.scenarioRevision < definition.revision,
      runs: total?.runs ?? 0, failures: total?.failures ?? 0, lastFailure, ...(({ flaky, reason }) => ({ flaky, flakyReason: reason }))(flakiness(runs)), history: runs });
  }
  return { window: historyWindow, cases, placed, definitions };
}

/** One case's runs, newest first, paged by ledger sequence: `before` is the previous page's `next`. GY-5617: the list carries no run, so what the case checks, and the items that need it with their titles and criteria, are read here too, when it is opened. */
export async function runHistory(db: Queryable, id: string, params: URLSearchParams): Promise<{ purpose: string | null; links?: ProofLink[]; runs: ScenarioRun[]; next: number | null }> {
  const before = params.get('before'), limit = Number(params.get('limit') ?? 50);
  demand(before === null || /^[1-9]\d{0,17}$/.test(before), 'before must be a run sequence number', 400);
  demand(Number.isInteger(limit) && limit >= 1 && limit <= 200, 'limit must be between 1 and 200', 400);
  const rows = (await db.query('SELECT seq, document FROM scenario_runs WHERE scenario=$1 AND ($2::bigint IS NULL OR seq < $2::bigint) ORDER BY seq DESC LIMIT $3', [id, before, limit + 1])).rows;
  const withdrawn = await withdrawnEvidence(db);
  await withoutDroppedScreenshots(db, rows.slice(0, limit));
  const runs = rows.slice(0, limit).map(row => toRun({ ...row, scenario: id }, withdrawn));
  const purpose = (await db.query("SELECT document->>'purpose' AS purpose FROM scenarios WHERE id=$1 ORDER BY revision DESC LIMIT 1", [id])).rows[0]?.purpose ?? null;
  // The first page also names the items that need the case, in their own words; an older page repeats none of it.
  return { purpose, ...(before === null ? { links: await caseLinks(db, id) } : {}), runs, next: rows.length > limit ? runs.at(-1)!.seq : null };
}

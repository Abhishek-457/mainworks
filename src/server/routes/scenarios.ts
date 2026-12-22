import { caseLibrary, defineScenario, scenarioCount, recordCaseRun, scenarios, testRunScreenshotBodyLimit, trackedCases } from '../../scenarios.js';
import { computeTestCoverage } from '../../test-coverage.js';
import { runHistory } from '../../test-runs.js';
import { caseDirectory, casesAt, scenarioDefinition } from '../../e2e/case.js';
import type { Engine } from '../../engine.js';
import { gitRunnerFor } from '../../merge-writer/local-observation.js';
import { defineRoutes, parseJson, Sent } from '../routes.js';
import { gateRecordPath, readGateRecord } from '../../batch-gate.js';
import { environmentRows } from '../../app-environments.js';
import { setting } from '../../setting.js';
import { readTestRunScreenshot } from '../trial-screenshots.js';

/** The case ids with a file under e2e/cases/ on the base branch the checkout serves, or null with no checkout to read (GY-3278). */
async function mainCases(engine: Engine): Promise<Set<string> | null> {
  if (engine.gitRunner === undefined) engine.gitRunner = gitRunnerFor(setting('REPOSITORY_ROOT') ?? process.cwd());
  if (!engine.gitRunner) return null;
  const listed = await engine.gitRunner(['ls-tree', '--name-only', `refs/remotes/origin/${engine.baseBranch}`, `${caseDirectory}/`]);
  if (listed.status !== 0) return null;
  return new Set(listed.stdout.split('\n').filter(name => name.endsWith('.json')).map(name => name.slice(caseDirectory.length + 1, -'.json'.length)));
}

/** GY-5030: the case files at the tip of the base branch the checkout serves, read once per tip; none without a checkout to read. */
let cached: { commit: string; files: Awaited<ReturnType<typeof casesAt>> } | null = null;
async function libraryCases(engine: Engine) {
  if (engine.gitRunner === undefined) engine.gitRunner = gitRunnerFor(setting('REPOSITORY_ROOT') ?? process.cwd());
  const git = engine.gitRunner;
  const tip = git ? await git(['rev-parse', '--verify', '-q', `refs/remotes/origin/${engine.baseBranch}^{commit}`]) : null;
  if (!git || !tip || tip.status !== 0) return { commit: null, files: { cases: [], invalid: [] } };
  const commit = tip.stdout.trim();
  return repositoryCases(git, commit);
}

async function repositoryCases(git: NonNullable<Engine['gitRunner']>, commit: string) {
  if (cached?.commit !== commit) cached = { commit, files: await casesAt(async args => {
    const result = await git(args);
    if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
    return result.stdout;
  }, commit) };
  return cached;
}

/** Read run definitions outside the coordination transaction, using the library's file loader. */
async function runCase(engine: Engine, commit: string, id: string) {
  if (engine.gitRunner === undefined) engine.gitRunner = gitRunnerFor(setting('REPOSITORY_ROOT') ?? process.cwd());
  const git = engine.gitRunner;
  if (!git || (await git(['cat-file', '-e', `${commit}^{commit}`])).status !== 0) return undefined;
  const { files } = await repositoryCases(git, commit);
  const file = files.cases.find(entry => entry.definition.id === id);
  return file ? scenarioDefinition(file) : undefined;
}

/** The batch gate's record in the checkout the control plane serves (GY-3278 AC-3), when it gates this repository: the Main and Nightly columns. */
function servedGate(repository: string | null | undefined) {
  const record = readGateRecord(gateRecordPath(setting('REPOSITORY_ROOT') ?? process.cwd()));
  return record && record.repository?.toLowerCase() === repository?.toLowerCase() ? record : null;
}

/**
 * The versioned E2E test-case registry, and its run history (GY-162): every case with its latest
 * result, and one case's runs paged by sequence. Trusted evidence runs are written only by the
 * evidence command and the validation collector; the one run route appends an operator's
 * `mainworks e2e run` of a repository case (GY-1351) to the revision it measured. The list carries
 * no run (GY-5617): a case's runs page from tests/ID/runs when it is opened. Operator agents are
 * refused here by the route guard, as they are for the registry itself.
 */
export const scenarioRoutes = defineRoutes('scenarios', [
  { method: 'GET', path: '/api/scenarios', handle: ({ services }) => scenarios(services.engine.store, services.repository) },
  // GY-5660: the dashboard's every-minute probe reads the count, never the list.
  { method: 'GET', path: '/api/scenarios/count', handle: ({ services }) => scenarioCount(services.engine.store, services.repository) },
  { method: 'GET', path: '/api/scenarios/library', handle: async ({ services }) => { const { commit, files } = await libraryCases(services.engine); return caseLibrary(services.engine.store, services.repository, commit, files); } },
  { method: 'POST', path: '/api/scenarios', handle: async context => defineScenario(context.services.engine.store, context.actor, await parseJson(context), context.idempotencyKey(), context.services.engine.operatorAuthorizer) },
  { method: 'POST', path: /^\/api\/scenarios\/([^/]+)\/runs$/, handle: async (context, [id]) => recordCaseRun(context.services.engine.store, context.actor, decodeURIComponent(id), await parseJson(context, testRunScreenshotBodyLimit), context.services.engine.operatorAuthorizer, context.services.repository, (sha, name) => runCase(context.services.engine, sha, name)) },
  { method: 'GET', path: '/api/tests', handle: async ({ services }) => {
    const root = setting('REPOSITORY_ROOT') ?? process.cwd();
    const gate = servedGate(services.repository);
    const summary = await trackedCases(services.engine.store.pool, services.repository, await mainCases(services.engine), gate);
    // GY-3296: where the app under test runs, beside the cases: local and each declared environment.
    // GY-4771: product E2E coverage across featureMap, e2e/contract.json outcomes, and run freshness.
    return {
      ...summary,
      coverage: await computeTestCoverage(root, summary.cases),
      environments: environmentRows(root, gate?.lastOutcome ? { ...gate.lastOutcome, tip: gate.lastOutcome.tip ?? null, reason: gate.lastOutcome.reason ?? null } : null),
    };
  } },
  // GY-4732: serve PNG screenshots captured for a completed test run to any authenticated reader.
  { method: 'GET', path: /^\/api\/tests\/runs\/([^/]+)\/screenshots\/([^/]+)$/, handle: async ({ res, services }, [runId, name]) => {
    const bytes = await readTestRunScreenshot(services, decodeURIComponent(runId), decodeURIComponent(name));
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store' });
    res.end(bytes);
    return Sent;
  } },
  { method: 'GET', path: /^\/api\/tests\/([^/]+)\/runs$/, handle: ({ services, url }, [id]) => runHistory(services.engine.store.pool, decodeURIComponent(id), url.searchParams) },
]);

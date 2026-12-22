import { createHash } from 'node:crypto';
import { appendOnly, defineTable } from '../tables.js';

/** Versioned E2E test-case definitions. */
const scenarios = defineTable({
  name: 'scenarios', orderBy: 'id,revision',
  ddl: `CREATE TABLE IF NOT EXISTS scenarios (id text NOT NULL, revision int NOT NULL, document jsonb NOT NULL, PRIMARY KEY(id,revision));
${appendOnly('scenarios')}`,
});

/**
 * Each trusted run of a test case (GY-162), bound to its commit and its lane's run identity.
 * `run_key` makes a retried publish of the same run the same row; see src/model/test-cases.ts.
 */
const scenarioRuns = defineTable({
  name: 'scenario_runs', orderBy: 'seq', serial: 'seq',
  ddl: `CREATE TABLE IF NOT EXISTS scenario_runs (seq bigserial PRIMARY KEY, scenario text NOT NULL, run_key text NOT NULL UNIQUE, document jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS scenario_runs_scenario ON scenario_runs(scenario, seq DESC);
${appendOnly('scenario_runs')}`,
});

/** Where a run ran, as the Tests page's matrix places it: a merge trial's (any run but an operator's `e2e run`), else a served release's; a batch gate or UAT run has no place. */
const placeOf = (run: string) => `CASE WHEN ${run}->'run'->>'kind' <> 'e2e' THEN 'trial' WHEN ${run}->>'environment' NOT IN ('uat', 'batch-gate') THEN 'served' END`;
const failed = (run: string) => `${run}->>'result' = 'fail'`;
/**
 * GY-5439: the run index — one row per case with a run: how many, how many failed, and its newest failure, trial
 * and served run. The run ledger only grows (12,000 rows a week on the live install, each document opened four
 * times by every Tests page read), so an AFTER INSERT trigger keeps the row current at each run's insert, and the
 * Tests page reads the ledger by its indexes and this row alone. A cache, not ledger state: a backup does not
 * carry it, and a restore fills it through the trigger as it writes the ledger. The first start after its
 * definition, or after a change to it (by the digest), rebuilds it from the ledger inside the migration's own
 * transaction, which holds the ledger's insert lock from the trigger's drop to its re-creation, so no run is
 * counted twice or missed.
 */
const runIndexDdl = `CREATE TABLE IF NOT EXISTS scenario_run_index (
  scenario text PRIMARY KEY, runs int NOT NULL, failures int NOT NULL,
  last_failure_seq bigint, last_trial_seq bigint, last_served_seq bigint
);
CREATE OR REPLACE FUNCTION mainworks_index_scenario_run() RETURNS trigger LANGUAGE plpgsql AS $run_index$
BEGIN
  INSERT INTO scenario_run_index AS i(scenario, runs, failures, last_failure_seq, last_trial_seq, last_served_seq) VALUES
    (NEW.scenario, 1, CASE WHEN ${failed('NEW.document')} THEN 1 ELSE 0 END,
     CASE WHEN ${failed('NEW.document')} THEN NEW.seq END,
     CASE WHEN ${placeOf('NEW.document')} = 'trial' THEN NEW.seq END,
     CASE WHEN ${placeOf('NEW.document')} = 'served' THEN NEW.seq END)
  ON CONFLICT (scenario) DO UPDATE SET runs = i.runs + 1, failures = i.failures + EXCLUDED.failures,
    last_failure_seq = COALESCE(EXCLUDED.last_failure_seq, i.last_failure_seq), last_trial_seq = COALESCE(EXCLUDED.last_trial_seq, i.last_trial_seq),
    last_served_seq = COALESCE(EXCLUDED.last_served_seq, i.last_served_seq);
  RETURN NULL;
END $run_index$;
DROP TRIGGER IF EXISTS scenario_run_index_sync ON scenario_runs;
CREATE TRIGGER scenario_run_index_sync AFTER INSERT ON scenario_runs FOR EACH ROW EXECUTE FUNCTION mainworks_index_scenario_run();`;
/** Changes whenever the index's definition does, so the migration knows to rebuild it from the ledger. */
const runIndexDigest = `scenario-run-index sha256:${createHash('sha256').update(runIndexDdl).digest('hex')}`;
const runIndex = defineTable({
  name: 'scenario_run_index', orderBy: 'scenario', cache: true,
  ddl: `${runIndexDdl}
DO $run_index$ BEGIN
  IF obj_description('scenario_run_index'::regclass, 'pg_class') IS DISTINCT FROM '${runIndexDigest}' THEN
    TRUNCATE scenario_run_index;
    INSERT INTO scenario_run_index(scenario, runs, failures, last_failure_seq, last_trial_seq, last_served_seq)
    SELECT scenario, count(*), count(*) FILTER (WHERE ${failed('document')}),
      max(seq) FILTER (WHERE ${failed('document')}),
      max(seq) FILTER (WHERE ${placeOf('document')} = 'trial'), max(seq) FILTER (WHERE ${placeOf('document')} = 'served')
    FROM scenario_runs GROUP BY scenario;
    EXECUTE 'COMMENT ON TABLE scenario_run_index IS ''${runIndexDigest}''';
  END IF;
END $run_index$;`,
});

/**
 * GY-4732: PNG screenshots captured during completed E2E test runs, served at
 * GET /api/tests/runs/:runId/screenshots/:name and kept for the screenshot retention window.
 */
const testRunScreenshots = defineTable({
  name: 'test_run_screenshots', orderBy: 'run_id,name',
  ddl: `CREATE TABLE IF NOT EXISTS test_run_screenshots (
  run_id text NOT NULL, name text NOT NULL, bytes bytea NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(run_id, name)
);`,
});

export const scenarioTables = [scenarios, scenarioRuns, runIndex, testRunScreenshots];

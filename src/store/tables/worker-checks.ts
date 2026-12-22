import { defineTable } from '../tables.js';

/**
 * GY-5811: every check a Builder asked the loop to run (verify, a declared check or the trial check), one row each:
 * when it was requested, started and ended, the machine that ran it and its outcome. An open row is adopted
 * when the control plane starts again, so a check running or queued across a restart keeps its place and its verdict.
 */
export const workerChecks = defineTable({
  name: 'worker_checks', orderBy: 'id',
  ddl: `CREATE TABLE IF NOT EXISTS worker_checks (
  id text PRIMARY KEY, work_id text NOT NULL, job jsonb NOT NULL, identity text NOT NULL, executor text,
  requested_at timestamptz NOT NULL, started_at timestamptz, host text, ended_at timestamptz, outcome text, error text
);
CREATE INDEX IF NOT EXISTS worker_checks_work ON worker_checks(work_id, requested_at);
CREATE INDEX IF NOT EXISTS worker_checks_open ON worker_checks(requested_at) WHERE ended_at IS NULL;`,
});

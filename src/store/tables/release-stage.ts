import { defineTable } from '../tables.js';

/** GY-4901: the project's Release settings (test stage on or off, the two addresses, who may approve) and each stage's last running-version check. */
export const releaseStage = defineTable({
  name: 'release_stage', orderBy: 'id',
  ddl: `CREATE TABLE IF NOT EXISTS release_stage (
    id integer PRIMARY KEY CHECK (id = 1), settings jsonb NOT NULL, checks jsonb NOT NULL DEFAULT '{}'::jsonb, updated_at timestamptz NOT NULL DEFAULT now()
  );`,
});

/** GY-4901: every test and live pointer move and every approval, appended with who, when and why. */
export const releaseStageLog = defineTable({
  name: 'release_stage_log', orderBy: 'position', serial: 'position',
  ddl: `CREATE TABLE IF NOT EXISTS release_stage_log (
    position bigserial PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('test', 'live', 'approve')), commit text NOT NULL,
    by text NOT NULL, why text NOT NULL, at timestamptz NOT NULL DEFAULT now()
  );`,
});

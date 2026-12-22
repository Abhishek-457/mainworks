import { appendOnly, defineTable } from '../tables.js';

/**
 * GY-5034: every SRE action — the setting changed, its old and new value, why, and the flow number it
 * expects to move with that number before — appended with who and when. A later 'after' row carries the
 * number's value after; a 'switch' row is the owner turning SRE actions on or off, and the newest one applies.
 */
export const sreActionLog = defineTable({
  name: 'sre_action_log', orderBy: 'position', serial: 'position',
  ddl: `CREATE TABLE IF NOT EXISTS sre_action_log (
    position bigserial PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('action', 'after', 'switch')),
    action bigint REFERENCES sre_action_log(position), setting text, old_value text, new_value text, reason text,
    metric text, metric_before double precision, metric_after double precision,
    by text NOT NULL, at timestamptz NOT NULL DEFAULT now()
  );
${appendOnly('sre_action_log')}`,
});

import { defineTable } from '../tables.js';

/** GY-5118: each signed-in viewer's own choices, keyed by principal — how they like the Map (its theme and its view). */
export const viewerPreferences = defineTable({
  name: 'viewer_preferences', orderBy: 'principal',
  ddl: `CREATE TABLE IF NOT EXISTS viewer_preferences (
    principal text PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
  );`,
});

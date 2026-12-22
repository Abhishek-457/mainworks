import { DEFAULT_MAP_PREFERENCE } from '../../model/map-preferences.js';
import { mapPreferenceSchema } from '../../model-boundary/map-preferences.js';
import { defineRoutes, parseJson } from '../routes.js';

/**
 * GY-5118: how the signed-in viewer likes the Map — its theme and its view — kept for that viewer
 * alone, so the choice survives a reload and a new sign-in for the same person. A viewer who has not
 * chosen, and the local viewer who only reads, get the default.
 */
export const mapPreferenceRoutes = defineRoutes('map-preferences', [
  { method: 'GET', path: '/api/map-preferences', async handle({ actor, services }) {
    const row = (await services.engine.store.pool.query('SELECT data FROM viewer_preferences WHERE principal = $1', [actor.id])).rows[0];
    // A stored choice the Map no longer knows (a theme since retired) reads as no choice.
    return row ? mapPreferenceSchema.safeParse(row.data).data ?? { ...DEFAULT_MAP_PREFERENCE } : { ...DEFAULT_MAP_PREFERENCE };
  } },
  { method: 'POST', path: '/api/map-preferences', async handle(context) {
    const preference = mapPreferenceSchema.parse(await parseJson(context, 4_000));
    await context.services.engine.store.pool.query(`INSERT INTO viewer_preferences(principal, data, updated_at) VALUES ($1, $2::jsonb, now())
      ON CONFLICT (principal) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [context.actor.id, JSON.stringify(preference)]);
    return preference;
  } },
]);

import type { z } from 'zod';
import type { mapPreferenceSchema } from '../model-boundary/map-preferences.js';

/**
 * GY-5118: how a viewer likes the Map — one of the three themes of design/map and one of its two
 * views. The control plane keeps the choice for each signed-in viewer (GET and POST
 * /api/map-preferences), so it survives a reload and a new sign-in for the same person.
 */
export const MAP_THEMES = ['frontier', 'highlands', 'colony'] as const;
export type MapTheme = (typeof MAP_THEMES)[number];
export const MAP_VIEWS = ['2d', '3d'] as const;
export type MapView = (typeof MAP_VIEWS)[number];

/** A choice names both: anything else, or less, is refused (model-boundary/map-preferences.ts). */
export type MapPreference = z.infer<typeof mapPreferenceSchema>;

/** What a viewer who has not chosen sees: Frontier, in 3D. */
export const DEFAULT_MAP_PREFERENCE: MapPreference = Object.freeze({ theme: 'frontier', view: '3d' }) as MapPreference;

/**
 * GY-5349: whose choice is kept for the next visit. A session holding a token, or a tokenless browser the
 * server made the owner; a viewer's lasts the visit.
 */
export const keepsMapLook = (token: string, role: unknown) => !!token || role === 'admin';

import { z } from 'zod';
import { MAP_THEMES, MAP_VIEWS } from '../model/map-preferences.js';

/** A choice names both: anything else, or less, is refused. */
export const mapPreferenceSchema = z.object({ theme: z.enum(MAP_THEMES), view: z.enum(MAP_VIEWS) }).strict();

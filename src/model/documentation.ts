import type { z } from 'zod';
import type { repositoryConfigSchema } from '../model-boundary/documentation.js';
import { configFile } from './repository-policy.js';
/** The committed repository configuration file. */
export const repositoryConfigFile = configFile;
export type RepositoryConfig = z.infer<typeof repositoryConfigSchema>;

/** Words as `wc -w` counts them: maximal runs of non-whitespace, markup and code included. */
export const docsWords = (text: string) => text.split(/\s+/).filter(Boolean).length;

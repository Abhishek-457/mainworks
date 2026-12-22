import type { Extractor } from '../units.js';
import { compose } from './compose.js';
import { dockerfile } from './dockerfile.js';
import { drizzle } from './drizzle.js';
import { packageBin } from './package-bin.js';
import { railway } from './railway.js';
import { sql } from './sql.js';
import { systemd } from './systemd.js';

// GY-4974: deploy and storage extractors; a new ecosystem is one more file here, listed below.
export type { Extractor };
/** Every ecosystem, one file each in this directory. */
export const extractors: Extractor[] = [compose, dockerfile, railway, systemd, packageBin, sql, drizzle];

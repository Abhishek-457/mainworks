// The database the install's own server runs on, read by what runs beside the server on its host:
// the upgrade's backup (src/cli/upgrade.ts) and a product review's snapshot of the ledger
// (src/review-snapshot.ts). DATABASE_URL when set, else the install's recorded deploy settings.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { localDatabaseUrl, localPaths, readLocalEnvironment } from './local-runtime.js';
import type { InstallRecord } from './secrets.js';

export async function installDatabaseUrl(directory: string | null, install: InstallRecord | null, run: ChildRun = defaultChildRun): Promise<string | null> {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  if (!directory || !install) return null;
  if (install.provider === 'local') {
    const paths = localPaths(directory);
    const recorded = (await readLocalEnvironment(paths))?.DATABASE_URL;
    if (recorded) return recorded;
    const [password, port] = await Promise.all([readFile(paths.passwordFile, 'utf8'), readFile(paths.portFile, 'utf8')]);
    return localDatabaseUrl(password.trim(), Number(port.trim()));
  }
  const compose = join(directory, 'compose');
  const line = (await readFile(join(compose, 'server.env'), 'utf8')).split('\n').find(entry => entry.startsWith('DATABASE_URL='));
  if (!line) return null;
  const container = String(await run('docker', ['compose', 'ps', '--quiet', 'db'], { cwd: compose })).trim();
  const address = String(await run('docker', ['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', container])).trim().split(' ')[0];
  const url = new URL(line.slice('DATABASE_URL='.length));
  url.hostname = address;
  return url.href;
}

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Claude accounts that each sign in at their own home under `root` (GY-5128). Two accounts naming no
 * home share the runtime's default one (GY-5004), so they are one login: one account's limit holds
 * both, and the test would read the host's real ~/.claude.
 */
export async function claudeAccountsWithOwnHomes(root: string, host: string, names: readonly string[], home = (name: string) => join(root, name)) {
  for (const name of new Set(names.map(home))) {
    await mkdir(name, { recursive: true });
    await writeFile(join(name, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `token-${name}`, refreshToken: 'r', expiresAt: Date.now() + 86_400_000 } }));
  }
  return names.map(name => ({ name, runtime: 'claude', model: 'opus', credential: { host, home: home(name) } }));
}

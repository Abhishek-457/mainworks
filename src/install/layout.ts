// GY-3711: The layout names are chosen once, at install, from what exists: an
// install that already has the legacy layout keeps it unchanged; a fresh one takes the Mainworks
// names. Every reader asks these helpers, which only look at what the install created.
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { legacyName } from "../../bin/legacy-names.mjs";
import { setting } from '../setting.js';

/** A checkout's own state directory: `.mainworks` once a fresh install chose it, else the existing state directory. */
export function stateDirectory(root: string) {
  const fresh = resolve(root, '.mainworks');
  const old = resolve(root, `.${legacyName}`);
  return existsSync(fresh) || !existsSync(old) ? fresh : old;
}
/** The default config home: `~/.config/mainworks` once a fresh install chose it, else the existing config home. */
export function defaultConfigHome(home = homedir()) {
  const fresh = resolve(home, '.config', 'mainworks');
  const old = resolve(home, '.config', legacyName);
  return existsSync(fresh) || !existsSync(old) ? fresh : old;
}
/**
 * If `configDir` is `<home>/.config/mainworks` or the existing config home, returns both
 * standard config homes under that `.config`; null for a custom config home outside that pair.
 */
export function standardConfigPair(configDir: string): { mainworks: string; legacy: string } | null {
  const resolved = resolve(configDir), name = basename(resolved), dotConfig = dirname(resolved);
  if ((name !== 'mainworks' && name !== legacyName) || basename(dotConfig) !== '.config') return null;
  return { mainworks: join(dotConfig, 'mainworks'), legacy: join(dotConfig, legacyName) };
}
/**
 * The one install-directory lookup (GY-4135): under an explicit config home when given (or
 * `MAINWORKS_CONFIG_HOME` or its legacy equivalent), else under `~/.config/mainworks/<installId>`
 * or the existing config home, whichever holds the install — preferring the host's
 * `defaultConfigHome(home)` when both or neither exist.
 */
export function resolveInstallDirectory(installId: string, options: { configHome?: string; home?: string } = {}): string {
  const explicit = options.configHome ?? (options.home === undefined ? setting('CONFIG_HOME') : undefined);
  if (explicit) return resolve(explicit, installId);
  const home = options.home ?? homedir();
  const preferred = defaultConfigHome(home);
  const other = basename(preferred) === 'mainworks' ? resolve(home, '.config', legacyName) : resolve(home, '.config', 'mainworks');
  if (existsSync(resolve(preferred, installId))) return resolve(preferred, installId);
  if (existsSync(resolve(other, installId))) return resolve(other, installId);
  return resolve(preferred, installId);
}
export type UnitPrefix = 'mainworks' | typeof legacyName;
/** The prefix of the units the install at ROOT names: `mainworks-*` for a fresh install, the existing prefix otherwise. */
export const unitPrefix = (root: string): UnitPrefix => basename(stateDirectory(root)) === '.mainworks' ? 'mainworks' : legacyName;
/** The prefix of host units named by install id alone (the local provider's server), from the config home the install chose. */
export const configUnitPrefix = (home = homedir(), configHome?: string): UnitPrefix => {
  const explicit = configHome ?? setting('CONFIG_HOME');
  if (explicit) return standardConfigPair(explicit) && basename(resolve(explicit)) === legacyName ? legacyName : 'mainworks';
  return basename(defaultConfigHome(home)) === 'mainworks' ? 'mainworks' : legacyName;
};

/**
 * The one install-time choice: a checkout with no existing state directory gets `.mainworks`, and a home with no
 * existing config home gets `~/.config/mainworks` (unless a config home is set). Nothing is moved, and an install
 * laid out under the former name is left as it is: install runs on a build before its health check, so its old-named
 * directories wait for migrateOldNames (GY-5239), which moves them once the new build serves.
 */
export function chooseInstallLayout(root: string | null, home = homedir()) {
  if (root && !existsSync(resolve(root, `.${legacyName}`))) mkdirSync(resolve(root, '.mainworks'), { recursive: true, mode: 0o700 });
  if (!setting('CONFIG_HOME') && !existsSync(resolve(home, '.config', legacyName))) mkdirSync(resolve(home, '.config', 'mainworks'), { recursive: true, mode: 0o700 });
}

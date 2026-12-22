import { execFileSync } from 'node:child_process';
import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';

/** A regular file this process may execute: a folder passes X_OK but cannot be run (GY-5245). */
const executable = (path: string) => { try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; } };

/** Where `program` resolves on `path`, as the shell would find it; null when it is not there. */
export function onSearchPath(program: string, path = process.env.PATH ?? '') {
  if (isAbsolute(program)) return executable(program) ? program : null;
  for (const directory of path.split(delimiter)) if (directory && executable(join(directory, program))) return join(directory, program);
  return null;
}

/** `path` with its folder's symlinks resolved, so mise's `latest` names the version folder it points to (GY-5260). */
const realFolder = (path: string) => { try { return join(realpathSync(dirname(path)), basename(path)); } catch { return path; } };

/** A mise shim: anything in mise's `shims` directory, or a link to mise itself (GY-3090). */
export const isMiseShim = (found: string) => {
  if (basename(dirname(found)) === 'shims') return true;
  try { return basename(realpathSync(found)) === 'mise'; } catch { return false; }
};

/**
 * The installed binary a launch of `program` runs (GY-3236). A mise shim fails "No version is set
 * for shim" wherever the launch environment carries no mise config — MISE_NO_CONFIG, another
 * working directory, a confined home — so a shim is resolved to the real install: `mise which`
 * when it answers, otherwise the newest version under mise's installs directory beside the shim.
 * The install is named by its real folder, never through a `latest` symlink (GY-5260).
 * Anything else, or a shim with no install found, launches as named.
 */
export function realRuntimeBinary(program: string, environment: NodeJS.ProcessEnv = process.env): string {
  const found = onSearchPath(program, environment.PATH);
  if (!found || !isMiseShim(found)) return program;
  try {
    const which = execFileSync('mise', ['which', program], { encoding: 'utf8', env: environment, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim().split('\n')[0];
    if (which && !isMiseShim(which) && executable(which)) return realFolder(which);
  } catch { /* no configured version here: read the installs directory */ }
  const data = basename(dirname(found)) === 'shims' ? dirname(dirname(found)) : environment.MISE_DATA_DIR ?? join(environment.XDG_DATA_HOME ?? join(environment.HOME ?? '', '.local/share'), 'mise');
  const installs = join(data, 'installs');
  const list = (directory: string) => { try { return readdirSync(directory); } catch { return []; } };
  const candidates: { version: string; path: string }[] = [];
  for (const tool of list(installs)) for (const version of list(join(installs, tool))) {
    // pi 1.8.0 installs as <version>/pi/pi (GY-5245).
    for (const path of [join(installs, tool, version, 'bin', program), join(installs, tool, version, program), join(installs, tool, version, program, program)]) if (executable(path)) candidates.push({ version, path });
  }
  const newest = candidates.sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true })).at(-1)?.path;
  return newest ? realFolder(newest) : program;
}

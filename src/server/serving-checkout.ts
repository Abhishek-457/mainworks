import { resolve } from 'node:path';
import { repositoryToplevel } from '../deploy-watch.js';
import { setting } from '../setting.js';
import type { Engine } from '../engine.js';
import { gitRunnerFor } from '../merge-writer/local-observation.js';

/**
 * The checkout this process serves from — MAINWORKS_REPOSITORY_ROOT, else its own working directory's
 * git toplevel — with a git runner and a reader that throws on a failed command, for every read of what serves.
 * GY-5113: a leaf of its own, so a reader outside the status routes' import cycle (an ask, the Map) reads what serves too.
 */
export function servingCheckout(engine: Engine) {
  const runner = engine.gitRunner === undefined ? engine.gitRunner = gitRunnerFor(setting('REPOSITORY_ROOT') ?? process.cwd()) : engine.gitRunner;
  const servingRoot = setting('REPOSITORY_ROOT')?.trim() ? resolve(setting('REPOSITORY_ROOT')!) : runner ? repositoryToplevel(process.cwd()) : null;
  const read = runner ? async (args: readonly string[]) => { const result = await runner(args); if (result.status !== 0) throw new Error(result.stderr); return result.stdout; } : null;
  return { runner, servingRoot, read };
}

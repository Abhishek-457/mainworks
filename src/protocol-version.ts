import { execFileSync } from 'node:child_process';
import { setting } from './setting.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { managedBlockConfined } from './master/profiles.js';

/**
 * The master-merge exchange contract: the shape of the merge request the CLI's merge step
 * sends and the reply it reads. Bump it whenever the exchange changes, so a CLI ahead of its
 * server reports the skew as skew instead of a refusal of a request shape the server predates.
 *
 *   1 — the original merge-verify reply (executionId, sha, verifiedAt, providerDelayMs)
 *   2 — merge-verify carries the bounded GitHub/repository clockOffset and the broker
 *       commits through merge-commit (GY-4)
 *   3 — GitHub executes merges (GY-258): merge-acquire takes `enqueue: true` and records a
 *       request that GitHub merge the candidate; merge-verify, merge-commit and merge-cancel
 *       are gone, and no execution or clock offset is issued
 *
 * Since GY-1235 GitHub merges on every passing gate and merge-acquire is gone too: no CLI sends a
 * merge request, so there is no exchange left to skew and the version stays 3.
 *
 * A server that reports no protocol at all predates the exchange and is version 1.
 */
export const MERGE_PROTOCOL = 3;

/** How the running build identifies itself: the source commit it was built from, when the deployment says. */
export interface BuildIdentity { commit: string | null; protocol: number; source: 'MAINWORKS_BUILD_SHA' | 'RAILWAY_GIT_COMMIT_SHA' | 'SOURCE_COMMIT' | 'MAINWORKS_BUILD_REVISION' | null }
const commitPattern = /^[0-9a-f]{40}$/i;
/**
 * The deployed commit, read from the environment the deployment provides. Railway injects
 * RAILWAY_GIT_COMMIT_SHA into every service it builds from GitHub; other hosts set
 * MAINWORKS_BUILD_SHA from their build step; else the revision the image itself was stamped with
 * (MAINWORKS_BUILD_REVISION), so a Compose-built server reports its commit (GY-1977). Unknown stays
 * unknown rather than guessed.
 */
export function buildIdentity(env: Record<string, string | undefined> = process.env): BuildIdentity {
  for (const source of ['MAINWORKS_BUILD_SHA', 'RAILWAY_GIT_COMMIT_SHA', 'SOURCE_COMMIT', 'MAINWORKS_BUILD_REVISION'] as const) {
    const value = (source.startsWith('MAINWORKS_') ? setting(source, env) : env[source])?.trim();
    if (value && commitPattern.test(value)) return { commit: value.toLowerCase(), protocol: MERGE_PROTOCOL, source };
  }
  return { commit: null, protocol: MERGE_PROTOCOL, source: null };
}

type SyncRun = (command: string, args: string[]) => string;
const syncRun: SyncRun = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
/** The commit the CLI itself runs from: the checkout that holds this source file. */
export function cliCommit(root: string, run: SyncRun = syncRun): string | null {
  try { const value = run('git', ['-C', root, 'rev-parse', 'HEAD']).trim(); return commitPattern.test(value) ? value.toLowerCase() : null; }
  catch { return null; }
}
/** Whether `root`'s tracked files differ from its HEAD; null when git cannot say. */
function trackedFilesDiffer(root: string, run: SyncRun): boolean | null {
  try {
    const changed = run('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no']).split('\n').filter(line => line.trim().length > 3);
    return changed.some(line => line.slice(3).trim() !== 'AGENTS.md')
      || (changed.length > 0 && !managedBlockConfined(run('git', ['-C', root, 'show', 'HEAD:AGENTS.md']), readFileSync(join(root, 'AGENTS.md'), 'utf8')));
  } catch { return null; }
}

/**
 * The release a process loads from `root`: the commit, and whether tracked files differ from it (a dirty checkout
 * runs code no commit names), read the first time `dirty` is asked and then held. The commit is one `rev-parse`; the
 * status walks every tracked file of `root`, which a loop owes once at its startup and never for constructing its
 * effects (GY-4830). AGENTS.md differing only inside its managed block is Mainworks's own writing, never loaded
 * code, so it is not dirty (GY-3271).
 */
export function readRelease(root: string, run: SyncRun = syncRun): { commit: string | null; dirty: boolean | null } {
  const commit = cliCommit(root, run);
  if (!commit) return { commit: null, dirty: null };
  let dirty: boolean | null | undefined;
  return { commit, get dirty() { if (dirty === undefined) dirty = trackedFilesDiffer(root, run); return dirty; } };
}

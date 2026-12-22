// Concern: the maintenance lock a killed `git maintenance` leaves behind (GY-5709), which silently stops every later auto-gc of the object store.
import { readdir, readFile, readlink, realpath, stat, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { PrepareRun } from './worktrees.js';

/** How old a maintenance lock must be before a dead process is assumed to have left it: a repack of a large object store on a loaded host can take this long. */
const staleAfterMs = 60 * 60_000;

/** Whether a live git maintenance or gc runs in `roots` (the checkout or its Git directory): such a process may hold the lock. */
async function maintenanceRunning(roots: string[]): Promise<boolean> {
  for (const pid of (await readdir('/proc')).filter(name => /^\d+$/.test(name))) {
    const argv = await readFile(`/proc/${pid}/cmdline`, 'utf8').then(text => text.split('\0'), () => []);
    if (!/(^|\/)git(-|$)/.test(argv[0] ?? '') || !argv.some(arg => arg === 'maintenance' || arg === 'gc')) continue;
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => null);
    if (cwd === null || roots.some(root => cwd === root || cwd.startsWith(`${root}/`))) return true;
  }
  return false;
}

/**
 * Remove `objects/maintenance.lock` from the Git directory `root` shares when it is older than
 * `staleAfterMs` and no git maintenance or gc runs there. Git's auto-maintenance after a fetch skips
 * quietly while the lock exists, so a lock a killed maintenance left stops every later repack:
 * on this host the object store grew to 14,847 packs and each git read took seconds. Anything
 * that cannot be read is left alone.
 */
export async function clearStaleMaintenanceLock(run: PrepareRun, root: string, env?: NodeJS.ProcessEnv): Promise<void> {
  try {
    const common = String(await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, env })).trim();
    const lock = resolve(root, common, 'objects', 'maintenance.lock');
    const info = await stat(lock).catch(() => null);
    if (!info?.isFile() || Date.now() - info.mtimeMs <= staleAfterMs || await maintenanceRunning([await realpath(root), await realpath(resolve(root, common))])) return;
    await unlink(lock);
  } catch { /* left alone: the next fetch tries again */ }
}

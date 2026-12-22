// Concern: the index lock a killed Git process leaves behind (GY-4840), which refuses every later index write in its worktree.
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { ChildRun } from '../child-runner.js';

/** How old an index lock must be before a dead process is assumed to have left it: Git holds one for as long as a checkout, merge or rebase of a worktree takes. */
const staleAfterMs = 5 * 60_000;

/**
 * Whether a live Git process has `worktree` open, or the Git directory `gitDir` its index lock
 * sits in: its working directory, or any file it holds, is inside either. Git started with `-C` or
 * `--git-dir` can sit outside the worktree, so its descriptors are read as well.
 */
async function gitHasWorktreeOpen(worktree: string, gitDir: string): Promise<boolean> {
  const inside = (path: string) => [worktree, gitDir].some(root => path === root || path.startsWith(`${root}/`));
  for (const pid of (await readdir('/proc')).filter(name => /^\d+$/.test(name))) {
    try {
      const base = `/proc/${pid}`;
      if (!/^git(-|$)/.test((await readFile(`${base}/comm`, 'utf8')).trim())) continue;
      if (inside(await readlink(`${base}/cwd`))) return true;
      for (const fd of await readdir(`${base}/fd`)) {
        try { if (inside(await readlink(`${base}/fd/${fd}`))) return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
    } catch (error) {
      // A process can exit mid-scan. Anything else cannot be read for what it holds, so the caller leaves the lock alone.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return false;
}

/**
 * Remove the index lock a killed Git process left in `worktree`, so a reservation is not refused
 * on it at every dispatch: only a file older than `staleAfterMs` that no live Git process holds
 * the worktree for. A fresh or live lock stays for Git to refuse by name, and so does one that
 * cannot be read: a host without /proc, or a process this user may not inspect.
 */
export async function clearStaleIndexLock(run: ChildRun, worktree: string): Promise<void> {
  try {
    if (!existsSync(worktree)) return;
    // Git names real paths; the scan reads real paths too.
    const real = await realpath(worktree);
    const lock = resolve(real, String(await run('git', ['-C', real, 'rev-parse', '--git-path', 'index.lock'])).trim());
    const info = await lstat(lock).catch(() => null);
    if (!info?.isFile() || Date.now() - info.mtimeMs <= staleAfterMs || await gitHasWorktreeOpen(real, dirname(lock))) return;
    await unlink(lock);
  } catch { /* left alone: Git's own refusal follows */ }
}

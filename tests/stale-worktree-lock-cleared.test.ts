import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultChildRun } from '../src/child-runner.js';
import { loadMasterConfig, saveWorkerProfile } from '../src/master/config.js';
import { prepareWorkerLaunch } from '../src/master/dispatch.js';
import { setupDispatchMaster } from './helpers/dispatch-fixture.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4840: a killed Git process leaves its index lock behind, and the reservation refused on it at
// every dispatch (12-04: GY-4771 and GY-4782, sixteen times each) until a person deleted the file.
// The real dispatcher, launcher and git run against a control plane that records what the worktree
// command posts. Every lock is Git's own: `update-index` takes index.lock and holds it while it
// waits for input nobody writes, and a kill leaves it there.

/** Git holding `worktree`'s index lock until its input ends; with `gitDir` it runs from outside the worktree and locks that index from there. */
async function holding(root: string, worktree: string, gitDir?: string) {
  const child = spawn('git', [...(gitDir ? ['--git-dir', gitDir] : []), 'update-index', '--index-info'], { cwd: gitDir ? root : worktree, stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = once(child, 'exit');
  const lock = git(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock');
  for (let n = 0; n < 1_000 && !existsSync(lock); n++) await delay(10);
  assert.ok(existsSync(lock), 'Git took its index lock');
  return { child, ended, lock };
}
/** What time does to a lock a killed process left: older than the stale bound. */
async function aged(lock: string) { const past = new Date(Date.now() - 10 * 60_000); await utimes(lock, past, past); }

test('integration:stale-worktree-lock-cleared — a dispatch removes an index lock a killed Git process left in the worktree it reserves or in one still holding the branch, and prepares the worktree on that dispatch; a fresh lock, or one a live Git process holds, stays and the dispatch fails quoting git', async () => {
  const { root, head: main } = await gitRepo({ label: 'stale-worktree-lock', files: { 'source.txt': 'base\n' } });
  git(root, 'remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const sessions = join(root, '.mainworks', 'worktrees'), items = new Map<string, ReturnType<typeof workFixture>>(), writes: { path: string; body: any }[] = [];
  // The control plane the launcher talks to: each item by key, and every write with its body.
  const plane = await listen(async (request, response) => {
    const key = /^\/api\/work\/(?:id-)?(GY-\d+)(?:\/|$)/.exec(request.url ?? '')?.at(1);
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/status') return response.end(JSON.stringify({ actor: { id: 'worker-a', role: 'worker' }, repository: 'owner/project', now: new Date().toISOString() }));
    if (request.method === 'POST') { let text = ''; for await (const chunk of request) text += chunk; writes.push({ path: request.url!, body: JSON.parse(text) }); }
    response.end(JSON.stringify(key ? items.get(key) : {}));
  });
  try {
    const credential = await setupDispatchMaster(root, await temporaryDirectory('stale-worktree-lock-credentials'), plane.url);
    await saveWorkerProfile(root, { name: 'launch', principal: 'worker-a', agentName: 'eng-a', mode: 'launch', kind: 'codex', credentialFile: credential }, async () => ({ actor: { id: 'worker-a', role: 'worker' } }));
    const host = (await loadMasterConfig(root)).hostId;
    /** One dispatch of `key`, its claim answered as `epoch`: the real launcher runs the worktree command against the control plane, which serves the item as that claim leaves it. */
    const dispatch = (key: string, epoch: number) => {
      items.set(key, { ...items.get(key)!, epoch, lease: { owner: 'worker-a', epoch, expiresAt: new Date(Date.now() + 600_000).toISOString() } });
      const unclaimed: number[] = [];
      const prepared = prepareWorkerLaunch(root, key, 'launch', (command, args, options) => {
        if (command === 'git') return args[0] === 'rev-parse' ? `${main}\n` : '';
        if (args[1] === 'claim') return JSON.stringify({ key, epoch, lease: { owner: 'worker-a' } });
        if (args[1] === 'unclaim') { unclaimed.push(epoch); return '{}'; }
        return defaultChildRun(command, args, { cwd: options?.cwd, env: options?.env });
      });
      return { prepared, unclaimed };
    };
    /** What the worktree command posted for `key` under `name`. */
    const posted = (key: string, name: string) => writes.filter(write => write.path === `/api/work/id-${key}/${name}`);
    /** A session worktree of `key` on the branch its first attempt took, holding a commit of its own. */
    const attempt = async (key: string, epoch: number) => {
      const path = join(sessions, `${key}-${epoch}`), branch = `mainworks/${key.toLowerCase()}-${epoch}`;
      git(root, 'worktree', 'add', '-q', '-b', branch, path, 'main');
      await writeFile(join(path, 'source.txt'), 'worker commit\n'); git(path, 'commit', '-qam', 'worker change');
      return { path, branch, head: git(path, 'rev-parse', 'HEAD') };
    };
    /** The uncommitted change a session left behind when it was stopped. */
    const unfinished = (path: string) => writeFile(join(path, 'source.txt'), 'unfinished change\n');
    /**
     * A rework of `key`: its next attempt keeps the submitted branch and returns to the workspace
     * recorded for it — the one that submitted, or a later one whose directory is gone while the
     * older worktree still holds the branch.
     */
    const rework = (key: string, held: Awaited<ReturnType<typeof attempt>>, recorded = held.path) =>
      workFixture({ key, submission: { epoch: 5, pr: 3 }, candidate: { sha: held.head, baseSha: main, pr: 3, branch: held.branch, author: 'worker-a' },
        workspaces: [{ host, path: recorded, branch: held.branch, epoch: 5, owner: 'worker-a' }] });
    /** The lock a killed Git process left behind, already older than the stale bound. */
    const stale = async (worktree: string) => { const held = await holding(root, worktree); held.child.kill('SIGKILL'); await held.ended; await aged(held.lock); return held.lock; };

    // The incident: a rework is dispatched back into the worktree its submitted attempt left, Git's stale lock beside unfinished work.
    const rerun = await attempt('GY-48401', 1);
    await unfinished(rerun.path);
    items.set('GY-48401', rework('GY-48401', rerun));
    const lock = await stale(rerun.path);
    const first = dispatch('GY-48401', 7), worker = await first.prepared;
    assert.deepEqual([worker.epoch, worker.path, worker.branch, first.unclaimed], [7, rerun.path, rerun.branch, []], 'the worktree is prepared on this dispatch');
    assert.equal(existsSync(lock), false, 'the stale lock is removed');
    assert.deepEqual([git(rerun.path, 'symbolic-ref', '--short', 'HEAD'), git(rerun.path, 'rev-parse', 'HEAD'), git(rerun.path, 'status', '--porcelain')], [rerun.branch, rerun.head, ''], 'the worktree is on the branch at the submitted head, clean');
    assert.match(posted('GY-48401', 'workspace')[0].body.preserved.diff, /unfinished change/, 'the unfinished change is recorded with the reservation');
    assert.equal(posted('GY-48401', 'release').length, 0, 'nothing failed');

    // The rework's recorded worktree is gone and an older one still holds the branch, with the stale lock: the older one is detached and the recorded one created.
    const older = await attempt('GY-48402', 1), gone = join(sessions, 'GY-48402-5');
    await unfinished(older.path);
    items.set('GY-48402', rework('GY-48402', older, gone));
    const olderLock = await stale(older.path), second = await dispatch('GY-48402', 7).prepared;
    assert.deepEqual([second.path, existsSync(olderLock), git(gone, 'rev-parse', 'HEAD')], [gone, false, older.head], 'the worktree is prepared on this dispatch, at the submitted head');
    assert.deepEqual([git(gone, 'symbolic-ref', '--short', 'HEAD'), git(older.path, 'rev-parse', '--abbrev-ref', 'HEAD'), git(older.path, 'status', '--porcelain')], [older.branch, 'HEAD', 'M source.txt'], 'the new worktree is on the branch; the older one is detached and keeps what it held');
    assert.match(posted('GY-48402', 'workspace')[0].body.preserved.diff, /unfinished change/, 'the unfinished change is recorded with the reservation');
    assert.equal(posted('GY-48402', 'release').length, 0, 'nothing failed');

    // The older worktree is stopped inside git am, which holds the branch with HEAD attached (GY-1078): the reclaim aborts it, so the lock must be gone first.
    git(root, 'checkout', '-q', '-b', 'patch-source'); await writeFile(join(root, 'source.txt'), 'patched\n'); git(root, 'commit', '-qam', 'patched');
    const patch = join(root, 'change.patch'); await writeFile(patch, git(root, 'format-patch', '-1', '--stdout') + '\n');
    git(root, 'checkout', '-q', 'main');
    const stuck = await attempt('GY-48403', 1);
    assert.throws(() => git(stuck.path, 'am', patch), 'the patch no longer applies, so git am stops in the worktree');
    items.set('GY-48403', rework('GY-48403', stuck, join(sessions, 'GY-48403-5')));
    const stuckLock = await stale(stuck.path), third = await dispatch('GY-48403', 7).prepared;
    assert.deepEqual(third.reclaimed, [`${stuck.path}: aborted the am, kept its tip ${stuck.head.slice(0, 12)} as refs/mainworks/reclaimed/GY-48403-1 and removed the worktree`]);
    assert.deepEqual([existsSync(stuck.path), existsSync(stuckLock), git(third.path, 'symbolic-ref', '--short', 'HEAD')], [false, false, stuck.branch], 'the stuck worktree is gone with its lock, and the recorded one is back on the branch');
    assert.equal(posted('GY-48403', 'release').length, 0, 'nothing failed');

    // A fresh lock, and one a live Git process holds — from the worktree, or from outside it — stay: the dispatch fails quoting git and releases the claim, and the next dispatch prepares the worktree once the lock is stale or gone.
    for (const [i, mode] of ['fresh', 'live', 'live-outside'].entries()) {
      const key = `GY-${48404 + i}`, claimed = await attempt(key, 1);
      await unfinished(claimed.path);
      items.set(key, rework(key, claimed));
      const held = await holding(root, claimed.path, mode === 'live-outside' ? git(claimed.path, 'rev-parse', '--absolute-git-dir') : undefined);
      if (mode === 'fresh') { held.child.kill('SIGKILL'); await held.ended; }
      else await aged(held.lock); // Age alone must not permit removing a live Git process's lock.
      try {
        const refused = dispatch(key, 7), failure = await refused.prepared.then(() => null, (error: Error) => error);
        assert.match(failure!.message, new RegExp(`^Worker launch failed: the worktree for ${key} epoch 7 could not be created \\(CLI [^)]*bin/mainworks\\.mjs\\): Git worktree creation failed while reserving ${claimed.branch} or releasing an earlier attempt's hold on it: [\\s\\S]*fatal: Unable to create '[^']*index\\.lock': File exists`), `${mode}: the dispatch fails with git's own refusal`);
        assert.deepEqual([existsSync(held.lock), held.child.exitCode === null && held.child.signalCode === null, refused.unclaimed], [true, mode !== 'fresh', [7]], `${mode}: the lock and the process holding it are left alone, and the claim is released`);
        assert.deepEqual([git(claimed.path, 'symbolic-ref', '--short', 'HEAD'), git(claimed.path, 'status', '--porcelain')], [claimed.branch, 'M source.txt'], `${mode}: the worktree is as it was`);
        assert.deepEqual(posted(key, 'release').map(write => [write.body.epoch, /fatal: Unable to create '[^']*index\.lock': File exists/.test(write.body.failure.message)]), [[7, true]], `${mode}: the failure release quotes git`);
      } finally {
        // Then the lock goes the way real ones do: a killed process's ages past the bound; a live one ends and Git takes its lock with it.
        if (mode === 'fresh') await aged(held.lock); else { held.child.stdin.end(); await held.ended; }
      }
      const next = await dispatch(key, 8).prepared;
      assert.deepEqual([next.epoch, next.path, existsSync(held.lock)], [8, claimed.path, false], `${mode}: the next dispatch prepares the worktree with no lock left`);
    }
  } finally { await plane.close(); }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workerCommand } from '../src/master/dispatch.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { until } from './helpers/until.js';

/**
 * GY-5709: the batch gate failed browser-tests/map-hover-card-mainworks.spec.ts at load 110.9 on 24 cores: sign-in stayed on
 * "Verifying connection…" past its 30 s wait, because every git read behind the dashboard's first read took seconds. The
 * shared object store had grown to 14,847 packs, as nothing had repacked it since 2026-09-26: a git maintenance killed that day
 * left objects/maintenance.lock behind, and every `git maintenance run --auto` after a fetch saw the lock and exited silently.
 * The loop's base fetch now clears a maintenance lock no live git maintenance holds, so git's own auto-gc runs again.
 */
// Imported at run time, so the same file run against the base fails by assertion rather than at load.
const { cycleBaseTip } = await import('../src/master/worktrees.js');

const packs = (root: string) => readdirSync(join(root, '.git', 'objects', 'pack')).filter(name => name.endsWith('.pack')).length;

test('unit:test-browser-tests-map-hover-card-mainworks-spec-ts-pinned — the loop\'s base fetch clears a maintenance lock a dead git left, so auto-gc repacks the object store', async () => {
  const checkout = await gitRepo({ label: 'gy-5709-stale-maintenance', files: { 'README.md': 'base\n' }, origin: true });
  // The setup's own commits start no detached maintenance that could hold, or later remove, the lock below.
  git(checkout.root, 'config', 'maintenance.auto', 'false');
  for (let i = 0; i < 5; i++) {
    writeFileSync(join(checkout.root, `file-${i}.txt`), `${i}\n`);
    git(checkout.root, 'add', '.');
    git(checkout.root, 'commit', '-q', '-m', `pack ${i}`);
    execFileSync('git', ['-C', checkout.root, 'pack-objects', '-q', '--revs', join(checkout.root, '.git', 'objects', 'pack', 'pack')], { input: 'HEAD\n^HEAD~1\n' });
  }
  git(checkout.root, 'config', '--unset', 'maintenance.auto');
  git(checkout.root, 'config', 'gc.autoPackLimit', '3');
  assert.ok(packs(checkout.root) > 3, 'the object store starts with more packs than gc.autoPackLimit');
  const lock = join(checkout.root, '.git', 'objects', 'maintenance.lock');

  // A lock taken a moment ago may belong to a maintenance still running: it stays, and git skips maintenance.
  writeFileSync(lock, '', { flag: 'wx' });
  await cycleBaseTip(checkout.root, 'main', undefined, workerCommand);
  assert.ok(existsSync(lock), 'a fresh maintenance lock is left alone');

  // The lock a maintenance killed two days ago left: the fetch clears it and git's auto-gc repacks.
  const twoDaysAgo = (Date.now() - 2 * 86_400_000) / 1000;
  utimesSync(lock, twoDaysAgo, twoDaysAgo);
  await cycleBaseTip(checkout.root, 'main', undefined, workerCommand);
  await until(() => packs(checkout.root) <= 1 && !existsSync(lock), 'auto-gc after the base fetch repacks the object store into one pack', 30_000, 100);
});

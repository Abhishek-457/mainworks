import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { pruneImages } from '../src/cli/upgrade.js';
import { deployRecordPath, readDeployRecord, watchMain } from '../src/deploy-watch.js';
import { gitDeployPorts } from './helpers/deploy-ports.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-5162: per-commit warm test images (about 6 GB each) filled the disk on 12-07 and every deploy failed.
// After a deploy serves healthy, its prune removes warm and leftover warm-check images for commits older than
// the served one, and stopped trial containers; the served commit's image and the newest image stay.

test('unit:deploy-removes-superseded-warm-images — a healthy deploy removes warm images of older commits, warm-check leftovers and stopped trial containers, keeping the served commit\'s and the newest', async () => {
  const base = await temporaryDirectory('deploy-warm');
  const pusher = join(base, 'pusher'), checkout = join(base, 'checkout'), origin = (await gitRepo({ root: pusher, label: 'deploy-warm', origin: true })).origin;
  const commit = async (name: string) => { await writeFile(join(pusher, 'release.txt'), name); git(pusher, 'add', '.'); git(pusher, 'commit', '-q', '-m', name); git(pusher, 'push', '-q', 'origin', 'HEAD:main'); return git(pusher, 'rev-parse', 'HEAD'); };
  const older = await commit('O'), previous = await commit('A'), served = await commit('B'), newer = await commit('C');
  git(base, 'clone', '-q', origin, checkout);
  git(checkout, 'checkout', '-q', '--detach', previous);

  const tag = (sha: string) => `aaaaaaaaaaaa-bbbbbbbbbbbb-${sha.slice(0, 12)}`;
  const otherRepository = tag('fedcba987654'), lockfileOnly = 'aaaaaaaaaaaa-bbbbbbbbbbbb';
  const warm = new Map<string, string>([
    [tag(older), '2026-12-07 01:00:00 +0000 UTC'],
    [tag(previous), '2026-12-07 02:00:00 +0000 UTC'],
    [tag(served), '2026-12-07 03:00:00 +0000 UTC'],
    [otherRepository, '2026-12-07 03:30:00 +0000 UTC'],
    [lockfileOnly, '2026-12-06 03:30:00 +0000 UTC'],
    [tag(newer), '2026-12-07 04:00:00 +0000 UTC'],
  ]);
  const checks = new Set(['0123456789ab']), stopped = new Set(['mainworks-trial-dead1']), local = new Set<string>();
  const removed: string[] = [];
  const docker: ChildRun = async (command, args, options) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    assert.equal(command, 'docker');
    const words = args.join(' ');
    if (words.startsWith('image ls mainworks-local')) return [...local].join('\n');
    if (words.startsWith('image ls mainworks-warm-check')) return [...checks].join('\n');
    if (words.startsWith('image ls mainworks-warm')) return [...warm.keys()].join('\n');
    if (words.startsWith('ps --all')) return [...stopped].join('\n');
    if (args[0] === 'rm') { removed.push(`container ${args.at(-1)}`); stopped.delete(args.at(-1)!); return ''; }
    if (args[0] === 'image' && args[1] === 'rm') {
      const [repository, name] = args[2]!.split(':') as [string, string];
      removed.push(args[2]!);
      if (repository === 'mainworks-warm') warm.delete(name); else if (repository === 'mainworks-warm-check') checks.delete(name); else local.delete(name);
      return '';
    }
    throw new Error(`unexpected docker ${words}`);
  };

  const ports = gitDeployPorts(checkout, {
    fetch: async () => served,
    prune: keep => pruneImages(docker, keep, () => {}, checkout),
  });
  const file = deployRecordPath(await temporaryDirectory('deploy-warm-record'));

  await watchMain(file, ports, { intervalMs: 1000, once: true, log: () => {} });
  assert.equal(readDeployRecord(file)?.tip, served, 'the deploy serves B');
  assert.deepEqual([...warm.keys()].sort(), [tag(served), otherRepository, lockfileOnly, tag(newer)].sort(),
    'the older commits\' warm images are gone; the served commit\'s, the newest, and images of commits outside this history stay');
  assert.deepEqual([...checks], [], 'the leftover warm-check image is gone');
  assert.deepEqual([...stopped], [], 'the stopped trial container is gone');
  assert.ok(removed.indexOf('container mainworks-trial-dead1') < removed.indexOf(`mainworks-warm:${tag(older)}`), 'stopped trial containers go before the images they hold');
});

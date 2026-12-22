import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile, statfs, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { ChildProcessError, defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { daemonEffects } from '../src/daemon/effects-production.js';
import { runCycle } from '../src/daemon/cycle.js';
import { diskHeadroomSummary } from '../src/daemon/disk-headroom.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { atomicPrivateWrite } from '../src/master/config.js';
import { stateDirectory } from '../src/install/layout.js';
import { loopUnitText } from '../src/install/loop-unit-files.js';
import { userUnitDirectory } from '../src/install/units.js';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { trialBuilder } from '../src/install/trial-image.js';
import { trialImage } from '../src/merge-writer/trial-container.js';
import { warmImageTag, warmLockHash, warmInUseDirectory } from '../src/merge-writer/remote-shards.js';

// The stub starts empty. Docker build/commit/run/rm create and end the workload;
// prune and image rm mutate its on-disk inventory, including refusals for live uses.
test('integration:disk-reclaim-bounds-cache-and-warm-images — scheduled reclaim bounds both caches, preserves uses and current tips, records bytes and retries refusals', async t => {
  const directory = await temporaryDirectory('bounded-docker');
  const slots = await temporaryDirectory('bounded-slots');
  patchEnv({ HOME: directory, XDG_CONFIG_HOME: directory, MAINWORKS_LOCK_ROOT: directory, MAINWORKS_VERIFICATION_SLOTS_DIR: slots, MAINWORKS_CONFIG_HOME: directory }, t);
  // Answer fake docker commands in-process through the ChildRun seam instead of spawning a Node subprocess per call.
  const fakeDocker: {
    images: Record<string, { id: string; size: number; created: number }>;
    cache: { id: string; builder: string; size: number; at: number; used: boolean }[];
    containers: Record<string, string>;
    clock: number;
    calls: string[][];
    refused: string[];
    vanish?: string;
    vanishFormat?: string;
  } = { images: {}, cache: [], containers: {}, clock: 0, calls: [], refused: [] };
  const bytes = () => Object.values(fakeDocker.images).reduce((n, i) => n + i.size, 0) + fakeDocker.cache.reduce((n, i) => n + i.size, 0);
  const runDocker = (a: string[]): Promise<string> => {
    fakeDocker.calls.push([...a]);
    const flag = (k: string) => a[a.indexOf(k) + 1] ?? '';
    const fail = () => Promise.reject(new ChildProcessError('docker', a, { stdout: '', stderr: '', status: 1, signal: null, timedOut: false }));
    let out = '';
    if (a[0] === 'build') {
      const id = a.at(-1)!;
      const cached = fakeDocker.cache.find(i => i.id === id);
      if (cached) cached.at = fakeDocker.clock;
      else fakeDocker.cache.push({ id, builder: flag('--builder'), size: +flag('--size'), at: fakeDocker.clock, used: a.includes('--in-use') });
    }
    else if (a[0] === 'commit') {
      const tag = a.at(-1)!;
      fakeDocker.images[tag] = { id: 'sha256:' + createHash('sha256').update(tag).digest('hex'), size: +flag('--size'), created: fakeDocker.clock };
    }
    else if (a[0] === 'run') { fakeDocker.containers[flag('--name')] = a.at(-1)!; }
    else if (a[0] === 'rm') { delete fakeDocker.containers[a.at(-1)!]; }
    else if (a[0] === 'untag') { fakeDocker.images['mainworks-warm:<none>'] = fakeDocker.images[a[1]!]!; delete fakeDocker.images[a[1]!]; }
    else if (a[0] === 'vanish-on-inspect') { fakeDocker.vanish = a[1]; fakeDocker.vanishFormat = a[2]; }
    else if (a[0] === 'clock') { fakeDocker.clock += +a[1]!; }
    else if (a[0] === 'release-cache') { fakeDocker.cache.forEach(i => { i.used = false; }); }
    else if (a[0] === 'refuse') { fakeDocker.refused = a.slice(1); }
    else if (a[0] === 'info') out = directory;
    else if (a[0] === 'ps' && a.includes('--quiet')) out = Object.keys(fakeDocker.containers).join('\n');
    else if (a[0] === 'inspect') out = a.slice(3).map(c => fakeDocker.images[fakeDocker.containers[c]!]!.id).join('\n');
    else if (a[0] === 'images') out = Object.entries(fakeDocker.images).filter(([n]) => n.startsWith(a[1] + ':')).map(([n, i]) => flag('--format').replace('{{.CreatedAt}}', String(i.created).padStart(12, '0')).replace('{{.Repository}}', n.split(':')[0]!).replace('{{.Tag}}', n.split(':')[1]!).replace('{{.Size}}', i.size + 'B')).join('\n');
    else if (a[0] === 'image' && a[1] === 'inspect') {
      const target = a.at(-1)!;
      if (target === fakeDocker.vanish && flag('--format') === fakeDocker.vanishFormat) delete fakeDocker.images[target];
      const i = target.endsWith(':<none>') ? undefined : fakeDocker.images[target];
      if (!i) return fail();
      out = flag('--format').replace('{{.Id}}', i.id).replace('{{.Size}}', String(i.size));
    }
    else if (a[0] === 'image' && a[1] === 'rm') {
      const target = a[2]!;
      if (a.includes('--force') || Object.values(fakeDocker.containers).includes(target) || fakeDocker.refused.includes(target)) return fail();
      delete fakeDocker.images[target];
    }
    else if ((a[0] === 'builder' || a[0] === 'buildx') && a[1] === 'prune') {
      const builder = a[0] === 'builder' ? 'default' : flag('--builder');
      if (fakeDocker.refused.includes(builder)) return fail();
      const before = bytes(), keep = a.includes('--keep-storage') ? +flag('--keep-storage') : 0;
      for (const i of [...fakeDocker.cache]) {
        if (fakeDocker.cache.filter(c => c.builder === builder).reduce((n, c) => n + c.size, 0) <= keep) break;
        if (i.builder === builder && !i.used && (!a.includes('until=12h') || fakeDocker.clock - i.at > 12)) fakeDocker.cache.splice(fakeDocker.cache.indexOf(i), 1);
      }
      out = (a[0] === 'builder' ? 'Total reclaimed space: ' : 'Total: ') + (before - bytes()) + 'B';
    }
    else if (a[0] === 'system' && a[1] === 'df') out = JSON.stringify({ Images: Object.entries(fakeDocker.images).map(([n, i]) => ({ Repository: n.split(':')[0], Size: i.size + 'B' })), BuildCache: fakeDocker.cache.map(i => ({ Size: i.size + 'B' })) });
    return Promise.resolve(out + '\n');
  };
  const run: ChildRun = (cmd, args, options) => cmd === 'docker' ? runDocker(args) : defaultChildRun(cmd, args, options);
  const docker = (...args: string[]) => run('docker', args);
  const inventory = async () => fakeDocker;
  const fs = await statfs(directory), capacity = Number(fs.blocks) * Number(fs.bsize);
  const small = Math.floor(capacity * .002), large = Math.floor(capacity * .025);
  const configRepository = 'owner/project';
  const repo = await gitRepo({ label: 'bounded-base', files: { 'package-lock.json': '{}' }, origin: true });
  await docker('commit', '--size', '1', trialImage());
  const digest = String(await docker('image', 'inspect', '--format', '{{.Id}}', trialImage())).trim();
  const verified = warmImageTag(digest, warmLockHash('{}'), repo.head);
  await writeGateRecord(gateRecordPath(repo.root), bootstrapGate(configRepository, repo.head));
  repo.git('commit', '--allow-empty', '-m', 'unverified tip'); repo.git('push', 'origin', 'main');
  const current = warmImageTag(digest, warmLockHash('{}'), repo.git('rev-parse', 'HEAD'));
  const otherLock = '{"other":true}\n';
  const other = await gitRepo({ label: 'bounded-other-install', branch: 'release', files: { 'package-lock.json': otherLock } });
  const otherConfig = loopConfig({ repository: 'owner/other', baseBranch: 'release' });
  await mkdir(stateDirectory(other.root), { recursive: true });
  await atomicPrivateWrite(join(stateDirectory(other.root), 'master.json'), otherConfig);
  await mkdir(userUnitDirectory(), { recursive: true });
  await writeFile(join(userUnitDirectory(), 'mainworks-master-owner-other.service'), loopUnitText({ root: other.root, repository: otherConfig.repository, cliPath: otherConfig.cliPath, intervalSeconds: 30 }));
  const otherCurrent = warmImageTag(digest, warmLockHash(otherLock), other.head);
  const marked = warmImageTag(digest, warmLockHash('{}'), 'd'.repeat(40));
  await mkdir(warmInUseDirectory(), { recursive: true });
  const marker = join(warmInUseDirectory(), `${marked.slice('mainworks-warm:'.length)}.${process.pid}.active`);
  await writeFile(marker, '');
  const old = warmImageTag(digest, warmLockHash('{}'), 'a'.repeat(40));
  const refused = warmImageTag(digest, warmLockHash('{}'), 'b'.repeat(40));
  const running = warmImageTag(digest, warmLockHash('{}'), 'c'.repeat(40));
  for (const tag of [old, refused, current, running, verified, marked, otherCurrent]) await docker('commit', '--size', String(tag === old || tag === refused ? large : small), tag);
  await docker('run', '--name', 'live-trial', running);
  for (const builder of ['default', trialBuilder]) {
    await docker('build', '--builder', builder, '--size', String(large), `${builder}-old`);
    await docker('build', '--builder', builder, '--size', String(small), '--in-use', `${builder}-live`);
    await docker('build', '--builder', builder, '--size', String(small), `${builder}-recently-used`);
  }
  await docker('clock', '48');
  for (const builder of ['default', trialBuilder]) await docker('build', '--builder', builder, '--size', String(small), `${builder}-recently-used`);
  await docker('build', '--builder', 'default', '--size', String(small), 'recent');
  await docker('refuse', refused);
  const config = loopConfig({ baseBranch: 'main', githubAppId: undefined });
  const production = () => daemonEffects(repo.root, config, { run, snapshot: async () => ({ work: [], now: new Date().toISOString() }), mutate: async () => ({}) });
  const state = emptyDaemonState(config);
  const used = async () => { const s = await inventory(); return Object.values(s.images).reduce((n, i) => n + i.size, 0) + s.cache.reduce((n, i) => n + i.size, 0); };
  const pass = async (lowDisk = false) => {
    const p = production();
    await runCycle(config, state, loopEffects({
      ...(lowDisk ? { reclaimDisk: p.reclaimDisk } : { reclaimJobLeftovers: p.reclaimJobLeftovers }),
      diskVolumes: async () => [{ path: directory, freeBytes: (lowDisk ? capacity * .1 : capacity) - await used(), totalBytes: capacity, docker: true }],
    }));
  };
  const before = await used();
  await pass();
  let s = await inventory();
  assert.equal(s.images[old], undefined, 'an older tip sharing the current trial digest is removed');
  assert.ok(s.images[current], 'the current base tip is kept');
  assert.ok(s.images[running], 'a container image is kept');
  assert.ok(s.images[marked], 'a live trial marker is kept even before its container starts');
  assert.ok(s.images[verified], 'the verified base is kept while main advances');
  assert.ok(s.images[otherCurrent], 'another local install keeps its current base, with a different branch and lockfile');
  assert.ok(s.images[refused], 'a refused removal stays for retry');
  assert.deepEqual(s.cache.map(i => i.id).sort(), [`${trialBuilder}-live`, 'default-live', `${trialBuilder}-recently-used`, 'default-recently-used', 'recent'].sort(), 'old default and dedicated cache removed; live and recent cache kept');
  const summary = diskHeadroomSummary(state.diskHeadroom, state.diskUse)! as any;
  assert.equal(summary.reclaimed.bytes, before - await used());
  assert.ok(summary.reclaimed.removed.includes(`image ${old}`));
  assert.ok(!summary.reclaimed.removed.includes(`image ${refused}`));
  for (const args of s.calls.filter(a => a[1] === 'prune')) {
    if (args[0] !== 'builder' && args[0] !== 'buildx') continue;
    assert.ok(args.includes('until=12h'));
    assert.ok(args.includes('--all'), 'include unused internal and frontend cache too');
  }
  // Ending the workload and advancing the base makes the formerly protected image reclaimable.
  await docker('refuse');
  await docker('rm', 'live-trial');
  await docker('release-cache');
  await docker('build', '--builder', 'default', '--size', String(large), 'next-old');
  await docker('clock', '48');
  await rm(marker);
  await docker('commit', '--size', String(large), warmImageTag(digest, 'none', 'e'.repeat(40)));
  repo.git('commit', '--allow-empty', '-m', 'next base'); repo.git('push', 'origin', 'main');
  await writeGateRecord(gateRecordPath(repo.root), bootstrapGate(configRepository, repo.git('rev-parse', 'HEAD')));
  await pass(true);
  s = await inventory();
  assert.ok(Object.values(s.images).reduce((n, i) => n + i.size, 0) <= capacity * .02, 'warm images finish below the fixed disk share');
  assert.ok(s.cache.reduce((n, i) => n + i.size, 0) <= capacity * .02, 'build cache finishes below the fixed disk share');
  assert.equal(s.images[refused], undefined, 'a failed deletion is retried');
  assert.ok(s.images[otherCurrent], 'another install remains protected on the low-disk path too');
  for (const tag of [current, verified, running, marked]) assert.equal(s.images[tag], undefined, 'ending uses and advancing the base releases old warm images');
  await docker('build', '--builder', 'default', '--size', String(large), 'retry-cache');
  await docker('clock', '48');
  await docker('refuse', 'default');
  await pass();
  assert.ok((await inventory()).cache.some(i => i.id === 'retry-cache'), 'a failed cache prune keeps its data');
  await docker('refuse');
  await pass();
  assert.ok(!(await inventory()).cache.some(i => i.id === 'retry-cache'), 'the next scheduled pass retries a failed cache prune');
  for (const failure of ['dangling', 'vanished-size', 'vanished-id', 'missing-config', 'invalid-config', 'unreadable-config', 'missing-refs', 'detached']) {
    await t.test(failure, async () => {
      const obsolete = warmImageTag(digest, warmLockHash(failure), 'f'.repeat(40));
      await docker('commit', '--size', String(large), obsolete);
      await docker('build', '--builder', 'default', '--size', String(large), failure);
      await docker('clock', '48');
      let unit: string | undefined, peerCurrent: string | undefined;
      if (failure === 'dangling') {
        await docker('commit', '--size', '1', 'mainworks-warm:untag-me');
        await docker('untag', 'mainworks-warm:untag-me');
      } else if (failure.startsWith('vanished-')) {
        // A listed tag disappears during size or ID inspection; later tags still reclaim.
        await docker('commit', '--size', String(large), 'mainworks-warm:000-vanishing');
        await docker('vanish-on-inspect', 'mainworks-warm:000-vanishing', failure === 'vanished-size' ? '{{.Size}}' : '{{.Id}}');
        await docker('commit', '--size', String(large), obsolete);
      } else {
        const peer = await gitRepo({ label: failure, ...(failure !== 'missing-refs' ? { files: { 'package-lock.json': '{}' } } : {}) });
        await mkdir(stateDirectory(peer.root), { recursive: true });
        const settings = join(stateDirectory(peer.root), 'master.json');
        if (failure === 'invalid-config') await writeFile(settings, '{');
        if (failure === 'unreadable-config') await mkdir(settings);
        if (failure === 'missing-refs' || failure === 'detached') await atomicPrivateWrite(settings, otherConfig);
        if (failure === 'detached') {
          peer.git('checkout', '--detach'); peer.git('branch', '-D', 'main');
        }
        let protectedTip = peer.head;
        if (failure === 'missing-config') {
          peer.git('checkout', '-b', 'release'); peer.git('commit', '--allow-empty', '-m', 'release tip');
          protectedTip = peer.git('rev-parse', 'HEAD'); peer.git('checkout', 'main');
        }
        if (protectedTip) {
          peerCurrent = warmImageTag(digest, warmLockHash('{}'), protectedTip);
          await docker('commit', '--size', String(small), peerCurrent);
        }
        unit = join(userUnitDirectory(), 'mainworks-master-stale.service');
        await writeFile(unit, loopUnitText({ root: peer.root, repository: otherConfig.repository, cliPath: otherConfig.cliPath, intervalSeconds: 30 }));
      }
      try {
        await pass();
        let remaining = await inventory();
        assert.equal(remaining.images[obsolete], undefined, failure + ': scheduled reclaim continues');
        assert.ok(!remaining.cache.some(i => i.id === failure), failure + ': scheduled cache prune continues');
        assert.ok(remaining.images[otherCurrent], 'the valid peer base remains protected');
        if (peerCurrent) assert.ok(remaining.images[peerCurrent], 'a peer keeps its readable current tip despite broken settings/refs');
        // Repeat the workload through the low-disk entrypoint with the same stale peer/listing.
        await docker('commit', '--size', String(large), obsolete);
        await docker('build', '--builder', 'default', '--size', String(large), failure);
        await docker('clock', '48');
        if (failure.startsWith('vanished-')) {
          await docker('commit', '--size', String(large), 'mainworks-warm:000-vanishing');
          await docker('commit', '--size', String(large), obsolete);
        }
        await pass(true);
        remaining = await inventory();
        assert.equal(remaining.images[obsolete], undefined, failure + ': low-disk reclaim continues');
        assert.ok(!remaining.cache.some(i => i.id === failure), failure + ': low-disk cache prune continues');
        if (peerCurrent) assert.ok(remaining.images[peerCurrent], 'low-disk reclaim keeps the readable peer tip');
        if (failure === 'dangling') assert.ok(!remaining.calls.some(a => a[1] === 'inspect' && a.at(-1) === 'mainworks-warm:<none>'), 'never inspect an unaddressable dangling tag');
      } finally {
        if (unit) await rm(unit);
        if (failure === 'dangling') await docker('image', 'rm', 'mainworks-warm:<none>');
      }
    });
  }

});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, statfs, writeFile } from 'node:fs/promises';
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
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { deployRecordPath } from '../src/deploy-watch.js';
import { stateDirectory } from '../src/install/layout.js';
import { trialImage } from '../src/merge-writer/trial-container.js';
import { warmImageTag, warmLockHash, warmInUseDirectory } from '../src/merge-writer/remote-shards.js';
import { composeImageLabel } from '../src/compose-preview.js';

// GY-5100: the hourly host clean keeps only the warm images a trial or the deploy can still use —
// the queued trials' base tip, the verified tip, the deployed tip and a running trial's — removes
// unused warm-check and preview images and build cache older than 12 hours, and names what each freed.
test('unit:host-clean-keeps-usable-images — the hourly clean removes exactly the old and unused images and cache, never forcing one in use', async t => {
  const home = await temporaryDirectory('host-clean');
  const slots = await temporaryDirectory('host-clean-slots');
  patchEnv({ HOME: home, XDG_CONFIG_HOME: home, MAINWORKS_LOCK_ROOT: home, MAINWORKS_VERIFICATION_SLOTS_DIR: slots, MAINWORKS_CONFIG_HOME: home }, t);
  const GB = 1e9;
  // A Docker that keeps its inventory: removals succeed unless forced or a container uses the image.
  // A warm or warm-check image is a commit of a trial-image container: its size includes the trial image's layers.
  const images: Record<string, { id: string; size: number; parent?: string; label?: string; ageHours?: number }> = {};
  const cache: { id: string; size: number; ageHours: number }[] = [];
  const containers: Record<string, string> = {};
  const calls: string[][] = [];
  const fail = (a: string[]) => Promise.reject(new ChildProcessError('docker', a, { stdout: '', stderr: '', status: 1, signal: null, timedOut: false }));
  const runDocker = async (a: string[]): Promise<string> => {
    calls.push([...a]);
    const flag = (k: string) => a[a.indexOf(k) + 1] ?? '';
    const filters = a.flatMap((word, i) => a[i - 1] === '--filter' ? [word] : []);
    if (a[0] === 'info') return home;
    if (a[0] === 'ps' && a.includes('--quiet')) return Object.keys(containers).join('\n');
    if (a[0] === 'ps') return '';
    if (a[0] === 'network' || (a[0] === 'volume')) return '';
    if (a[0] === 'inspect') return a.slice(3).map(c => images[containers[c]!]!.id).join('\n');
    if (a[0] === 'images') return Object.entries(images).filter(([n]) => n.startsWith(`${a[1]}:`)).map(([n]) => flag('--format').replace('{{.CreatedAt}}', '2026-12-06').replace('{{.Repository}}', n.split(':')[0]!).replace('{{.Tag}}', n.split(':')[1]!)).join('\n');
    if (a[0] === 'image' && a[1] === 'inspect') {
      const image = images[a.at(-1)!];
      return image ? flag('--format').replace('{{.Id}}', image.id).replace('{{.Size}}', String(image.size)) : fail(a);
    }
    if (a[0] === 'image' && a[1] === 'rm') {
      if (a.includes('--force') || a.includes('-f') || Object.values(containers).includes(a[2]!)) return fail(a);
      delete images[a[2]!]; return '';
    }
    if (a[0] === 'image' && a[1] === 'prune') {
      const label = filters.find(f => f.startsWith('label='))?.slice('label='.length);
      const until = Number(/^until=(\d+)h$/.exec(filters.find(f => f.startsWith('until=')) ?? '')?.[1] ?? 0);
      let bytes = 0;
      for (const [name, image] of Object.entries(images)) if (image.label === label && (image.ageHours ?? 0) >= until && !Object.values(containers).includes(name)) { bytes += image.size; delete images[name]; }
      return `Deleted Images:\nTotal reclaimed space: ${bytes}B\n`;
    }
    if ((a[0] === 'builder' || a[0] === 'buildx') && a[1] === 'prune') {
      const until = Number(/^until=(\d+)h$/.exec(filters.find(f => f.startsWith('until=')) ?? '')?.[1] ?? 0);
      let bytes = 0;
      for (const entry of [...cache]) if (entry.ageHours > until) { bytes += entry.size; cache.splice(cache.indexOf(entry), 1); }
      return `${a[0] === 'builder' ? 'Total reclaimed space' : 'Total'}: ${bytes}B\n`;
    }
    if (a[0] === 'system' && a[1] === 'df' && !a.includes('-v')) {
      // Docker's image disk use counts shared layers once.
      const total = Object.values(images).reduce((n, i) => n + i.size - (i.parent ? images[i.parent]?.size ?? 0 : 0), 0);
      return flag('--format').replace('{{.Type}}', 'Images').replace('{{.Size}}', `${total}B`);
    }
    if (a[0] === 'system' && a[1] === 'df') return JSON.stringify({ Images: [], BuildCache: [] });
    return '';
  };
  const run: ChildRun = (command, args, options) => command === 'docker' ? runDocker(args) : defaultChildRun(command, args, options);
  const add = (name: string, size: number, label?: string, ageHours?: number) => { images[name] = { id: `sha256:${createHash('sha256').update(name).digest('hex')}`, size, ...(name.startsWith('mainworks-warm') ? { parent: trialImage() } : {}), ...(label ? { label, ageHours } : {}) }; };

  const repo = await gitRepo({ label: 'host-clean', files: { 'package-lock.json': '{}' }, origin: true });
  add(trialImage(), 5 * GB);
  const digest = images[trialImage()]!.id, tag = (commit: string) => warmImageTag(digest, warmLockHash('{}'), commit);
  const deployedSha = repo.head;
  repo.git('commit', '--allow-empty', '-m', 'verified'); const verifiedSha = repo.git('rev-parse', 'HEAD');
  repo.git('commit', '--allow-empty', '-m', 'main tip'); repo.git('push', 'origin', 'main');
  const queuedSha = repo.git('rev-parse', 'HEAD');
  await writeGateRecord(gateRecordPath(repo.root), bootstrapGate('owner/project', verifiedSha));
  await mkdir(stateDirectory(repo.root), { recursive: true });
  await writeFile(deployRecordPath(repo.root), JSON.stringify({ tip: deployedSha, failed: null, reason: null, at: new Date().toISOString() }));

  const old = [tag('a'.repeat(40)), tag('b'.repeat(40))];
  const running = tag('c'.repeat(40));
  const kept = { deployed: tag(deployedSha), verified: tag(verifiedSha), queued: tag(queuedSha), running };
  for (const image of old) add(image, 7 * GB);
  for (const image of Object.values(kept)) add(image, 6 * GB);
  await mkdir(warmInUseDirectory(), { recursive: true });
  await writeFile(join(warmInUseDirectory(), `${running.slice('mainworks-warm:'.length)}.${process.pid}.trial`), '');
  add('mainworks-warm-check:leftover0001', 6 * GB);
  add('mainworks-warm-check:checking0001', 6 * GB);
  containers['warm-check-run'] = 'mainworks-warm-check:checking0001';
  add('mainworks-preview-moved-web:latest', 2 * GB, composeImageLabel, 2);
  add('mainworks-preview-live-web:latest', 2 * GB, composeImageLabel, 2);
  containers['preview-live'] = 'mainworks-preview-live-web:latest';
  cache.push({ id: 'idle', size: 16 * GB, ageHours: 13 }, { id: 'recent', size: GB, ageHours: 6 });

  const fs = await statfs(home), capacity = Number(fs.blocks) * Number(fs.bsize);
  const used = () => Object.values(images).reduce((n, i) => n + i.size, 0) + cache.reduce((n, i) => n + i.size, 0);
  const config = loopConfig({ baseBranch: 'main', githubAppId: undefined });
  const effects = daemonEffects(repo.root, config, { run, snapshot: async () => ({ work: [], now: new Date().toISOString() }), mutate: async () => ({}) });
  const state = emptyDaemonState(config);
  await runCycle(config, state, loopEffects({
    reclaimJobLeftovers: effects.reclaimJobLeftovers,
    diskVolumes: async () => [{ path: home, freeBytes: capacity * 10 - used(), totalBytes: capacity * 10, docker: true }],
  }));

  assert.deepEqual(Object.keys(images).sort(), [trialImage(), ...Object.values(kept), 'mainworks-warm-check:checking0001', 'mainworks-preview-live-web:latest'].sort(),
    'exactly the old warm tips, the unused warm-check and the unused preview image are removed');
  assert.deepEqual(cache.map(entry => entry.id), ['recent'], 'build cache older than 12 hours is pruned; newer cache stays');
  assert.ok(!calls.some(a => a[0] === 'image' && a[1] === 'rm' && (a.includes('--force') || a.includes('-f'))), 'an image in use is never forced');
  assert.ok(!calls.some(a => a[0] === 'image' && a[1] === 'rm' && Object.values(kept).includes(a[2]!)), 'a usable warm image is never even offered for removal');

  const status = diskHeadroomSummary(state.diskHeadroom, state.diskUse) as { lastClean?: string };
  // Each old warm tag is 7 GB but shares 5 GB with the kept trial image; the unused warm-check frees 1 GB the same way.
  assert.equal(status.lastClean, 'Last clean freed 5.0 GB of warm images, 2.0 GB of preview images and 16.0 GB of build cache');
});

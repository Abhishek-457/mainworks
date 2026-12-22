import { legacyName } from '../../bin/legacy-names.mjs';
// Concern: disk headroom (GY-3122) — the close step measures the volumes Mainworks writes; below the
// floor it reclaims its leftovers and unused build cache, and while still below it no new merge trial or worker starts.
import { existsSync } from 'node:fs';
import { readFile, stat, statfs } from 'node:fs/promises';
import type { ChildRun } from '../child-runner.js';
import type { MasterConfig } from '../master/profiles.js';
import { freeBytes } from '../master/worktrees.js';
import { trialContainerImage, trialImage } from '../merge-writer/trial-container.js';
import { diskFloorBytes } from '../merge-writer/trial-load.js';
import { reclaimTrialCheckouts, sweepTrialCheckouts as sweepTrialCheckoutRoot } from '../merge-writer/trial-checkouts.js';
import { trialCheckoutRoots, trialTemporaryPrefix, trialTemporaryRoots } from '../merge-writer/trial-environment.js';
import { dockerBytes, pathsBytes, tallyLeftovers } from './leftovers.js';
import type { DaemonEffects } from './effects.js';
import { record, type DaemonAction, type DaemonState, type DiskKind, type DiskSample, type DiskUse } from './state.js';
import { workerVerificationPrefix, workerVerificationRoot, workerVerificationTimeoutMs } from '../merge-writer/worker-verification.js';
import { trialBuilder } from '../install/trial-image.js';
import { whileNoHeavyJob } from '../master/verification-slots.js';
import { imageLock, withHostLock } from '../host-lock.js';
import { warmImagesInUse, warmInUseDirectory, warmImageTag, warmLockHash } from '../merge-writer/remote-shards.js';
import { composeProjectPrefix, pruneComposePreviewImages, sweepComposePreviews } from '../compose-preview.js';
import { trialShareAllowance } from './cycle-merge-writer.js';
import { defaultMergeWriterParallel } from '../master/merge-writer-settings.js';
import { hostInstallCheckouts } from '../install/units.js';
import { join } from 'node:path';
import { stateDirectory } from '../install/layout.js';
import { readGateRecord, gateRecordPath } from '../batch-gate.js';
import { readServeRecord, serveRecordPath } from '../serve-app.js';
import { deployRecordPath, readDeployRecord } from '../deploy-watch.js';

/** GY-5100: each install's base tip (queued trials warm from it), verified tip and deployed tip keep their warm images; every other warm tag goes. */
async function diskReclaimRoots(root: string, baseBranch: string, run: ChildRun): Promise<ReclaimRoots> {
  const repositories = new Map<string, string | undefined>([[root, baseBranch]]);
  for (const checkout of hostInstallCheckouts()) {
    if (!repositories.has(checkout)) {
      try {
        const config = JSON.parse(await readFile(join(stateDirectory(checkout), 'master.json'), 'utf8')) as Pick<MasterConfig, 'baseBranch'>;
        repositories.set(checkout, config.baseBranch ?? 'main');
      } catch { repositories.set(checkout, undefined); } // Stale unit or unreadable settings: retain readable tips below.
    }
  }
  const protectedImages: string[] = [];
  for (const image of new Set([trialImage(), trialContainerImage])) {
    const digest = await Promise.resolve(run('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 20_000 })).then(String, () => '');
    if (!digest.trim()) continue;
    for (const [checkout, branch] of repositories) {
      const git = async (args: string[]) => String(await run('git', ['-C', checkout, ...args], { timeoutMs: 20_000 })).trim();
      const head = () => git(['rev-parse', '--verify', 'HEAD']).catch(() => '');
      // Without settings, protect every readable branch tip; a detached install still has HEAD.
      const tips = branch
        ? [await git(['rev-parse', '--verify', `refs/remotes/origin/${branch}`]).catch(() => git(['rev-parse', '--verify', `refs/heads/${branch}`])).catch(head)]
        : [(await git(['for-each-ref', '--format=%(objectname)', 'refs/heads', 'refs/remotes']).catch(() => '')), await head()];
      const verified = readGateRecord(gateRecordPath(checkout))?.verified;
      const deployed = readServeRecord(serveRecordPath(checkout))?.commit ?? readDeployRecord(deployRecordPath(checkout))?.tip;
      for (const commit of new Set([...tips.flatMap(tip => tip.split('\n')).filter(Boolean), ...(verified ? [verified] : []), ...(deployed ? [deployed] : [])])) {
        const lock = await Promise.resolve(run('git', ['-C', checkout, 'show', `${commit}:package-lock.json`], { timeoutMs: 20_000 })).then(String, () => null);
        const hash = lock === null ? 'none' : warmLockHash(lock);
        protectedImages.push(warmImageTag(digest.trim(), hash, commit), warmImageTag(digest.trim(), hash));
      }
    }
  }
  return { protectedImages };
}


/** The cursor key of the shortage: a failed `attention` row the master is woken by while it stands. */
export const diskHeadroomKey = 'disk-headroom';
export const diskUseIntervalMs = 3_600_000;
export const diskUseMaxReadings = 48;
export interface Volume { path: string; freeBytes: number | null; totalBytes?: number; docker?: boolean }

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
const short = (volumes: Volume[], floor: number) => volumes.filter((volume): volume is Volume & { freeBytes: number } => volume.freeBytes !== null && volume.freeBytes < floor);
const mainworksImageRepo = (repository: string) => new RegExp("^(" + legacyName + "|mainworks)-").test(repository.split('/').at(-1) ?? repository);

/**
 * GY-3743: Mainworks's disk use by kind — Docker images grouped by repository (`mainworks-local`,
 * `mainworks-trial`, `mainworks-*`), Docker build cache, worktrees, trial runs and CLI releases —
 * sorted largest first, omitting empty or unreadable kinds.
 */
export async function measureDiskUseByKind(paths: { worktrees: string[]; trialRuns: string[]; cliReleases: string[] }, run: ChildRun): Promise<DiskKind[]> {
  const [worktrees, trialRuns, cliReleases, docker] = await Promise.all([
    pathsBytes(paths.worktrees),
    pathsBytes(paths.trialRuns),
    pathsBytes(paths.cliReleases),
    (async (): Promise<DiskKind[]> => {
      try {
        const df = JSON.parse(String(await run('docker', ['system', 'df', '-v', '--format', 'json'], { timeoutMs: 60_000 })));
        const repos = new Map<string, number>();
        for (const image of (df.Images ?? []) as { Repository?: string; Size?: string }[]) {
          const repo = image.Repository ?? '';
          if (!repo || !mainworksImageRepo(repo)) continue;
          repos.set(repo, (repos.get(repo) ?? 0) + dockerBytes(image.Size));
        }
        const buildCache = ((df.BuildCache ?? []) as { Size?: string }[]).reduce((total, row) => total + dockerBytes(row.Size), 0);
        return [...[...repos.entries()].map(([repo, bytes]) => ({ kind: `images: ${repo}`, bytes })), { kind: 'build cache', bytes: buildCache }];
      } catch { return []; }
    })(),
  ]);
  const kinds: DiskKind[] = [
    ...docker,
    ...(worktrees !== null ? [{ kind: 'worktrees', bytes: worktrees }] : []),
    ...(trialRuns !== null ? [{ kind: 'trial runs', bytes: trialRuns }] : []),
    ...(cliReleases !== null ? [{ kind: 'CLI releases', bytes: cliReleases }] : []),
  ];
  return kinds.filter(entry => entry.bytes > 0).sort((a, b) => b.bytes - a.bytes);
}

/** GY-3743: change in free bytes over the last 24 hours from stored hourly readings, or null with fewer than two. */
export function diskChange24h(readings: readonly DiskSample[]): number | null {
  if (readings.length < 2) return null;
  const latest = readings.at(-1)!, cutoff = Date.parse(latest.at) - 24 * diskUseIntervalMs;
  let baseline = readings[0]!, best = Math.abs(Date.parse(baseline.at) - cutoff);
  for (const sample of readings.slice(1, -1)) {
    const distance = Math.abs(Date.parse(sample.at) - cutoff);
    if (distance < best) { baseline = sample; best = distance; }
  }
  return latest.freeBytes - baseline.freeBytes;
}

/** GY-3743: `master status`'s `diskHeadroom` — free bytes, 24h change and the five largest kinds, plus shortage fields when below the floor. */
export function diskHeadroomSummary(shortage: DaemonState['diskHeadroom'], use: DiskUse | null) {
  if (!shortage && !use) return null;
  if (!use) return shortage;
  return {
    at: use.reclaimed && use.reclaimed.at > use.at ? use.reclaimed.at : use.at,
    freeBytes: use.freeBytes,
    change24hBytes: diskChange24h(use.readings),
    top: use.top,
    ...(use.reclaimed ? { reclaimed: use.reclaimed } : {}),
    ...(use.reclaimed?.freed ? { lastClean: `Last clean freed ${gb(use.reclaimed.freed.warm)} of warm images, ${gb(use.reclaimed.freed.preview)} of preview images and ${gb(use.reclaimed.freed.cache)} of build cache` } : {}),
    ...(shortage ? { floorBytes: shortage.floorBytes, volumes: shortage.volumes, shortage: shortage.shortage } : {}),
  };
}

/**
 * One cycle's headroom check. Records free bytes and the five largest kinds of Mainworks disk use
 * at most once an hour (keeping the last 48 readings). Above the floor it holds nothing. Below it,
 * Mainworks's leftovers and unused build cache are reclaimed and the volumes measured again; a shortage that remains
 * is kept on the cursor (`state.diskHeadroom`, which dispatch, the merge writer and master status
 * read) and as the failed `disk-headroom` attention row that wakes the master. The row names the
 * volumes and the floor, never the free bytes, so a shortage that only moves wakes the master once.
 */
/** The launcher key under which the hourly disk-use-by-kind reading runs beside the cycle (GY-3980). */
const diskUseKey = 'disk-headroom:use';
/** GY-4347: how long the close step waits on low-disk reclaim before letting it finish beside the cycle. */
export const reclaimWaitMs = 10_000;
const reclaiming = new WeakSet<DaemonState>();

export async function diskHeadroomStep(cycle: { config: Pick<MasterConfig, 'run'>; state: DaemonState; effects: DaemonEffects; now: () => number; performed: DaemonAction[]; launcher?: { submit: (key: string, holds: string[], body: (sink: DaemonAction[]) => Promise<void>) => boolean }; afterReclaim?: Promise<void>; log?: (line: string) => void }) {
  const { config, state, effects, now, performed } = cycle;
  if (!effects.diskVolumes) return;
  const floor = diskFloorBytes(config);
  const volumes = await effects.diskVolumes();
  const clock = now();
  const measured = volumes.map(volume => volume.freeBytes).filter((value): value is number => value !== null);
  if (measured.length && (!state.diskUse || clock - Date.parse(state.diskUse.at) >= diskUseIntervalMs)) {
    const at = new Date(clock).toISOString();
    const freeBytes = Math.min(...measured);
    const save = (kinds: DiskKind[]) => {
      const top = kinds.filter(entry => entry.bytes > 0).sort((a, b) => b.bytes - a.bytes).slice(0, 5);
      const readings = [...(state.diskUse?.readings ?? []), { at, freeBytes }].slice(-diskUseMaxReadings);
      const reclaimed = state.diskUse?.reclaimed;
      state.diskUse = { at, freeBytes: reclaimed && reclaimed.at >= at ? reclaimed.freeBytes : freeBytes, readings, top, ...(reclaimed ? { reclaimed } : {}) };
    };
    if (!effects.diskUseByKind) save([]);
    else if (cycle.launcher) cycle.launcher.submit(diskUseKey, [], async () => {
      await cycle.afterReclaim;
      save(await effects.diskUseByKind!().catch(() => [] as DiskKind[]));
      await effects.persist(state);
    });
    else save(await effects.diskUseByKind().catch(() => [] as DiskKind[]));
  }
  const applyHeadroom = async (currentLow: (Volume & { freeBytes: number })[], sink: DaemonAction[]) => {
    if (!currentLow.length) {
      state.diskHeadroom = null;
      if (state.actions[diskHeadroomKey]?.state === 'failed') sink.push(await record(state, diskHeadroomKey, { kind: 'attention', work: null, principal: null, state: 'done', attempts: 1, cycle: state.cycle, detail: `Free space is back above the ${gb(floor)} floor; merge trials and workers start again` }, now(), effects.persist));
      return;
    }
    const at = new Date(now()).toISOString();
    state.diskHeadroom = { at, floorBytes: floor, volumes: currentLow.map(volume => ({ path: volume.path, freeBytes: volume.freeBytes })),
      shortage: `${currentLow.map(volume => `${volume.path} has ${gb(volume.freeBytes)} free`).join('; ')}, below the ${gb(floor)} floor after reclaiming unused images and build cache: no new merge trial or worker starts until space is freed` };
    const detail = `Disk headroom: ${currentLow.map(volume => volume.path).join(', ')} below the ${gb(floor)} free-space floor after reclaiming unused images and build cache; no new merge trial or worker starts. Free space outside Mainworks (or raise the volume) — active images and cache are kept`;
    const standing = state.actions[diskHeadroomKey];
    if (standing?.state === 'failed' && standing.detail === detail) { standing.at = at; return; }
    sink.push(await record(state, diskHeadroomKey, { kind: 'attention', work: null, principal: null, state: 'failed', attempts: (standing?.attempts ?? 0) + 1, cycle: state.cycle, detail }, now(), effects.persist));
  };
  let low = short(volumes, floor);
  const dockerVolume = volumes.find(volume => volume.docker);
  const dockerLow = dockerVolume?.freeBytes != null && dockerVolume.totalBytes !== undefined && dockerVolume.freeBytes < dockerVolume.totalBytes * 0.15;
  if (!low.length && !dockerLow && !state.diskHeadroom) return;
  if ((low.length || dockerLow) && effects.reclaimDisk && !reclaiming.has(state)) {
    const cycleNumber = state.cycle;
    let inCycle = true, timer: NodeJS.Timeout | undefined;
    const work = (async () => {
      try {
        const removed = await effects.reclaimDisk!();
        tallyLeftovers(state, 'reclaimed', removed.length);
        const skip = await noteReclaimSkip(state, 'disk-reclaim:skipped', removed, now(), effects.persist);
        if (skip && inCycle) performed.push(skip);
        const after = await effects.diskVolumes!();
        const beforeVolume = dockerVolume ?? low[0];
        const afterVolume = after.find(volume => volume.path === beforeVolume?.path);
        if (beforeVolume?.freeBytes != null && afterVolume?.freeBytes != null) {
          const reclaimed = { at: new Date(now()).toISOString(), bytes: Math.max(0, afterVolume.freeBytes - beforeVolume.freeBytes), freeBytes: afterVolume.freeBytes, removed: [...removed], ...(removed.freed ? { freed: removed.freed } : {}) };
          state.diskUse = { at: reclaimed.at, readings: [], top: [], ...state.diskUse, freeBytes: afterVolume.freeBytes, reclaimed: removed.length || !state.diskUse?.reclaimed ? reclaimed : state.diskUse.reclaimed };
          if (removed.length) {
            const action = await record(state, `disk-reclaim:${cycleNumber}`, { kind: 'reclaim', work: null, principal: null, state: 'done', attempts: 1, cycle: cycleNumber,
              detail: `Freed ${gb(reclaimed.bytes)}; ${gb(reclaimed.freeBytes)} free after removing ${removed.join(', ')}` }, now(), effects.persist);
            if (inCycle) performed.push(action);
          } else if (!inCycle) {
            await effects.persist(state);
          }
        }
        low = short(after, floor);
        if (!inCycle) await applyHeadroom(low, []);
      } finally {
        reclaiming.delete(state);
      }
    })();
    reclaiming.add(state);
    work.catch(error => { if (!inCycle) cycle.log?.(`[mainworks-master] the disk headroom reclaim failed: ${error instanceof Error ? error.message : String(error)}`); });
    try {
      await Promise.race([
        work,
        new Promise<void>(resolve => { timer = setTimeout(() => { inCycle = false; resolve(); }, reclaimWaitMs); timer.unref?.(); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  await applyHeadroom(low, performed);
}

/** GY-4026: a skipped image reclaim stands as a waiting row, written once per holder set, and is closed by the next pass that runs. */
export async function noteReclaimSkip(state: DaemonState, key: string, removed: Reclaimed, now: number, persist: (state: DaemonState) => Promise<void>) {
  const standing = state.actions[key];
  if (removed.skipped && standing?.state === 'waiting' && standing.detail === removed.skipped) return null;
  if (!removed.skipped && standing?.state !== 'waiting') return null;
  return record(state, key, { kind: 'reclaim', work: null, principal: null, state: removed.skipped ? 'waiting' : 'done', attempts: 1, cycle: state.cycle, detail: removed.skipped ?? 'The image and build-cache reclaim ran once no heavy job held a slot' }, now, persist);
}

/** The durable volumes Mainworks writes: its checkout, data directory, worktree root, trial checkout root and durable temporary root — one path per device. A memory-backed /tmp is never measured: its size is not disk headroom. */
export async function mainworksVolumes(paths: string[], run?: ChildRun): Promise<Volume[]> {
  // Docker can live on a different device from the checkout and data directory.
  const dockerRoot = run ? String(await Promise.resolve(run('docker', ['info', '--format', '{{.DockerRootDir}}'], { timeoutMs: 20_000 })).catch(() => '')).trim() : '';
  if (dockerRoot) paths = [dockerRoot, ...paths];
  const seen = new Set<number>(), volumes: Volume[] = [];
  for (const path of paths) {
    const device = (await stat(path).catch(() => null))?.dev;
    if (device === undefined || seen.has(device)) continue;
    seen.add(device);
    const info = await statfs(path).catch(() => null);
    volumes.push({ path, freeBytes: await freeBytes(path), ...(info ? { totalBytes: Number(info.blocks) * Number(info.bsize) } : {}), ...(path === dockerRoot ? { docker: true } : {}) });
  }
  return volumes;
}

/** The networks of trials' Compose projects (check services and E2E groups): `mainworks-preview-trial-…`. */
const trialNetworkPrefix = `${composeProjectPrefix}trial-`;

/**
 * GY-3188: what every ended job leaves, taken back by the loop's sweep: trial temporary, home and
 * checkout directories and worker verification allocations whose owner marker names a process
 * that is gone (a running one's are kept) — in the trials folder also unowned checkouts an hour old (GY-4971) —, stopped `mainworks-trial-` containers with their
 * anonymous volumes, preview and trial Compose projects whose owner is gone, trial networks no container uses, and Mainworks's own
 * build cache older than 12 hours, split between the default and dedicated trial builders. What was removed, by name.
 */
export async function reclaimJobLeftovers(run: ChildRun, roots: ReclaimRoots = {}): Promise<Reclaimed> {
  const removed = await leftoversBesideImages(run, roots);
  return withImageReclaim(removed, roots.slots, async () => {
    if (roots.repository) roots = { ...roots, ...await diskReclaimRoots(roots.repository.root, roots.repository.baseBranch, run) };
    const preview = await pruneComposePreviewImages({ docker: async (args, options) => String(await run('docker', args, options)) });
    const warm = roots.protectedImages ? await unusedImages(run, roots.warmInUse, roots.protectedImages, true) : { removed: await pruneWarmImages(run, roots.warmInUse), bytes: 0 };
    const cache = await pruneTrialBuildCache(run, roots.repository !== undefined);
    return Object.assign([...warm.removed, ...cache.removed], { freed: { warm: warm.bytes, preview, cache: cache.bytes } });
  });
}

/** Bytes one clean pass freed by removal class (GY-5100). */
export interface Freed { warm: number; preview: number; cache: number }
/** What a reclaim removed, by name; `skipped` says why its image and build-cache part did not run; `freed` what each class freed. */
export type Reclaimed = string[] & { skipped?: string; freed?: Freed };
export interface ReclaimRoots { repository?: { root: string; baseBranch: string }; temporary?: string[]; checkouts?: string[]; verification?: string[]; warmInUse?: string; /** GY-4160: warm or base images named by running or queued trials that reclaim must keep. */ protectedImages?: readonly string[]; /** The host heavy-job slots; absent, the joined budget's. */ slots?: string }

/**
 * GY-4026/GY-4151: images and build cache are removed only while no heavy job (deploy build, merge trial,
 * batch gate, worker verification) holds a slot on this host and under the host image lock, else skipped.
 */
async function withImageReclaim(removed: string[], slots: string | undefined, images: () => Promise<Reclaimed>): Promise<Reclaimed> {
  const pass = await whileNoHeavyJob('image and build-cache reclaim', () => withHostLock(imageLock, images, { holder: 'image and build-cache reclaim' }), slots);
  if ('ran' in pass) return Object.assign([...removed, ...pass.ran], pass.ran.freed ? { freed: pass.ran.freed } : {});
  return Object.assign(removed, { skipped: `The image and build-cache reclaim skipped: ${pass.heldBy.join(', ')} ${pass.heldBy.length > 1 ? 'hold heavy-job slots' : 'holds a heavy-job slot'}; it runs when none is held` });
}

/** Build cache older than 12 hours (GY-5100): the trial builder's, and with a known install every builder's, unused records included. */
async function pruneTrialBuildCache(run: ChildRun, all: boolean): Promise<{ removed: string[]; bytes: number }> {
  const removed: string[] = [];
  let bytes = 0;
  // The default builder holds deploy builds; the dedicated builder holds trial builds.
  const builders = [
    { args: ['buildx', 'prune', '--builder', trialBuilder, ...(all ? ['--all'] : [])], label: 'trial build cache' },
    ...(all ? [{ args: ['builder', 'prune', '--all'], label: 'Docker build cache' }] : []),
  ];
  for (const builder of builders) try {
    const output = String(await run('docker', [...builder.args, '--filter', 'until=12h', '--force'], { timeoutMs: 60_000 }));
    const total = output.split('\n').map(line => line.trim()).find(line => /^Total(?: reclaimed space)?:/i.test(line));
    const size = total?.replace(/^Total(?: reclaimed space)?:\s*/i, '');
    if (size && dockerBytes(size) > 0) { removed.push(`${builder.label} older than 12 hours (${size})`); bytes += dockerBytes(size); }
  } catch { /* absent builder or failed prune: never report it removed; retry on the next sweep */ }
  return { removed, bytes };
}

/** GY-5750: every pass, the trials folders' checkouts no trial holds — a dead owner's, an unowned hour-old one, a kept build a day unused: what went and the bytes it held. */
export async function sweepTrialCheckouts(roots: readonly string[] = trialCheckoutRoots()): Promise<{ removed: string[]; bytes: number }> {
  const removed: string[] = [];
  let bytes = 0;
  for (const root of roots) { const swept = await sweepTrialCheckoutRoot(root); removed.push(...swept.removed); bytes += swept.bytes; }
  return { removed, bytes };
}

async function leftoversBesideImages(run: ChildRun, roots: ReclaimRoots): Promise<string[]> {
  const removed: string[] = [];
  for (const root of roots.temporary ?? trialTemporaryRoots()) removed.push(...await reclaimTrialCheckouts(root, [trialTemporaryPrefix, 'gy-h'], null));
  for (const root of roots.checkouts ?? trialCheckoutRoots()) removed.push(...await reclaimTrialCheckouts(root));
  for (const root of roots.verification ?? [workerVerificationRoot()]) removed.push(...await reclaimTrialCheckouts(root, [workerVerificationPrefix], null));
  const docker = async (args: string[]) => String(await run('docker', args, { timeoutMs: 60_000 })).split('\n').map(line => line.trim()).filter(Boolean);
  try {
    const containers = await docker(['ps', '--all', '--filter', 'name=^mainworks-trial-', '--filter', 'status=exited', '--filter', 'status=dead', '--format', '{{.Names}}']);
    for (const name of containers.filter(name => name.startsWith('mainworks-trial-'))) {
      try { await docker(['rm', '--volumes', name]); removed.push(`container ${name}`); } catch { /* the next */ }
    }
  } catch { /* no Docker on this host: nothing of Mainworks's there to reclaim */ }
  try { removed.push(...(await sweepComposePreviews({ docker: async (args, options) => String(await run('docker', args, options)), pruneImages: false })).map(project => `compose project ${project}`)); } catch { /* the next sweep */ }
  // GY-3316: a trial network no container uses any more — its trial ended without removing it — is removed, so leaks never spend Docker's address pools.
  try {
    const names = (await docker(['network', 'ls', '--filter', `name=${trialNetworkPrefix}`, '--format', '{{.Name}}'])).filter(name => name.startsWith(trialNetworkPrefix));
    for (const line of names.length ? await docker(['network', 'inspect', '--format', '{{.Name}}\t{{len .Containers}}', ...names]) : []) {
      const [name = '', containers] = line.split('\t');
      if (containers !== '0' || !name.startsWith(trialNetworkPrefix)) continue;
      try { await docker(['network', 'rm', name]); removed.push(`network ${name}`); } catch { /* attached since, or already gone */ }
    }
  } catch { /* no Docker on this host */ }
  return removed;
}

/**
 * GY-3745: the warm images remote shard hosts are sent, one per trial image digest and lockfile, are
 * removed except those for the current trial image's digest, the two newest and any a running trial uses
 * (never forced: Docker also keeps one a container uses). What was removed, by name.
 */
export async function pruneWarmImages(run: ChildRun, inUseDirectory = warmInUseDirectory(), protectedImages: readonly string[] = []): Promise<string[]> {
  return withHostLock(imageLock, async () => {
    const inUse = new Set([...await warmImagesInUse(inUseDirectory), ...protectedImages]);
    const docker = async (args: string[]) => String(await run('docker', args, { timeoutMs: 60_000 })).split('\n').map(line => line.trim()).filter(Boolean);
    const removed: string[] = [];
    try {
      const baseDigests = new Set<string>();
      for (const base of new Set([trialImage(), trialContainerImage])) {
        const id = (await docker(['image', 'inspect', '--format', '{{.Id}}', base]).catch(() => []))[0];
        if (id?.startsWith('sha256:')) baseDigests.add(id.slice('sha256:'.length, 'sha256:'.length + 12));
      }
      const images = (await docker(['images', 'mainworks-warm', '--format', '{{.CreatedAt}}\t{{.Repository}}:{{.Tag}}']))
        .map(line => line.split('\t')).filter(([, image]) => image?.startsWith('mainworks-warm:') && !image.endsWith(':<none>'))
        .sort(([a = ''], [b = '']) => b.localeCompare(a)).map(([, image]) => image!);
      for (const image of images.slice(2)) {
        if ([...baseDigests].some(digest => image.startsWith(`mainworks-warm:${digest}-`)) || inUse.has(image)) continue;
        try { await docker(['image', 'rm', image]); removed.push(`image ${image}`); } catch { /* in use, or already gone */ }
      }
    } catch { /* no Docker on this host */ }
    return removed;
  }, { holder: 'warm image cleanup' });
}

/**
 * Below the disk floor or 15% Docker headroom: job leftovers and unused warm and trial images.
 * Keep the current trial image, every container image and warm images marked by in-flight trials. Ended attempts' worktrees and
 * settled managed checkouts are already removed by the close step itself.
 */
export async function reclaimMainworksLeftovers(run: ChildRun, roots: ReclaimRoots = {}): Promise<Reclaimed> {
  const removed = await leftoversBesideImages(run, roots);
  return withImageReclaim(removed, roots.slots, async () => {
    if (roots.repository) roots = { ...roots, ...await diskReclaimRoots(roots.repository.root, roots.repository.baseBranch, run) };
    const preview = await pruneComposePreviewImages({ docker: async (args, options) => String(await run('docker', args, options)) });
    const cache = await pruneTrialBuildCache(run, roots.repository !== undefined), images = await unusedImages(run, roots.warmInUse, roots.protectedImages);
    return Object.assign([...cache.removed, ...images.removed], { freed: { warm: images.bytes, preview, cache: cache.bytes } });
  });
}

/**
 * Unused trial and warm images (warm only: warm and warm-check); with `protectedImages` every other warm tag goes (GY-5100). Never forced.
 * `bytes` is what the warm removals freed: the drop in Docker's image disk use, which counts the layers a warm image shares with its trial image once.
 */
async function unusedImages(run: ChildRun, warmInUse?: string, protectedImages?: readonly string[], warmOnly = false): Promise<{ removed: string[]; bytes: number }> {
  const removed: string[] = [];
  let bytes = 0;
  const inUse = new Set([...await warmImagesInUse(warmInUse), ...(protectedImages ?? [])]);
  const docker = async (args: string[]) => String(await run('docker', args, { timeoutMs: 20_000 })).split('\n').map(line => line.trim()).filter(Boolean);
  try {
    // GY-4160: never remove the current trial base image (trialImage() or mainworks-trial:local), any tag sharing its ID,
    // or warm images built from it or named by running/queued trials.
    const protectedBaseNames = new Set([trialImage(), trialContainerImage]);
    const protectedIds = new Set<string>();
    const protectedDigests = new Set<string>();
    for (const base of protectedBaseNames) {
      const id = (await docker(['image', 'inspect', '--format', '{{.Id}}', base]).catch(() => []))[0];
      if (id) {
        protectedIds.add(id);
        if (id.startsWith('sha256:')) protectedDigests.add(id.slice('sha256:'.length, 'sha256:'.length + 12));
      }
    }
    // Resolve every container's image ID: removing a tag can otherwise succeed even when
    // another tag of that image belongs to a container (including a stopped container).
    const containers = await docker(['ps', '--all', '--quiet']);
    const usedIds = new Set(containers.length ? await docker(['inspect', '--format', '{{.Image}}', ...containers]) : []);
    const imageBytes = async () => {
      const size = (await docker(['system', 'df', '--format', '{{.Type}}\t{{.Size}}']).catch(() => [])).map(line => line.split('\t')).find(([type]) => type === 'Images')?.[1];
      return size ? dockerBytes(size) : null;
    };
    let before: number | null = null;
    for (const repository of [...(warmOnly ? [] : ['mainworks-trial', `${legacyName}-trial`, `${legacyName}-warm`]), 'mainworks-warm', 'mainworks-warm-check']) {
      if (repository === 'mainworks-warm') before = await imageBytes();
      const images = (await docker(['images', repository, '--format', '{{.CreatedAt}}\t{{.Repository}}:{{.Tag}}']))
        .sort().map(line => line.split('\t').at(-1)!).filter(image => image.startsWith(`${repository}:`) && !image.endsWith(':<none>'));
      for (const image of images) {
        if (protectedBaseNames.has(image) || inUse.has(image)) continue;
        if (repository === 'mainworks-warm' && protectedImages === undefined && [...protectedDigests].some(digest => image.startsWith(`mainworks-warm:${digest}-`))) continue;
        let id: string | undefined;
        try { id = (await docker(['image', 'inspect', '--format', '{{.Id}}', image]))[0]; } catch { continue; }
        if (id && (usedIds.has(id) || protectedIds.has(id) || [...inUse].some(warm => warm.startsWith(`mainworks-warm:${id.replace(/^sha256:/, '').slice(0, 12)}-`)))) continue;
        try { await docker(['image', 'rm', image]); removed.push(`image ${image}`); } catch { /* in use, or already gone */ }
      }
    }
    const after = before === null ? null : await imageBytes();
    if (before !== null && after !== null) bytes = Math.max(0, before - after);
  } catch { /* no Docker on this host */ }
  return { removed, bytes };
}

/** Twice the longest deadline a trial container runs under: a merge trial at the most shares the host allows, or a worker verification (GY-3186). */
export const trialContainerMaxAgeMs = (run: Pick<MasterConfig, 'run'>['run']) =>
  2 * Math.max(trialShareAllowance(run.mergeWriter?.parallel ?? defaultMergeWriterParallel).timeoutMs, workerVerificationTimeoutMs);

/**
 * GY-3186: every cycle, stops (removes) a running `mainworks-trial-` container whose checkout (its working
 * directory) is gone or that has run past `maxAgeMs` — a trial nothing will end any more. What it stopped, by name.
 */
export async function stopOrphanTrialContainers(run: ChildRun, maxAgeMs: number, now = Date.now()): Promise<string[]> {
  const docker = async (args: string[]) => String(await run('docker', args, { timeoutMs: 20_000 })).split('\n').map(line => line.trim()).filter(Boolean);
  const stopped: string[] = [];
  try {
    const names = (await docker(['ps', '--filter', 'name=^mainworks-trial-', '--filter', 'status=running', '--format', '{{.Names}}'])).filter(name => name.startsWith('mainworks-trial-'));
    if (!names.length) return stopped;
    for (const line of await docker(['inspect', '--format', '{{.Name}}\t{{.State.StartedAt}}\t{{.Config.WorkingDir}}', ...names])) {
      const [name, startedAt, workdir] = line.replace(/^\//, '').split('\t');
      if (!name?.startsWith('mainworks-trial-') || (workdir && existsSync(workdir) && now - Date.parse(startedAt ?? '') <= maxAgeMs)) continue;
      try { await docker(['rm', '--force', '--volumes', name]); stopped.push(`container ${name}`); } catch { /* the next */ }
    }
  } catch { /* no Docker on this host: no trial container to stop */ }
  return stopped;
}

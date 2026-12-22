// Concern: host verification slots — the per-host bound on concurrent full suites and type checks, and the PATH wrapper sessions run them through.
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, fstatSync, openSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { ChildProcessError, inheritedVariables, runChild } from '../child-runner.js';
import { randomUUID } from 'node:crypto';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpuCelsius, heatReading, heatWindowMs, trialHotCelsius } from '../merge-writer/trial-load.js';
import { machineName } from '../model/machine-load.js';
import { setting } from '../setting.js';
import { flockCommand } from '../flock.js';
import {
  heavyDrainLine, heavyJobLimit, heavyJobsDirectory, projectVariable, readHeavyDrain, readJson, readStrictCap, slotsDirectoryVariable, writeJsonAtomic,
} from './verification-budget.js';
export {
  defaultHeavyJobs, fixedHeavyJobLimit, heavyDrainDirectory, heavyDrainFile, heavyDrainLine, heavyJobBudget,
  heavyJobLimit, heavyJobsDirectory, hostHeavyJobsDirectory, hostsWithSlots, imbalanceLine, joinHostHeavyBudget,
  liftHeavyJobLimit, limitFile, machineSlots, machinesFile, projectVariable, readHeavyDrain, readMachines,
  readStrictCap, requestHeavyDrain, resumeHeavyDrain, setStrictCap, slotsDirectoryVariable, strictCapFile,
  writeMachines, type HeavyDrain, type Machine, type StrictCap,
} from './verification-budget.js';
import { hostSlot, hostTrialSlot, readHostActivity, tryTakeHostTrialSlot, tryTakeOffloadHostTrialSlot } from './host-trial-slots.js';
export {
  clearBuilderWait, hostShardRoom, hostSlot, hostTrialSlot, hostTrialSteps, readyTrialHosts, reclaimIdleHostSlots, remoteTrialSlots, shardsOnHost,
  sweepExtraShouldYield, sweepLabel, takeHostLaneSlot, takeHostSlot, takeIdleSlot, takeSweepSlot, totalTrialBudget, trialsOnHost, tryTakeHeavySlot, tryTakeHostTrialSlot, tryTakeIdleHostTrialSlot, tryTakeOffloadHostTrialSlot,
  type IdleTrialSlotOptions,
} from './host-trial-slots.js';

/**
 * Shared per-host heavy-job budget (GY-612, GY-3290): `limit` ordinary slots (or scaled share, GY-3528)
 * plus `gateSlot` (GY-3450), atomic `slot-N` dirs with flock-locked `owner.json` and fair `queue/` (GY-3460).
 */

export const heldVariable = 'MAINWORKS_VERIFICATION_SLOT_HELD', verificationHostVariable = 'MAINWORKS_VERIFICATION_HOST';
/** Slot numbers from here up are declarations (a trial's shard files), never part of the limit. */
export const declarationSlot = 1000;
/** GY-3450: the deploy path's reserved slot, beside the limit. */
export const gateSlot = declarationSlot - 1;
/** The memory one running suite file is planned at (GY-1821). */
export const bytesPerSuiteFile = 3 * 2 ** 28;

export interface SlotOwner { identity?: string; locked?: true; /** GY-4026: the image and build-cache reclaim — no other job takes a slot while it holds one. */ exclusive?: true; ticket?: string; pid: number; label: string; project?: string; /** GY-3528: the host a placed shard runs on. */ host?: string; /** GY-4640: the step this slot is held for and when that step started. */ step?: string; stepSince?: string; cwd: string; at: string; /** The in-flight suite files the holder declared (`declareSlotFiles`, GY-1821). */ files?: number }
export interface HeldSlot { slot: number; path: string; host?: string; release: () => void }
export interface AcquireOptions {
  directory: string; label: string; project?: string; step?: string;
  /** Fixed limit; absent, the host's `limit` file is read at every attempt. */
  slots?: number;
  onWait?: (line: string) => void;
  signal?: AbortSignal;
  pollMs?: number; firstSlot?: number; files?: number;
  /** Wait while drained (`master drain`, GY-3304); deploy path (`reserved`, GY-3450) takes gateSlot first; a deploy (GY-4834) goes before the batch gate, one queueing during its take included (GY-5224). */
  drainable?: boolean; reserved?: boolean | 'deploy';
  /** Sensors for strict-cap heat wait (GY-3446); `preferHost` tries build machines first (GY-4176). */
  hwmon?: string; preferHost?: boolean;
  /** Test seam before reading the live queue (GY-4286), and before the post-take read of a non-deploy reserved take (GY-5224). */
  onBeforeQueueRead?: () => Promise<void> | void;
}

// flock locks the inherited open file description; this process retains its fd after
// the short-lived utility exits. The kernel releases it on death, across PID namespaces.
const identity = randomUUID();
export const slotPath = (directory: string, slot: number) => join(directory, `slot-${slot}`);
const inferSlotStep = (label: string): string =>
  /^test merge /.test(label) ? 'merge trial'
    : /^worker verification /.test(label) ? 'worker verification'
      : /^preview build /.test(label) ? 'preview build'
        : /^deploy build /.test(label) ? 'deploy build'
          : /^deploy restart /.test(label) ? 'deploy restart'
            : /^deploy /.test(label) ? 'deploy'
              : label;
export const makeOwner = (label: string, { project, step, stepSince, ...extra }: Partial<SlotOwner> = {}): SlotOwner => {
  const at = new Date().toISOString();
  return { identity, locked: true, pid: process.pid, label, cwd: process.cwd(), at, ...extra, ...(project ? { project } : {}), step: step || inferSlotStep(label), stepSince: stepSince ?? at };
};
const isOwnOwner = (owner: SlotOwner | null | undefined, pid = process.pid) => owner?.identity === identity && owner.pid === pid;
async function lock(fd: number): Promise<boolean> {
  try { await runChild(...flockCommand(null), { extraFds: [fd] }); return true; }
  catch (error) { if (error instanceof ChildProcessError && error.status === 1 && !error.timedOut) return false; throw error; }
}
async function withFileLock<T>(file: string, flags: string, body: (fd: number, locked: boolean) => T, swallowLockError = false): Promise<T | null> {
  let fd: number;
  try { fd = openSync(file, flags); } catch { return null; }
  try { return body(fd, swallowLockError ? await lock(fd).catch(() => false) : await lock(fd)); } finally { closeSync(fd); }
}
async function placeLocked(pending: string, file: string, dest: string, content: string, label: string): Promise<number> {
  const fd = openSync(file, 'wx+');
  try {
    if (!await lock(fd)) throw new Error(`new ${label} is locked`);
    writeFileSync(fd, content);
    renameSync(pending, dest);
    return fd;
  } catch (error) { closeSync(fd); rmSync(pending, { recursive: true, force: true }); throw error; }
}
const sameOwnerInode = (fd: number, path: string) => {
  const opened = fstatSync(fd), current = statSync(join(path, 'owner.json'), { throwIfNoEntry: false });
  return !!current && opened.ino === current.ino && opened.dev === current.dev;
};
const detachSlot = (path: string, tag: string) => { const tomb = `${path}.${tag}`; renameSync(path, tomb); rmSync(tomb, { recursive: true, force: true }); };
export const readOwner = (path: string): SlotOwner | null => {
  const owner = readJson<SlotOwner>(join(path, 'owner.json'));
  if (!owner) return null;
  const files = readJson<unknown>(join(path, 'files.json'));
  return Number.isInteger(files) && (files as number) >= 1 ? { ...owner, files: files as number } : owner;
};

export type HeldEntry = { slot: number; owner: SlotOwner | null };
/** The slots held now, with their owners. */
export function heldSlots(directory: string, includeReclaimed = false): HeldEntry[] {
  let names: string[] = [];
  try { names = readdirSync(directory); } catch { return []; }
  return names.flatMap(name => {
    const match = /^slot-(\d+)$/.exec(name);
    if (!match) return [];
    const path = join(directory, name), owner = readOwner(path);
    return !includeReclaimed && owner && readHostActivity(path, owner)?.reclaimed ? [] : [{ slot: Number(match[1]), owner }];
  }).sort((a, b) => a.slot - b.slot);
}
const localSlots = (directory: string) => heldSlots(directory).filter(entry => entry.slot < declarationSlot);

/** Record on the holder's own slot how many suite files it runs at once (GY-1821); best-effort. */
export function declareSlotFiles(held: HeldSlot, files: number, pid: number = process.pid): void {
  if (!(files >= 1)) return;
  try {
    if (!isOwnOwner(readOwner(held.path), pid)) return;
    // Never replace or truncate the locked inode or its ownership evidence.
    writeJsonAtomic(join(held.path, 'files.json'), Math.floor(files), false);
  } catch { /* the slot still holds the run; only the budget sharing is lost */ }
}

/** Take the owner's kernel lock before removing its reservation; another reaper cannot take it. */
const reclaimStale = async (path: string) => Boolean(await withFileLock(join(path, 'owner.json'), 'r+', (fd, locked) => {
  if (!locked || !sameOwnerInode(fd, path)) return false;
  try {
    // Old PID-only records lack kernel ownership evidence to judge across namespaces.
    if (!(JSON.parse(readFileSync(fd, 'utf8')) as SlotOwner | null)?.locked) return false;
    detachSlot(path, `stale-${randomUUID()}`);
    return true;
  } catch { return false; }
}));
/** Reclaim one slot directory if its kernel lock is no longer held. */
export const reclaimStaleSlot = (directory: string, slot: number) => reclaimStale(slotPath(directory, slot));

/** Reclaim dead slots matching `match` and return the current held slots. */
export async function reclaimStaleSlots(directory: string, match: (entry: HeldEntry) => boolean = () => true): Promise<HeldEntry[]> {
  for (const entry of heldSlots(directory, true)) if (match(entry)) await reclaimStale(slotPath(directory, entry.slot));
  return heldSlots(directory);
}

/** Reap dead reservations before budgeting, including trial declarations beyond the slot bound. */
export const othersDeclaredFiles = async (directory: string, pid: number = process.pid): Promise<number> =>
  (await reclaimStaleSlots(directory)).reduce((sum, entry) => entry.owner && !isOwnOwner(entry.owner, pid) ? sum + Math.max(0, entry.owner.files ?? 0) : sum, 0);

/** GY-3854: the slots held now without those whose process is gone. Read-only, so confined sessions see the same. */
export async function liveSlots(directory: string) {
  const live: HeldEntry[] = [];
  for (const entry of heldSlots(directory)) {
    if (!entry.owner?.locked || await withFileLock(join(slotPath(directory, entry.slot), 'owner.json'), 'r', (_, locked) => !locked, true) !== false) live.push(entry);
  }
  return live;
}

/** The heavy jobs the limit counts now: every live slot below the gate's and the declarations, dead owners' reclaimed first. */
export const running = async (directory: string) => {
  const bound = readStrictCap(directory) ? declarationSlot : gateSlot;
  return (await reclaimStaleSlots(directory)).filter(entry => entry.slot < bound);
};

/** GY-4026: a live exclusive holder (the reclaim) other than slot `mine`; a dead one is reclaimed. */
async function exclusiveHeld(directory: string, mine?: number) {
  for (const entry of heldSlots(directory)) if (entry.owner?.exclusive && entry.slot !== mine && !await reclaimStale(slotPath(directory, entry.slot))) return true;
  return false;
}

export async function tryTake(directory: string, slots: number, owner: SlotOwner, firstSlot = 0, keep?: () => boolean | Promise<boolean>): Promise<HeldSlot | null> {
  if (await exclusiveHeld(directory)) return null;
  const held = await takeFree(directory, slots, owner, firstSlot);
  // Step back if an exclusive reclaim took a slot alongside us or if our post-take bound check fails.
  if (held && ((!owner.exclusive && await exclusiveHeld(directory, held.slot)) || (keep && !await keep()))) { held.release(); return null; }
  return held;
}

/** GY-4254: one take at a time per directory in this process; concurrent shards racing for one number each spawned a lock to lose it. */
const takes = new Map<string, Promise<unknown>>();
function takeFree(directory: string, slots: number, owner: SlotOwner, firstSlot: number): Promise<HeldSlot | null> {
  const take = (takes.get(directory) ?? Promise.resolve()).then(async (): Promise<HeldSlot | null> => {
    if (firstSlot < gateSlot && (await running(directory)).length >= slots) return null;
    for (const reclaim of [false, true]) for (let slot = firstSlot; slot < firstSlot + slots; slot++) {
      const path = slotPath(directory, slot);
      if (!reclaim && existsSync(path)) continue;
      for (let attempt = 0; attempt < 2; attempt++) {
        const taking = join(directory, `.taking-${slot}-${randomUUID()}`);
        mkdirSync(taking);
        try {
          const stamped = owner.step ? { ...owner, stepSince: new Date().toISOString() } : owner;
          const fd = await placeLocked(taking, join(taking, 'owner.json'), path, JSON.stringify(stamped), 'verification owner file');
          let released = false;
          return { slot, path, release: () => {
            if (released) return;
            released = true;
            try { if (sameOwnerInode(fd, path)) detachSlot(path, `freed-${owner.pid}-${Date.now()}`); } catch { /* already removed */ } finally { closeSync(fd); }
          } };
        } catch (error) {
          if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          if (!await reclaimStale(path)) break;
        }
      }
    }
    return null;
  });
  takes.set(directory, take.catch(() => {}));
  return take;
}

const holderText = (entry: HeldEntry) => entry.owner ? `${entry.owner.label}${entry.owner.project ? ` (${entry.owner.project})` : ''}` : `slot-${entry.slot}`;
/** The line a waiting job prints: the shared capacity it waits for, and the jobs and projects that hold it. */
export function waitLine(options: Pick<AcquireOptions, 'directory' | 'slots' | 'label'>) {
  const holders = localSlots(options.directory).map(entry => `${holderText(entry)}${entry.owner ? ` [pid ${entry.owner.pid}, ${entry.owner.cwd}]` : ''}`);
  return `mainworks: ${options.label} waits for a host heavy-job slot: every Mainworks project on this host shares ${options.slots ?? heavyJobLimit(options.directory)} at once`
    + `${holders.length ? `, held by ${holders.join('; ')}` : ''}. It starts when one frees (${join(options.directory, 'limit')} sets the limit).`;
}
/** GY-4026: run `job` only while no heavy job holds a slot on this host, holding an exclusive slot meanwhile. */
export async function whileNoHeavyJob<T>(label: string, job: () => Promise<T>, directory = setting(slotsDirectoryVariable)): Promise<{ ran: T } | { heldBy: string[] }> {
  if (!directory) return { ran: await job() };
  mkdirSync(directory, { recursive: true });
  const others = async (mine?: number) => (await liveSlots(directory)).filter(entry => entry.slot !== mine).map(holderText);
  const before = await others();
  if (before.length) return { heldBy: before };
  const held = await tryTake(directory, 1, makeOwner(label, { exclusive: true, project: setting(projectVariable), step: label }));
  if (!held) return { heldBy: await others() };
  try { const after = await others(held.slot); return after.length ? { heldBy: after } : { ran: await job() }; } finally { held.release(); }
}
/** GY-3396: a test merge's heavy job, by its item key (or the batch gate's), in the words the Work page shows. */
export const testMergeLabel = (key: string) => `test merge ${key}`;
/** The same wait as a test merge's step, which the control plane bounds at 100 characters: each holder with its project, a test merge by its key (GY-5015). */
export const waitStep = (directory: string) => `waiting for a host heavy-job slot, held by ${localSlots(directory).map(entry => holderText(entry).replace(/^test merge /, '')).join(', ')}`.slice(0, 100);

/** GY-3460 / GY-3487: shared FIFO/fair queue of kernel-locked tickets in `queue/` (deploy path tier `0-`, ordinary `1-`; a deploy's ends `-deploy`, GY-4834). */
export const queueDirectory = (directory: string) => join(directory, 'queue');
async function enqueue(directory: string, options: Pick<AcquireOptions, 'reserved' | 'drainable' | 'project' | 'preferHost'>, tag = '') {
  // GY-5795: `-host` marks a job that takes a build machine's slot first (a merge trial), so the diagnostics sweep yields it that slot.
  const name = `${options.reserved ? 0 : 1}-${String(Date.now()).padStart(15, '0')}-${randomUUID()}${options.preferHost && !options.reserved ? '-host' : ''}${options.drainable ? '-drainable' : ''}${options.reserved === 'deploy' ? '-deploy' : ''}${tag}`;
  const pending = join(directory, `.ticket-${name}`), path = join(queueDirectory(directory), name);
  mkdirSync(queueDirectory(directory), { recursive: true });
  const fd = await placeLocked(pending, pending, path, options.project ?? '', 'heavy-job ticket');
  return { name, leave: () => { rmSync(path, { force: true }); closeSync(fd); } };
}
/** GY-5818: a waiting priority-0 Builder check's ticket: only other Builder checks yield to it. */
export const isPriorityBuilderTicket = (name: string) => name.endsWith('-p0-builder');
export const enqueuePriorityBuilder = (directory: string, project?: string) => enqueue(directory, { project }, '-p0-builder');
/** The live waiters in queue order, with their projects; a drained job does not hold up others while the drain stands. Priority-0 Builder checks' tickets only with `builders`. */
export async function liveWaiters(directory: string, drained: boolean, builders = false) {
  const waiters: { name: string; project: string }[] = [];
  for (const name of readdirSync(queueDirectory(directory)).sort()) {
    if ((drained && name.endsWith('-drainable')) || (!builders && isPriorityBuilderTicket(name))) continue;
    const path = join(queueDirectory(directory), name);
    await withFileLock(path, 'r', (fd, locked) => { if (locked) rmSync(path, { force: true }); else waiters.push({ name, project: readFileSync(fd, 'utf8') }); });
  }
  return waiters;
}
export const isGateSlot = (entry: HeldEntry) => entry.slot === gateSlot || entry.owner?.step === 'batch gate';
export const isBuilderTrialSlot = (entry: HeldEntry) => entry.owner?.step === 'builder trial check' || !!entry.owner?.label.startsWith('builder trial check ');
const isMergeTrialSlot = (entry: HeldEntry) => !isGateSlot(entry) && (entry.owner?.step === 'merge trial' || !!entry.owner?.label.startsWith('test merge '));
export const isTrialSlot = (entry: HeldEntry) => (entry.slot < gateSlot || (entry.slot >= hostTrialSlot && entry.slot < hostSlot)) && (isMergeTrialSlot(entry) || isBuilderTrialSlot(entry));
const isReleaseCheckSlot = (entry: HeldEntry) =>
  entry.owner?.step === 'batch gate'
  || entry.owner?.label === 'test merge batch-gate'
  || (entry.slot === gateSlot && !!entry.owner && !entry.owner.step?.startsWith('deploy') && !entry.owner.label.startsWith('deploy '));
const isBuilderCheckSlot = (entry: HeldEntry) =>
  !isReleaseCheckSlot(entry) && (isBuilderTrialSlot(entry) || entry.owner?.step === 'worker verification' || !!entry.owner?.label?.startsWith('worker verification '));

/** GY-5836: trials holding slots on `host` (`null` for the lead host), split into Builder checks, merge trials and the release check. */
export function hostTrialCounts(directory: string, host: string | null, entries = heldSlots(directory)): { builderChecks: number; mergeTrials: number; releaseCheck: number; total: number } {
  const target = host ? machineName(host) : null;
  const builder = new Set<string>(), merge = new Set<string>(), release = new Set<string>();
  for (const entry of entries) {
    const onThis = target === null
      ? entry.slot < declarationSlot && !entry.owner?.host
      : entry.slot >= hostTrialSlot && entry.slot < hostSlot && !!entry.owner?.host && machineName(entry.owner.host) === target;
    if (!onThis) continue;
    const key = entry.owner?.label ?? `slot-${entry.slot}`;
    if (isReleaseCheckSlot(entry)) release.add(key);
    else if (isBuilderCheckSlot(entry)) builder.add(key);
    else if (isMergeTrialSlot(entry)) merge.add(key);
  }
  return { builderChecks: builder.size, mergeTrials: merge.size, releaseCheck: release.size, total: builder.size + merge.size + release.size };
}

/** GY-5836: trials in use on `host` (`null` for the lead host) as one compact phrase. */
export function hostTrialsText(directory: string, host: string | null, entries = heldSlots(directory)): string {
  const { builderChecks, mergeTrials, releaseCheck, total } = hostTrialCounts(directory, host, entries);
  if (!total) return '0 trials';
  const parts = [
    ...(builderChecks ? [`${builderChecks} Builder check${builderChecks === 1 ? '' : 's'}`] : []),
    ...(mergeTrials ? [`${mergeTrials} merge trial${mergeTrials === 1 ? '' : 's'}`] : []),
    ...(releaseCheck ? [releaseCheck === 1 ? 'release check' : `${releaseCheck} release checks`] : []),
  ];
  return `${total} trial${total === 1 ? '' : 's'} (${parts.join(', ')})`;
}

/** GY-4952: active merge trials and builder trial checks holding slots (deduplicated by label so a local fallback of a remote trial counts once). */
export function activeTrialCount(directory: string, project?: string, entries = heldSlots(directory)): number {
  const labels = new Set<string>();
  for (const entry of entries) {
    if (!isTrialSlot(entry)) continue;
    if (project && entry.owner?.project && entry.owner.project !== project) continue;
    labels.add(entry.owner?.label ?? `slot-${entry.slot}`);
  }
  return labels.size;
}

/** GY-4952: active builder trial checks holding slots (deduplicated by label). */
export function activeBuilderTrialCount(directory: string, project?: string, entries = heldSlots(directory)): number {
  const labels = new Set<string>();
  for (const entry of entries) {
    if (!(entry.slot < gateSlot || (entry.slot >= hostTrialSlot && entry.slot < hostSlot))) continue;
    if (!isBuilderTrialSlot(entry)) continue;
    if (project && entry.owner?.project && entry.owner.project !== project) continue;
    labels.add(entry.owner?.label ?? `slot-${entry.slot}`);
  }
  return labels.size;
}

/** The projects queued now, oldest first, read without locking: only for the line a waiting job prints. */
const queuedProjects = (directory: string) =>
  readdirSync(queueDirectory(directory)).sort().filter(name => !isPriorityBuilderTicket(name)).flatMap(name => { try { return [readFileSync(join(queueDirectory(directory), name), 'utf8')]; } catch { return []; } });
export const isDeploy = (name: string) => name.endsWith('-deploy');
const deployQueued = async (directory: string) => (await liveWaiters(directory, false)).some(waiter => isDeploy(waiter.name));
/** GY-3487, GY-3803, GY-4834: deploys go first, then other deploy-path waiters (`0-`); within each tier, oldest waiter whose project holds none, else oldest. */
function admitted(waiters: { name: string; project: string }[], holders: string[], free: number) {
  const holding = new Map<string, number>();
  for (const project of holders) holding.set(project, (holding.get(project) ?? 0) + 1);
  const queue = [...waiters], chosen: string[] = [];
  for (let slot = 0; slot < free && queue.length; slot++) {
    const tier = (name: string) => isDeploy(name) ? 0 : name.startsWith('0-') ? 1 : 2, first = Math.min(...queue.map(waiter => tier(waiter.name)));
    const eligible = (waiter: { name: string }) => tier(waiter.name) === first;
    const fair = queue.findIndex(waiter => eligible(waiter) && !holding.get(waiter.project));
    const [next] = queue.splice(fair >= 0 ? fair : Math.max(0, queue.findIndex(eligible)), 1);
    chosen.push(next.name);
    holding.set(next.project, (holding.get(next.project) ?? 0) + 1);
  }
  return chosen;
}

export const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
export const envPollMs = (environment: NodeJS.ProcessEnv = process.env) => {
  const poll = Number(setting('VERIFICATION_POLL_MS', environment));
  return Number.isFinite(poll) && poll > 0 ? poll : undefined;
};

/** Take a slot, waiting as long as the budget is spent and behind every older waiter. */
export async function acquireVerificationSlot(options: AcquireOptions): Promise<HeldSlot> {
  const pollMs = options.pollMs ?? envPollMs() ?? 1000;
  mkdirSync(options.directory, { recursive: true });
  // A declaration beyond the bound (a running trial's shard files) or a caller fixing its own numbers does not queue.
  const ticket = options.firstSlot === undefined ? await enqueue(options.directory, options) : null;
  const owner = makeOwner(options.label, { ticket: ticket?.name, files: options.files, project: options.project, step: options.step });
  const waited = new Set<string>(), samples: [number, number][] = [];
  const notify = (key: string, line: string) => { if (!waited.has(key)) { waited.add(key); options.onWait?.(line); } };
  try {
    for (;;) {
      if (options.signal?.aborted) throw options.signal.reason;
      const drain = options.drainable ? readHeavyDrain(options.directory) : null;
      if (drain) { notify('drain', `mainworks: ${options.label} waits: ${heavyDrainLine(drain)}`); await sleep(pollMs); continue; }
      // GY-4176: a merge trial takes a free slot on a ready, cool build machine first; reserved deploy-path jobs keep their local slot.
      if (options.preferHost && !options.reserved && options.firstSlot === undefined) {
        const remote = await tryTakeHostTrialSlot(options.directory, options.label, options.project, options.step);
        if (remote) return remote;
      }
      // GY-3446 / GY-3532: under a strict cap no new job starts at the launch heat limit (120 s mean once 4 samples exist).
      const strict = readStrictCap(options.directory), sample = strict ? await cpuCelsius(options.hwmon ?? setting('HWMON')) : null, at = Date.now();
      if (sample !== null) { while (samples.length && at - samples[0]![0] >= heatWindowMs) samples.shift(); samples.push([at, sample]); }
      const heat = sample === null ? null : heatReading(samples);
      if (heat && heat.celsius >= trialHotCelsius) {
        notify('heat', `mainworks: ${options.label} waits: the host's strict heavy-job cap (until ${strict!.until}) starts nothing while the CPU ${heat.mean === null ? 'reads' : 'averages'} ${heat.celsius}C, ${trialHotCelsius}C or more`);
        await sleep(pollMs); continue;
      }
      // GY-4834: the batch gate leaves the reserved slot to a waiting deploy. GY-5224: a deploy can queue while the gate takes that slot,
      // so once the take holds it the take re-reads queue/ and steps back for the deploy.
      const yieldsToDeploys = options.reserved === true;
      const reserved = options.reserved && !strict && !(yieldsToDeploys && await deployQueued(options.directory))
        ? await tryTake(options.directory, 1, owner, gateSlot, yieldsToDeploys ? async () => { await options.onBeforeQueueRead?.(); return !await deployQueued(options.directory); } : undefined)
        : null;
      if (reserved) return reserved;
      const limit = options.slots ?? heavyJobLimit(options.directory);
      let holders = await running(options.directory), free = limit - holders.length, waiters: { name: string; project: string }[] = [];
      if (free > 0 && ticket) {
        await options.onBeforeQueueRead?.();
        const live = await liveWaiters(options.directory, !!readHeavyDrain(options.directory));
        // Re-read holders after scanning queue/: a waiter that took a slot and removed its ticket during liveWaiters must be counted (GY-4286).
        holders = await running(options.directory);
        free = limit - holders.length;
        // A holder that just renamed its slot into place may still hold its queue ticket until finally leaves (GY-3868).
        const holderTickets = new Set(holders.map(entry => entry.owner?.ticket).filter((name): name is string => !!name));
        waiters = live.filter(waiter => !holderTickets.has(waiter.name));
      }
      const project = options.project ?? '', holderProjects = holders.map(entry => entry.owner?.project ?? '');
      if (ticket && !options.reserved && !waited.has('blocked') && holderProjects.includes(project)) {
        const next = queuedProjects(options.directory).find(other => other !== project && !holderProjects.includes(other));
        if (next !== undefined) notify('blocked', `mainworks: ${options.label} waiting: ${next} holds none and is next`);
      }
      if (free > 0 && (!ticket || admitted(waiters, holderProjects, free).includes(ticket.name))) {
        const held = await tryTake(options.directory, limit, owner, options.firstSlot, () => options.firstSlot !== undefined || running(options.directory).then(live => live.length <= limit));
        if (held) return held;
      }
      // An admitted waiter ahead of us may still be running flock inside tryTake; wait until a slot is held so the line names who holds it (GY-3773).
      if (!waited.has('told')) { const line = waitLine(options); if (line.includes(', held by ')) notify('told', line); }
      await sleep(pollMs * (0.5 + Math.random()));
    }
  } finally { ticket?.leave(); }
}

const writeWait = (line: string) => { process.stderr.write(`${line}\n`); };
async function tryAcquireSlot(options: AcquireOptions): Promise<HeldSlot | null> {
  try { return await acquireVerificationSlot({ ...options, onWait: options.onWait ?? writeWait }); }
  catch (error) {
    if (options.signal?.aborted) throw error;
    process.stderr.write(`mainworks: ${options.label} runs outside the host heavy-job budget: ${options.directory} cannot be used (${error instanceof Error ? error.message : String(error)})\n`);
    return null;
  }
}

/** Take a slot for `label` when this process runs in a Mainworks session and holds none yet, or null. Releases on exit. */
export async function sessionVerificationSlot(label: string, environment: NodeJS.ProcessEnv = process.env, log?: (line: string) => void,
  options: { offload?: boolean; local?: boolean } = {}): Promise<HeldSlot | null> {
  const directory = setting(slotsDirectoryVariable, environment);
  if (!directory || setting(heldVariable, environment)) return null;
  if (options.offload) {
    const remote = await tryTakeOffloadHostTrialSlot(directory, label, setting(projectVariable, environment), label);
    if (remote) { process.once('exit', remote.release); return remote; }
    if (options.local === false) return null;
  }
  const held = await tryAcquireSlot({ directory, label, project: setting(projectVariable, environment), step: label, onWait: log, drainable: true, pollMs: envPollMs(environment) });
  if (held) process.once('exit', held.release);
  return held;
}

/** What a detached child of a job that holds a slot carries: the lock directory and the mark that it takes no slot of its own. */
export const heldJobEnvironment = (): Record<string, string> =>
  setting(slotsDirectoryVariable) ? { [slotsDirectoryVariable]: setting(slotsDirectoryVariable)!, [heldVariable]: '1', ...(setting(projectVariable) ? { [projectVariable]: setting(projectVariable)! } : {}) } : {};

type HeavyJobOptions = { onWait?: (line: string) => void; signal?: AbortSignal; until?: AbortSignal; reserved?: boolean | 'deploy'; /** GY-3446: a job that takes a slot only under a strict cap. */ strictOnly?: boolean; directory?: string; step?: string };
const heldTrialHost = new AsyncLocalStorage<string | undefined>();

async function runWithHeavySlot<T>(label: string, job: (host?: string) => Promise<T>, options: HeavyJobOptions, preferHost: boolean): Promise<T> {
  const directory = options.directory ?? setting(slotsDirectoryVariable);
  if (!directory || setting(heldVariable) || inheritedVariables.getStore()?.[heldVariable] || (options.strictOnly && !readStrictCap(directory))) {
    return job(preferHost ? heldTrialHost.getStore() : undefined);
  }
  const held = await tryAcquireSlot({ directory, label, project: setting(projectVariable), step: options.step, onWait: options.onWait, signal: options.signal, drainable: !options.reserved, reserved: options.reserved, preferHost });
  if (!held) return job(undefined);
  // GY-3449: a cancelled job (`signal`) or ended owner run (`until`) gives its slot back at once while settling.
  const ended = AbortSignal.any([options.signal, options.until].filter((signal): signal is AbortSignal => !!signal));
  if (ended.aborted) held.release(); else ended.addEventListener('abort', held.release, { once: true });
  try { return await inheritedVariables.run({ [heldVariable]: '1' }, () => preferHost ? heldTrialHost.run(held.host, () => job(held.host)) : job(undefined)); }
  finally { ended.removeEventListener('abort', held.release); held.release(); }
}

/** Run one heavy job inside the host budget: wait for a slot, run, and free it however the job ends. */
export const withHeavyJob = <T>(label: string, job: () => Promise<T>, options: HeavyJobOptions = {}): Promise<T> => runWithHeavySlot(label, () => job(), options, false);
/** GY-4176: take a heavy-job slot for a merge trial, preferring a ready build machine before falling back to this machine. */
export const acquireTrialSlot = (options: AcquireOptions): Promise<HeldSlot> => acquireVerificationSlot({ ...options, preferHost: true });
/** GY-4176: run one merge trial inside the cluster heavy-job budget, preferring a ready, cool build machine first. */
export const withTrialHeavyJob = <T>(label: string, job: (host?: string) => Promise<T>, options: HeavyJobOptions = {}): Promise<T> => runWithHeavySlot(label, job, options, true);

/** GY-3526: one heavy job made of intermittent parts; one slot covers every running part and is released when none run. */
export function sharedHeavyJob(label: string, options: HeavyJobOptions = {}) {
  type Held = { release: () => void; inherited?: Record<string, string> };
  let parts = 0, slot: Promise<Held> | null = null;
  return async <T>(part: () => Promise<T>): Promise<T> => {
    parts++;
    try {
      const { inherited } = await (slot ??= new Promise<Held>((taken, failed) => { withHeavyJob(label, () => new Promise<void>(release => taken({ release, inherited: inheritedVariables.getStore() })), options).catch(failed); }));
      return await (inherited ? inheritedVariables.run(inherited, part) : part());
    } finally {
      if (--parts === 0 && slot) { const held = slot; slot = null; (await held.catch(() => null))?.release(); }
    }
  };
}

/** Whether a command is a heavy job: a package manager's whole `test` script (or any test script under a strict cap, GY-3446). */
export function heavyCommand(command: string, args: string[], cwd = process.cwd(), strict = false) {
  if (command !== 'npm' && command !== 'pnpm') return false;
  const words = args.filter(word => !word.startsWith('-')), script = ['run', 'run-script'].includes(words[0]!) ? words.slice(1) : words;
  if (strict ? !/^(t|test)(:|$)/.test(script[0] ?? '') : !['test', 't'].includes(script[0]!) || script.length > 1) return false;
  return !existsSync(join(cwd, 'tests/helpers/run-tests.ts'));
}
/** GY-5187: whether a wrapped npm/pnpm command runs `test:affected`. */
export function isAffectedTestCommand(command: string, args: string[]) {
  if (command !== 'npm' && command !== 'pnpm') return false;
  const words = args.filter(word => !word.startsWith('-')), script = ['run', 'run-script'].includes(words[0]!) ? words.slice(1) : words;
  return script[0] === 'test:affected';
}

/** PATH without the wrapper directory, so the wrapper runs the real command. */
export const pathWithout = (path: string | undefined, directory: string) => (path ?? '').split(delimiter).filter(entry => entry && resolve(entry) !== resolve(directory)).join(delimiter);
export const onPathOf = (name: string, path: string) =>
  path.split(delimiter).map(dir => dir && join(dir, name)).find(file => !!file && existsSync(file)) ?? null;

/** The wrapper directory a session's PATH starts with: `npm` and `pnpm` scripts running bin/mainworks-verify.mjs. */
export const verificationBin = fileURLToPath(new URL('../../bin/verification', import.meta.url));
const prependVerificationBin = (path: string | undefined) => [verificationBin, pathWithout(path, verificationBin)].filter(Boolean).join(delimiter);

/** The heavy jobs holding slots now (this machine and whole trials on build machines), for master status. */
export const slotHolders = (directory: string, held = heldSlots(directory)) => held.filter(entry => entry.slot < declarationSlot || (entry.slot >= hostTrialSlot && entry.slot < hostSlot))
  .map(entry => entry.owner
    ? { label: entry.owner.label, project: entry.owner.project ?? null, host: entry.owner.host ? machineName(entry.owner.host) : 'this machine', step: entry.owner.step || inferSlotStep(entry.owner.label), stepSince: entry.owner.stepSince ?? entry.owner.at, pid: entry.owner.pid, since: entry.owner.at }
    : { label: `slot-${entry.slot}`, project: null, host: 'this machine', step: `slot-${entry.slot}`, stepSince: null, pid: null, since: null });

/** Current steps for the stall alarm; the ordinary holder list retains its reservation step. */
export const currentSlotHolders = (directory: string) => slotHolders(directory, heldSlots(directory).map(entry => {
  const progress = readJson<{ ownerAt: string; label: string; step: string; stepSince: string }>(join(slotPath(directory, entry.slot), 'step.json'));
  return entry.owner && progress && progress.ownerAt === entry.owner.at && progress.label === entry.owner.label
    ? { ...entry, owner: { ...entry.owner, step: progress.step, stepSince: progress.stepSince } } : entry;
}));

/** GY-4176: one line per running merge trial naming where it runs (`test merge GY-N on host` or `on this machine`). */
export const trialPlacementLines = (directory: string, held = heldSlots(directory)) =>
  slotHolders(directory, held).filter(holder => holder.label.startsWith('test merge ')).map(holder => `${holder.label} on ${holder.host}`);

/** The variables a session's tab carries: the host's lock directory, its project, and PATH with the wrappers first. */
export const verificationEnvironment = (project: string, environment: NodeJS.ProcessEnv = process.env): Record<string, string> =>
  ({ [slotsDirectoryVariable]: heavyJobsDirectory(environment), [projectVariable]: project, PATH: prependVerificationBin(environment.PATH) });

/** A session's tab environment with launch overrides, keeping the wrappers first on PATH when launch sets PATH. */
export function withVerificationPath(harness: Record<string, string>, launch: Record<string, string>): Record<string, string> {
  const merged = { ...harness, ...launch };
  if (setting(slotsDirectoryVariable, harness) && launch.PATH !== undefined) merged.PATH = prependVerificationBin(launch.PATH);
  return merged;
}

/** The wrapper's plan for one command: real executable, unwrapped PATH, whether it is a heavy job or test:affected, and whether a session's slot directory is set. */
export function wrappedCommand(command: string, args: string[], environment: NodeJS.ProcessEnv = process.env) {
  const path = pathWithout(environment.PATH, verificationBin), directory = setting(slotsDirectoryVariable, environment);
  return { real: onPathOf(command, path), path, session: !!directory, heavy: heavyCommand(command, args, process.cwd(), !!directory && !!readStrictCap(directory)), affected: isAffectedTestCommand(command, args) };
}

/** The label a worker verification's heavy job holds its slot under. */
export const workerVerificationLabel = (key: string) => `worker verification ${key}`;
/** GY-3528 (GY-3533): free every worker verification slot this process holds that `keep` no longer names. */
export function releaseSettledVerificationSlots(directory: string, keep: (key: string) => boolean): string[] {
  const freed: string[] = [];
  for (const entry of heldSlots(directory)) {
    const key = isOwnOwner(entry.owner) ? /^worker verification (\S+)$/.exec(entry.owner!.label)?.[1] : undefined;
    if (!key || keep(key)) continue;
    try { detachSlot(slotPath(directory, entry.slot), `freed-${process.pid}-${Date.now()}`); freed.push(key); } catch { /* already freed */ }
  }
  return freed;
}

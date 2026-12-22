// Concern: host trial-slot accounting — whole merge trials and shards placed on build machines, counted against each host's share.
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runChild } from '../child-runner.js';
import { trialHotCelsius } from '../merge-writer/trial-load.js';
import { machineName } from '../model/machine-load.js';
import { flockCommand } from '../flock.js';
import { heavyJobLimit, machineSlots, readHeavyDrain, readJson, readStrictCap, readyHosts, scaledMachines, writeJsonAtomic } from './verification-budget.js';
import {
  activeTrialCount, declarationSlot, envPollMs, gateSlot, heldSlots, isBuilderTrialSlot, isDeploy, isGateSlot, isPriorityBuilderTicket, isTrialSlot, liveWaiters, makeOwner,
  queueDirectory, readOwner, reclaimStaleSlots, running, sleep, slotPath, tryTake, type HeldEntry, type HeldSlot, type SlotOwner,
} from './verification-slots.js';

/** GY-4176: slot numbers from here up to `hostSlot` are whole merge trials placed on build machines. */
export const hostTrialSlot = 2000;
/** Slot numbers from here up are shards placed on hosts (GY-3528): each counts against its host's share, never this machine's. */
export const hostSlot = 3000;
const countHostSlots = (directory: string, host: string, min: number, max = Infinity) =>
  heldSlots(directory).filter(entry => entry.slot >= min && entry.slot < max && entry.owner?.host === host).length;
/** GY-4176: the whole merge trials every install on this machine has placed on `host` now. */
export const trialsOnHost = (directory: string, host: string) => countHostSlots(directory, host, hostTrialSlot, hostSlot);
/** The shards every install on this machine has placed on `host` now. */
export const shardsOnHost = (directory: string, host: string) => countHostSlots(directory, host, hostSlot);

/** A reservation may wait between host steps for five minutes; running steps keep it. */
const idleHostSlotMs = 5 * 60_000;
type HostActivity = { ownerAt: string; label: string; active: number; lastHostAt: string; reclaimed?: true };
const activityFile = (path: string) => join(path, 'activity.json');
export const readHostActivity = (path: string, owner: SlotOwner) => {
  const activity = readJson<HostActivity>(activityFile(path));
  return activity && activity.ownerAt === owner.at && activity.label === owner.label ? activity : null;
};
// Both reclamation and step admission change the same reservation, including across detached runners.
async function withHostAccounting<T>(directory: string, body: () => Promise<T>): Promise<T> {
  mkdirSync(directory, { recursive: true });
  const fd = openSync(join(directory, 'host-accounting.lock'), 'a+');
  try {
    await runChild(...flockCommand(30), { extraFds: [fd] });
    return await body();
  } finally { closeSync(fd); }
}
export async function reclaimIdleHostSlots(directory: string, now = Date.now()): Promise<void> {
  if (!heldSlots(directory).some(entry => entry.slot >= hostTrialSlot && entry.slot < hostSlot)) return;
  await withHostAccounting(directory, async () => {
    for (const entry of heldSlots(directory)) {
      if (entry.slot < hostTrialSlot || entry.slot >= hostSlot || !entry.owner) continue;
      const path = slotPath(directory, entry.slot), activity = readHostActivity(path, entry.owner);
      if (activity?.active || !(now - Date.parse(activity?.lastHostAt ?? entry.owner.at) >= idleHostSlotMs)) continue;
      // Stop counting the reservation; its live owner still closes its own lock directory.
      // A concurrent release/replacement cannot reclaim the replacement's capacity.
      try { writeJsonAtomic(activityFile(path), { ownerAt: entry.owner.at, label: entry.owner.label, active: 0, lastHostAt: activity?.lastHostAt ?? entry.owner.at, reclaimed: true }, false); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  });
}

/** The real host-step boundary: a reclaimed trial retakes capacity before it sends work. */
export function hostTrialSteps(directory: string | undefined, label: string, host: string | undefined, project?: string, signal?: AbortSignal, onStep?: (step: string) => void, retake?: () => Promise<void>) {
  const retaken: HeldSlot[] = [];
  let retaking: Promise<void> | null = null;
  const managed = !!directory && !!host && heldSlots(directory, true).some(entry => entry.owner?.host === host && entry.owner.label === label && (entry.owner.project ?? '') === (project ?? ''));
  const matching = () => directory && host ? heldSlots(directory).find(entry => entry.slot >= hostTrialSlot && entry.slot < hostSlot && entry.owner?.host === host && entry.owner.label === label && (entry.owner.project ?? '') === (project ?? '')) : undefined;
  const setStep = (step: string) => {
    if (!directory || !managed) return;
    const entry = matching();
    if (entry?.owner) {
      try { writeJsonAtomic(join(slotPath(directory, entry.slot), 'step.json'), { ownerAt: entry.owner.at, label, step, stepSince: new Date().toISOString() }, false); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } // reclaimed between the read and write
    }
  };
  return {
    setStep,
    async run<T>(target: string, step: string, body: () => Promise<T>): Promise<T> {
      if (!directory || !managed || target !== host) return body();
      let path: string | undefined, ownerAt: string | undefined, waited = false;
      while (!path) {
        signal?.throwIfAborted();
        await reclaimIdleHostSlots(directory);
        if (!matching() && retake) await (retaking ??= retake().finally(() => { retaking = null; }));
        path = await withHostAccounting(directory, async () => {
          let entry = matching();
          if (!entry) {
            if (retake) return undefined;
            const candidate = readyTrialHosts(directory).find(candidate => candidate.name === host && candidate.freeSlots > 0);
            if (!candidate) return undefined;
            const held = await tryTake(directory, hostSlot - hostTrialSlot, makeOwner(label, { host, project, step }), hostTrialSlot, () => trialsOnHost(directory, host!) <= candidate.slots);
            if (!held) return undefined;
            retaken.push(held);
            entry = { slot: held.slot, owner: readOwner(held.path) };
          }
          ownerAt = entry.owner?.at;
          const path = slotPath(directory, entry.slot), activity = entry.owner ? readHostActivity(path, entry.owner) : null;
          writeJsonAtomic(activityFile(path), { ownerAt, label, active: (activity?.active ?? 0) + 1, lastHostAt: new Date().toISOString() }, false);
          setStep(step);
          return path;
        });
        if (!path) { if (!waited) { waited = true; onStep?.(`waiting for a host heavy-job slot on ${machineName(target)}`); } await sleep(envPollMs() ?? 1000); }
      }
      if (waited) onStep?.(step);
      try { return await body(); }
      finally {
        await withHostAccounting(directory, async () => {
          const owner = readOwner(path!);
          if (!owner || owner.at !== ownerAt || owner.label !== label) return; // cancellation may already have returned this slot
          const activity = readHostActivity(path!, owner);
          if (activity) writeJsonAtomic(activityFile(path!), { ownerAt, label, active: activity.active - 1, lastHostAt: new Date().toISOString() }, false);
        });
      }
    },
    close() { for (const held of retaken) held.release(); },
  };
}

/**
 * GY-4176 / GY-4536: ready, cool build machines with free cores and their heavy-job trial slots.
 * Only whole trials spend a host's trial slots; shards yield to whole trials (hostShardRoom).
 * GY-4947: while this machine's load is at or over its cores, a host also gets a slot per six cores it reads free.
 */
export function readyTrialHosts(directory: string): { name: string; slots: number; freeSlots: number; freeCores: number }[] {
  const machines = scaledMachines(directory);
  if (!machines) return [];
  const local = machines[0]!, leadFull = !!local.cores && local.busy !== null && local.busy >= local.cores;
  return readyHosts(machines).flatMap(machine => {
    if (machine.celsius !== null && machine.celsius >= (machine.limit ?? trialHotCelsius)) return [];
    const freeCores = Math.max(0, machine.cores - (machine.busy ?? 0)), slots = machineSlots(machine.cores) + (leadFull ? machineSlots(freeCores) : 0);
    if (slots <= 0 || freeCores <= 0) return [];
    return [{ name: machine.name, slots, freeSlots: Math.max(0, slots - trialsOnHost(directory, machine.name)), freeCores }];
  });
}
/** GY-4176: the sum of heavy-job trial slots across ready, cool build machines. */
export const remoteTrialSlots = (directory: string) => readyTrialHosts(directory).reduce((sum, host) => sum + host.slots, 0);
/** GY-4176: total merge-trial slots across this machine and all ready, cool build machines. */
export const totalTrialBudget = (directory: string) => heavyJobLimit(directory) + remoteTrialSlots(directory);
/** GY-4176: take one heavy-job slot on a ready, cool build machine with room (most free slots, then most free cores); returns null when none has room. */
export async function tryTakeHostTrialSlot(directory: string, label: string, project?: string, step?: string): Promise<(HeldSlot & { host: string }) | null> {
  await reclaimIdleHostSlots(directory);
  await reclaimStaleSlots(directory, entry => entry.slot >= hostTrialSlot);
  for (const candidate of readyTrialHosts(directory).filter(host => host.freeSlots > 0).sort((a, b) => b.freeSlots - a.freeSlots || b.freeCores - a.freeCores)) {
    const held = await tryTake(directory, hostSlot - hostTrialSlot, makeOwner(label, { host: candidate.name, project, step }), hostTrialSlot, () => trialsOnHost(directory, candidate.name) <= candidate.slots);
    if (held) return { ...held, host: candidate.name };
  }
  return null;
}
/**
 * GY-5712: one of `host`'s heavy-job slots for a busy Lead's e2e lane sent there: one per six cores, as the catalog deals its
 * lanes, counted with the whole trials placed there, and held active until released. Null while the machine has none free.
 */
export async function takeHostLaneSlot(directory: string, host: string, label: string, project?: string): Promise<HeldSlot | null> {
  const machines = scaledMachines(directory);
  if (!machines) return { slot: -1, path: '', release: () => {} };
  const machine = readyHosts(machines).find(entry => entry.name === host), slots = machine ? machineSlots(machine.cores) : 0;
  if (!slots) return null;
  await reclaimIdleHostSlots(directory);
  await reclaimStaleSlots(directory, entry => entry.slot >= hostTrialSlot && entry.slot < hostSlot);
  return withHostAccounting(directory, async () => {
    if (trialsOnHost(directory, host) >= slots) return null;
    const held = await tryTake(directory, hostSlot - hostTrialSlot, makeOwner(label, { host, project, step: 'tests: e2e' }), hostTrialSlot, () => trialsOnHost(directory, host) <= slots);
    const owner = held && readOwner(held.path);
    if (owner) writeJsonAtomic(activityFile(held!.path), { ownerAt: owner.at, label, active: 1, lastHostAt: new Date().toISOString() }, false);
    return held;
  });
}
/** GY-5147, GY-5749: a ready, cool compute host's free trial slot whatever this machine's load, so test work leaves the lead host; null when none has one. */
export async function tryTakeOffloadHostTrialSlot(directory: string, label: string, project?: string, step?: string): Promise<(HeldSlot & { host: string }) | null> {
  return tryTakeHostTrialSlot(directory, label, project, step).catch(() => null);
}
/**
 * GY-5517, GY-5749: one try at a heavy-job slot that never waits (the dispatcher retries next cycle): with `host`, a ready
 * compute host's free slot first, else one on this machine while it has room and no job queues ahead.
 */
export async function tryTakeHeavySlot(directory: string, label: string, options: { project?: string; step?: string; host?: boolean } = {}): Promise<HeldSlot | null> {
  mkdirSync(queueDirectory(directory), { recursive: true });
  if (readHeavyDrain(directory)) return null;
  const remote = options.host ? await tryTakeHostTrialSlot(directory, label, options.project, options.step) : null;
  // A build machine's slot counts while active, never reclaimed as idle between host steps: the serve runs until release.
  if (remote) { writeJsonAtomic(activityFile(remote.path), { ownerAt: readOwner(remote.path)?.at, label, active: 1, lastHostAt: new Date().toISOString() }, false); return remote; }
  const limit = heavyJobLimit(directory), clear = async () => !(await liveWaiters(directory, false)).length;
  return await clear() ? await tryTake(directory, limit, makeOwner(label, { project: options.project, step: options.step }), 0,
    async () => (await running(directory)).length <= limit && await clear()) : null;
}
/** GY-3706: the shards `host` accepts at once — while busy cores plus placed shards and whole trials stay under cores less two. */
export function hostShardRoom(directory: string, host: string): number {
  const machines = scaledMachines(directory);
  if (!machines) return Infinity;
  const reading = readyHosts(machines).find(machine => machine.name === host);
  if (!reading || (reading.busy !== null && reading.busy > reading.cores)) return 0;
  const free = Math.max(0, Math.ceil(reading.cores - 2 - (reading.busy ?? 0) - trialsOnHost(directory, host) * 6));
  // GY-5798: its free cores count, not only the share slots other installs leave; its own share is the floor.
  return Math.max(reading.share?.shards ?? 0, free);
}
/** GY-3528: a slot on `host`'s share for one shard placed there, or null when its share is spent (never waits). */
export async function takeHostSlot(directory: string, host: string, label: string, project?: string): Promise<HeldSlot | null> {
  const share = hostShardRoom(directory, host);
  if (share === Infinity) return { slot: -1, path: '', release: () => {} };
  // Dead holders are reclaimed only when they would refuse the shard: each lock check is a process.
  const within = async (bound: number) => {
    if (shardsOnHost(directory, host) <= bound) return true;
    await reclaimStaleSlots(directory, entry => entry.slot >= hostSlot);
    return shardsOnHost(directory, host) <= bound;
  };
  if (!await within(share - 1)) return null;
  return tryTake(directory, 1000, makeOwner(label, { host, project }), hostSlot, () => within(share));
}

const gateAllowedNonGateSlots = (slots: number) => Math.floor(slots / 2);
/** GY-4969: Builder checks take at most half a machine's slots (one on a one-slot machine), so merge trials and the gate keep room. */
const builderAllowedSlots = (slots: number) => Math.max(1, Math.floor(slots / 2));
/** GY-5591: the release check's own ticket in the queue: the deploy-path tier, a deploy's aside. */
const isReleaseCheckTicket = (name: string) => name.startsWith('0-') && !isDeploy(name);
/** GY-5591: the live waiters a Builder check yields to: every one, or for a priority-0 item's check (`ahead`) every one but the release check's own — a deploy's and a merge trial's still hold it. GY-5818: a waiting priority-0 Builder check's ticket holds every other Builder check. */
async function waitersYieldedTo(directory: string, ahead?: boolean) {
  const waiters = await liveWaiters(directory, false, !ahead);
  return ahead ? waiters.filter(waiter => !isReleaseCheckTicket(waiter.name)) : waiters;
}
/** Why a Builder check yields to these waiters. */
const yieldReason = (waiters: { name: string }[]) =>
  waiters.some(waiter => isReleaseCheckTicket(waiter.name)) ? 'gate' : waiters.some(waiter => isPriorityBuilderTicket(waiter.name)) ? 'first' : 'busy';
/** GY-5591: whether the release check in flight holds its half of each machine: never over a priority-0 item's check (`ahead`). */
const gateClaims = (entries: readonly HeldEntry[], ahead?: boolean) => !ahead && entries.some(isGateSlot);
const buildersOnHost = (entries: readonly HeldEntry[], host: string) =>
  entries.filter(entry => entry.slot >= hostTrialSlot && entry.slot < hostSlot && entry.owner?.host === host && isBuilderTrialSlot(entry)).length;

export interface IdleTrialSlotOptions {
  trialCap?: number | null;
  /** Take the slot on this build machine only (a running check taking its slot back). */
  host?: string;
  /** GY-5591: a priority-0 item's check: the release check's first claim on trial slots does not hold it back. */
  ahead?: boolean;
  onReason?: (reason: 'drain' | 'gate' | 'first' | 'trialCap' | 'busy', detail?: { cap: number; active: number }) => void;
}

/** GY-4908 / GY-4952: a build machine's trial slot for a Builder's `check trial`, yielding to the batch gate (half of each machine while in flight), waiting jobs, and trialCap; never queues. GY-5591: a priority-0 item's check yields to everything but the batch gate. */
export function tryTakeIdleHostTrialSlot(directory: string, label: string, project?: string, options?: IdleTrialSlotOptions) {
  // GY-4969: one Builder take at a time per directory in this process, so two checks never both pass the half-machine bound.
  const take = (builderTakes.get(directory) ?? Promise.resolve()).then(() => takeIdleHostTrialSlot(directory, label, project, options));
  builderTakes.set(directory, take.catch(() => {}));
  return take;
}
const builderTakes = new Map<string, Promise<unknown>>();
/** GY-5795: a Builder check that found no slot says it waits (one drained or at trialCap waits for no slot), so the diagnostics sweep leaves it the next freed slot. */
async function takeIdleHostTrialSlot(directory: string, label: string, project?: string, options?: IdleTrialSlotOptions) {
  let reason: Parameters<NonNullable<IdleTrialSlotOptions['onReason']>>[0] | null = null;
  const held = await idleHostTrialSlot(directory, label, project, { ...options, onReason: (why, detail) => { reason = why; options?.onReason?.(why, detail); } });
  if (held || reason === 'drain' || reason === 'trialCap') clearBuilderWait(directory, label, project);
  else { mkdirSync(builderWaitsDirectory(directory), { recursive: true }); writeFileSync(builderWaitFile(directory, label, project), project ?? ''); }
  return held;
}
async function idleHostTrialSlot(directory: string, label: string, project?: string, options?: IdleTrialSlotOptions) {
  mkdirSync(queueDirectory(directory), { recursive: true });
  if (readHeavyDrain(directory)) { options?.onReason?.('drain'); return null; }
  const waiters = await waitersYieldedTo(directory, options?.ahead);
  if (waiters.length) {
    options?.onReason?.(yieldReason(waiters));
    return null;
  }
  await reclaimIdleHostSlots(directory);
  const live = await reclaimStaleSlots(directory);
  const cap = options?.trialCap ?? null;
  if (cap !== null) {
    const active = activeTrialCount(directory, project, live);
    if (active >= cap) { options?.onReason?.('trialCap', { cap, active }); return null; }
  }
  const gateInFlight = gateClaims(live, options?.ahead);
  for (const candidate of readyTrialHosts(directory).filter(host => host.freeSlots > 0 && (!options?.host || host.name === options.host)).sort((a, b) => b.freeSlots - a.freeSlots || b.freeCores - a.freeCores)) {
    if (!builderRoom(directory, live, candidate, 0, options?.ahead)) continue;
    const held = await tryTake(directory, hostSlot - hostTrialSlot, makeOwner(label, { host: candidate.name, project, step: 'builder trial check' }), hostTrialSlot, async () => {
      if (readHeavyDrain(directory) || (await waitersYieldedTo(directory, options?.ahead)).length) return false;
      const current = heldSlots(directory);
      if (!builderRoom(directory, current, candidate, 1, options?.ahead)) return false;
      if (cap !== null && activeTrialCount(directory, project, current) > cap) return false;
      return true;
    });
    if (held) return { ...held, host: candidate.name };
  }
  options?.onReason?.(gateInFlight ? 'gate' : 'busy');
  return null;
}
/** Whether a Builder check may hold a slot on `candidate` beside `entries` (`taken`: 1 once its own slot is among them): the release check's half and the Builders' half bound it. */
function builderRoom(directory: string, entries: readonly HeldEntry[], candidate: { name: string; slots: number }, taken: 0 | 1, ahead?: boolean) {
  const allowed = gateClaims(entries, ahead) ? gateAllowedNonGateSlots(candidate.slots) : candidate.slots;
  return trialsOnHost(directory, candidate.name) - taken < allowed && buildersOnHost(entries, candidate.name) - taken < builderAllowedSlots(candidate.slots);
}

/** GY-5795: Builder checks waiting for a build machine, one file per project+label, fresh for four of their 15-second polls. */
const builderWaitsDirectory = (directory: string) => join(directory, 'builder-waits');
const builderWaitFile = (directory: string, label: string, project?: string) => {
  const scope = createHash('sha1').update(`${project ?? ''}\0${label}`).digest('hex').slice(0, 12);
  return join(builderWaitsDirectory(directory), `${label.replace(/[^\w.-]/g, '_')}-${scope}`);
};
export const clearBuilderWait = (directory: string, label: string, project?: string) => { rmSync(builderWaitFile(directory, label, project), { force: true }); };
const builderWaitMs = 60_000;
/** Whether a Builder check waits now; a check that ended without a slot (its lease lost) leaves a stale file, removed here. */
const builderWaiting = (directory: string) => {
  let waiting = false;
  try {
    for (const name of readdirSync(builderWaitsDirectory(directory))) {
      const path = join(builderWaitsDirectory(directory), name);
      try { if (Date.now() - statSync(path).mtimeMs < builderWaitMs) waiting = true; else rmSync(path, { force: true }); } catch { /* taken meanwhile */ }
    }
  } catch { /* no check has waited */ }
  return waiting;
};
const sweepQueueYields = async (directory: string) =>
  !!readHeavyDrain(directory) || (await liveWaiters(directory, false)).some(waiter => waiter.name.startsWith('0-') || waiter.name.includes('-host'));
/** GY-5795: whether an extra sweep slot must yield now: heavy work is drained, a deploy/release check/merge trial queues, the release check runs, or a Builder check waits. Read-only, as it is asked every second while the sweep holds more than one slot. */
export async function sweepExtraShouldYield(directory: string): Promise<boolean> {
  if (await sweepQueueYields(directory)) return true;
  return builderWaiting(directory) || gateClaims(heldSlots(directory));
}
/** GY-5795: the diagnostics sweep's label on the slots it holds. */
export const sweepLabel = 'diagnostics sweep';
/**
 * GY-5795: one build-machine slot for the diagnostics sweep at the lowest priority: it takes a free slot only while no merge trial, deploy or release check
 * queues, within the release check's half of each machine while it runs, and while no waiting Builder check could take that slot. With `extra`, takes a slot
 * only while nothing waits and no release check runs. With `hosts`, only on one of them. It waits while a build machine is ready (not away, under its heat limit,
 * its load within its cores, big enough for a trial slot), however busy; null at once when none is (the sweep then runs here as before), or with `once` when none is free now.
 */
export async function takeSweepSlot(directory: string, project?: string, options: { signal?: AbortSignal; pollMs?: number; once?: boolean; extra?: boolean; hosts?: readonly string[] } = {}): Promise<(HeldSlot & { host: string }) | null> {
  const named = (name: string) => !options.hosts || options.hosts.some(host => machineName(host) === machineName(name));
  const anyReady = () => readyHosts(scaledMachines(directory) ?? []).some(machine => named(machine.name)
    && machineSlots(machine.cores) > 0 && (machine.celsius === null || machine.celsius < (machine.limit ?? trialHotCelsius)) && (machine.busy ?? 0) <= machine.cores);
  mkdirSync(queueDirectory(directory), { recursive: true });
  const room = (entries: readonly HeldEntry[], host: { name: string; slots: number }, taken: 0 | 1) =>
    trialsOnHost(directory, host.name) - taken < (gateClaims(entries) ? gateAllowedNonGateSlots(host.slots) : host.slots);
  // Whether a waiting Builder check could take this slot (excluding the sweep's own non-builder `taken` slot).
  const builderCouldTake = (entries: readonly HeldEntry[], host: { name: string; slots: number }, taken: 0 | 1) =>
    room(entries, host, taken) && buildersOnHost(entries, host.name) < builderAllowedSlots(host.slots);
  for (;;) {
    options.signal?.throwIfAborted();
    if (!anyReady()) return null;
    if (!await sweepQueueYields(directory)) {
      await reclaimIdleHostSlots(directory);
      const live = await reclaimStaleSlots(directory), builders = builderWaiting(directory);
      const hosts = readyTrialHosts(directory).filter(host => named(host.name));
      if (!(options.extra && (builders || gateClaims(live)))) {
        for (const candidate of hosts.filter(host => room(live, host, 0) && !(builders && builderCouldTake(live, host, 0))).sort((a, b) => b.freeSlots - a.freeSlots || b.freeCores - a.freeCores)) {
          const held = await tryTake(directory, hostSlot - hostTrialSlot, makeOwner(sweepLabel, { host: candidate.name, project, step: sweepLabel }), hostTrialSlot,
            async () => {
              if (await sweepQueueYields(directory)) return false;
              const current = heldSlots(directory), waiting = builderWaiting(directory);
              if (options.extra && (waiting || gateClaims(current))) return false;
              return room(current, candidate, 1) && !(waiting && builderCouldTake(current, candidate, 1));
            });
          const owner = held && readOwner(held.path);
          // Held active until released: an idle-reservation reclaim never stops counting it.
          if (owner) { writeJsonAtomic(activityFile(held!.path), { ownerAt: owner.at, label: sweepLabel, active: 1, lastHostAt: new Date().toISOString() }, false); return { ...held!, host: candidate.name }; }
        }
      }
    }
    if (options.once) return null;
    await sleep(options.pollMs ?? envPollMs() ?? 1000);
  }
}

/** GY-4908 / GY-4952: a slot on this machine for a `check trial`'s local part, yielding to the batch gate (half of this machine while in flight), waiting jobs, and trialCap; it never queues. GY-5591: a priority-0 item's check yields to everything but the batch gate. */
export async function takeIdleSlot(directory: string, label: string, project?: string, signal?: AbortSignal, pollMs = 1000,
  options?: { trialCap?: number | null | (() => number | null); onWait?: (line: string) => void; ahead?: boolean }): Promise<HeldSlot> {
  mkdirSync(queueDirectory(directory), { recursive: true });
  const waited = new Set<string>();
  const notify = (key: string, line: string) => { if (!waited.has(key)) { waited.add(key); options?.onWait?.(line); } };
  for (;;) {
    if (signal?.aborted) throw signal.reason;
    if (!readHeavyDrain(directory)) {
      const waiters = await waitersYieldedTo(directory, options?.ahead);
      if (waiters.length) {
        const reason = yieldReason(waiters);
        if (reason === 'gate') notify('gate', 'waiting for the release check: it has first claim on trial slots');
        else if (reason === 'first') notify('first', 'waiting for a free trial slot: a priority-0 fix goes first');
        else notify('busy', 'waiting for a free trial slot: merge trials go first');
      } else {
        const live = await reclaimStaleSlots(directory);
        const cap = typeof options?.trialCap === 'function' ? options.trialCap() : (options?.trialCap ?? null);
        const alreadyCounted = live.some(entry => isTrialSlot(entry) && entry.owner?.label === label && (!project || !entry.owner?.project || entry.owner.project === project));
        const active = activeTrialCount(directory, project, live);
        if (cap !== null && !alreadyCounted && active >= cap) {
          notify('trialCap', `waiting for a trial slot: trialCap (${cap}) is reached by ${active} running trial${active === 1 ? '' : 's'}`);
        } else {
          const limit = heavyJobLimit(directory);
          const bound = readStrictCap(directory) ? declarationSlot : gateSlot;
          const localRunning = live.filter(entry => entry.slot < bound);
          const gateInFlight = gateClaims(live, options?.ahead);
          const nonGateRunning = localRunning.filter(entry => !isGateSlot(entry)).length;
          const allowedNonGate = gateInFlight ? gateAllowedNonGateSlots(limit) : limit;
          if (localRunning.length < limit && nonGateRunning < allowedNonGate && localRunning.filter(isBuilderTrialSlot).length < builderAllowedSlots(limit)) {
            const held = await tryTake(directory, limit, makeOwner(label, { project, step: 'builder trial check' }), 0, async () => {
              if (readHeavyDrain(directory) || (await waitersYieldedTo(directory, options?.ahead)).length) return false;
              const current = heldSlots(directory);
              const currentBound = readStrictCap(directory) ? declarationSlot : gateSlot;
              const currentLocal = current.filter(entry => entry.slot < currentBound);
              if (currentLocal.length > limit || currentLocal.filter(isBuilderTrialSlot).length > builderAllowedSlots(limit)) return false;
              if (gateClaims(current, options?.ahead) && currentLocal.filter(entry => !isGateSlot(entry)).length > gateAllowedNonGateSlots(limit)) return false;
              const currentCap = typeof options?.trialCap === 'function' ? options.trialCap() : (options?.trialCap ?? null);
              if (currentCap !== null && activeTrialCount(directory, project, current) > currentCap) return false;
              return true;
            });
            if (held) return held;
          } else if (gateInFlight) {
            notify('gate', 'waiting for the release check: it has first claim on trial slots');
          } else {
            notify('busy', 'waiting for a free trial slot: merge trials go first');
          }
        }
      }
    }
    await sleep(pollMs);
  }
}

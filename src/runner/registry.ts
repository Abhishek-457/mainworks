import { closeSync, existsSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { cancelScratchRuns, piRunner, processIdentity, readRunMeta, runAlive } from './pi.js';
import { runRecord, runRecordSchema, type Run, type RunOptions, type RunRecord, type RunResult, type Runner } from './types.js';
import { stateDirectory } from '../install/layout.js';
import { quotaTestConcurrency, sessionCpuQuota } from '../session-share.js';

/**
 * The runs this process started (GY-169). A headless run has no pane, so Herdr cannot list it;
 * the loop reads it through the headless SessionInventory source. A
 * live run reads as a working session under its session name; an ended one, and a run this process
 * never started, is absent: the same "gone" a closed pane is, judged by the same supervision. An
 * ended run's record stays readable here for a while after.
 *
 * The registry is also on disk (GY-453): a run started with a loop root gets a directory under
 * `.mainworks/runs/` holding its output, its exit, who owns it (`owner.json`: its name, role,
 * work, subject and what its role needs to apply its result) and, once applied, its record. A run is
 * detached from the process that started it, so a restart leaves it running; the restarted process
 * adopts every run still live there (`adoptRuns`), keeps waiting on it, and applies its result once.
 */
export type RunRole = 'producer' | 'reviewer' | 'worker';
export interface RegisteredRun {
  name: string;
  role: RunRole;
  work: string;
  /** The ledger record id the run answers. */
  subject: string;
  /** The runtime the inventory names for it; `pi` unless the run says otherwise (a headless review's own runtime). */
  agent?: string;
  /** GY-5432: the launch profile's configured agentName and registry account, when a worker's session name is derived from the chosen runtime/account. */
  profileAgentName?: string;
  account?: string | null;
  run: Run<unknown>;
  /** The managed directory the run works in, when it was given one (GY-391). */
  checkout?: string;
  /** Filled in when the run ends and its payload was applied. */
  record: RunRecord | null;
  endedAt: number | null;
}

const retentionMs = 30 * 60_000;
const runs = new Map<string, RegisteredRun>();
/** Every run this process watches until it ends. */
const watched = new Set<Run<unknown>>();

const prune = (now = Date.now()) => { for (const [name, entry] of runs) if (entry.endedAt !== null && now - entry.endedAt > retentionMs) runs.delete(name); };

/** Register a run under its session name; `watch` also counts it among the runs a stop leaves running, detached (`detachRuns`). */
export function registerRun(entry: Omit<RegisteredRun, 'record' | 'endedAt'>, watch = false) {
  prune();
  const live = runs.get(entry.name);
  if (live && live.endedAt === null) throw new Error(`A ${live.role} run named ${entry.name} is already running for ${live.work}`);
  const registered: RegisteredRun = { ...entry, record: null, endedAt: null };
  runs.set(entry.name, registered);
  if (watch) watched.add(entry.run);
  return registered;
}
export function endRun(name: string, record: RunRecord) {
  const entry = runs.get(name);
  if (entry) { watched.delete(entry.run); Object.assign(entry, { record, endedAt: Date.now() }); }
}
export const registeredRun = (name: string) => { prune(); return runs.get(name) ?? null; };
export const liveRun = (name: string) => { const entry = registeredRun(name); return entry && entry.endedAt === null ? entry : null; };
/** Every registered run this process is watching that has not ended. */
export const liveRuns = () => { prune(); return [...runs.values()].filter(entry => entry.endedAt === null); };
/**
 * GY-5512: launches this process is still preparing — a product review builds and captures its head
 * before its run starts — by session name, with the runtime they will run. The dispatch tick no
 * longer waits for them, so the next tick reads them as live sessions rather than lost ones.
 */
const preparing = new Map<string, string>();
export const preparingLaunches = () => [...preparing.entries()].filter(([name]) => !liveRun(name)).map(([name, agent]) => ({ name, agent }));
export const isPreparing = (name: string) => preparing.has(name);
export async function whilePreparing<T>(name: string, agent: string, launch: () => Promise<T>): Promise<T> {
  preparing.set(name, agent);
  try { return await launch(); } finally { preparing.delete(name); }
}
/** A live worker run occupying `profile`, whether registered under `profile.agentName` or a runtime-derived session name (GY-5432). */
export const liveProfileRun = (profile: { agentName: string }) =>
  liveRun(profile.agentName) ?? liveRuns().find(entry => entry.role === 'worker' && entry.profileAgentName === profile.agentName) ?? null;
/**
 * GY-3401: the test parallelism a session launched now gets — the host's cores shared among the
 * sessions already running, never below two. Exported to the session as VITEST_MAX_WORKERS, which
 * `npm test` (tests/helpers/run-tests.ts) takes as its --test-concurrency, and as PLAYWRIGHT_WORKERS,
 * which playwright.config takes as its workers (GY-3436). GY-5059: never more than the session scope's CPUQuota allows.
 */
export const sessionTestBudget = (cores = availableParallelism(), running = liveRuns().length) =>
  Math.min(quotaTestConcurrency(sessionCpuQuota(cores)), Math.max(2, Math.floor(cores / Math.max(1, running))));

/** Test seam: forget every run. */
export function clearRuns() { for (const entry of runs.values()) if (entry.endedAt === null) entry.run.cancel('the registry was cleared'); runs.clear(); watched.clear(); }
/**
 * What this process's exit does to its runs, and a test's simulated restart: stop watching every
 * run and forget it, without a signal to any of them. They keep running, and `adoptRuns` finds them.
 * A run outside the run registry (triage, diagnosis) has nothing to adopt it, so it is cancelled
 * instead: it ends with this process, as it did before runs were detached.
 */
export function detachRuns() {
  cancelScratchRuns();
  const left = [...watched];
  for (const run of left) { run.detach?.(); if (run.directory) releaseRunWatch(run.directory); }
  watched.clear(); runs.clear();
  return left.length;
}

// ---- The registry on disk -------------------------------------------------------------------------

export const runsDirectory = (root: string) => resolve(stateDirectory(root), 'runs');
export const runOwnerSchema = z.object({
  version: z.literal(1), name: z.string().min(1).max(200), role: z.enum(['producer']), work: z.string().min(1).max(200), subject: z.string().min(1).max(200),
  /** What the role needs to apply the run's result after a restart: never a credential, only where to read one. */
  context: z.record(z.string(), z.unknown()).default({}),
  startedAt: z.string().max(40),
}).strict();
export type RunOwner = z.infer<typeof runOwnerSchema>;
const ownerFile = (directory: string) => join(directory, 'owner.json');
const recordFile = (directory: string) => join(directory, 'record.json');
const claimFile = (directory: string) => join(directory, 'apply.claim');
const watchFile = (directory: string) => join(directory, 'watch.claim');

export function writeRunOwner(directory: string, owner: Omit<RunOwner, 'version'>) {
  writeFileSync(ownerFile(directory), JSON.stringify(runOwnerSchema.parse({ version: 1, ...owner })), { mode: 0o600 });
}
export function readRunOwner(directory: string): RunOwner | null {
  try { return runOwnerSchema.parse(JSON.parse(readFileSync(ownerFile(directory), 'utf8'))); } catch { return null; }
}
export function readEndedRecord(directory: string): RunRecord | null {
  try { return runRecordSchema.parse(JSON.parse(readFileSync(recordFile(directory), 'utf8'))); } catch { return null; }
}

/** This process, named so that a later process given the same pid is never taken for it. */
const self = () => `${process.pid}:${processIdentity(process.pid) ?? ''}`;
/** One watcher of a run in this process: a claim names the process and the watcher, so neither a restart nor a second watcher applies twice. */
const claimant = () => `${self()}:${randomUUID()}`;
/** Whether the process a claim names is still that process: its pid is alive and, where recorded, started when it did. */
const holderAlive = (claim: string) => {
  const [pid, identity] = claim.split(':'), holder = Number(pid);
  if (!Number.isInteger(holder) || holder <= 0) return false;
  // A claim written before the identity was recorded names the pid and a watcher id only.
  return runAlive({ pid: holder, identity: claim.split(':').length >= 3 && identity ? identity : null });
};
/** Takes a claim file for this process; a claim whose process is gone is taken over. `held` when another live process has it. */
function takeClaim(file: string, content: string): 'taken' | 'mine' | 'held' {
  const take = () => { const fd = openSync(file, 'wx', 0o600); try { writeSync(fd, content); } finally { closeSync(fd); } };
  try { take(); return 'taken'; }
  catch (error: any) { if (error?.code !== 'EEXIST') throw error; }
  let holder = '';
  try { holder = readFileSync(file, 'utf8'); } catch { /* removed meanwhile: retried below */ }
  if (holder && holder.startsWith(`${self()}:`)) return 'mine';
  if (holder && holderAlive(holder)) return 'held';
  rmSync(file, { force: true });
  try { take(); return 'taken'; } catch { return 'held'; }
}

/**
 * Claim the watch of a run for this process (GY-453): exactly one live process — a loop or an
 * executor — watches each run, so adoption never has two processes waiting on one run. A launch
 * claims its run before its owner is written, so no adopter elsewhere sees an unwatched run in
 * between; an adopter takes only a run nobody live is watching. A crashed watcher's claim is taken
 * over; a planned shutdown gives its claims back (`detachRuns`). False when another process has it.
 */
export function claimRunWatch(directory: string) { return takeClaim(watchFile(directory), `${self()}:watch`) === 'taken'; }
function releaseRunWatch(directory: string) {
  try { if (readFileSync(watchFile(directory), 'utf8').startsWith(`${self()}:`)) rmSync(watchFile(directory), { force: true }); } catch { /* not held */ }
}

/**
 * Apply a run's result at most once, whoever watches it (GY-453). The first watcher to claim the
 * run applies it and records it; any other — a second watcher, or a loop that adopted the run while
 * the first was still applying — applies nothing. A claim whose process is gone without a record
 * (it died mid-apply) is taken over, since nothing was recorded as applied.
 */
export async function applyOnce(directory: string | undefined, apply: () => Promise<RunRecord>): Promise<RunRecord | null> {
  if (!directory) return apply();
  if (existsSync(recordFile(directory))) return null;
  const claimed = takeClaim(claimFile(directory), claimant());
  // Held by another live watcher, or by another watcher in this process: that one applies it.
  if (claimed !== 'taken' || existsSync(recordFile(directory))) return null;
  const record = await apply();
  writeFileSync(recordFile(directory), JSON.stringify(record), { mode: 0o600 });
  return record;
}

/** Ended runs are kept this long on disk, for the record, then removed. */
export const runDirectoryRetentionMs = 24 * 60 * 60_000;
/** Every run directory under the registry with its owner and, when it has ended, its record. */
export function listRunDirectories(runsRoot: string) {
  let names: string[];
  try { names = readdirSync(runsRoot); } catch { return []; }
  return names.map(name => join(runsRoot, name)).flatMap(directory => {
    const owner = readRunOwner(directory);
    return owner ? [{ directory, owner, record: readEndedRecord(directory) }] : [];
  });
}
/**
 * Whether a run for this subject has a directory under the registry with no record yet: detached
 * from whoever launched it, so its launcher being gone says nothing about it — adoption watches it
 * and resolves it as lost itself if its process is gone (`adoptRuns`).
 */
export function unendedRunOnDisk(root: string, subject: string) {
  return listRunDirectories(runsDirectory(root)).some(({ owner, record }) => owner.subject === subject && !record);
}
/** Removes ended runs past their retention, and directories no owner was ever written to. */
export function pruneRunDirectories(runsRoot: string, now = Date.now()) {
  let names: string[];
  try { names = readdirSync(runsRoot); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    const directory = join(runsRoot, name);
    try {
      const age = now - statSync(directory).mtimeMs, record = readEndedRecord(directory), owner = readRunOwner(directory), meta = readRunMeta(directory);
      const stale = record ? now - Date.parse(record.endedAt ?? record.startedAt) > runDirectoryRetentionMs
        : !owner && age > runDirectoryRetentionMs && !(meta && runAlive(meta));
      if (stale) { rmSync(directory, { recursive: true, force: true }); removed++; }
    } catch { /* one unreadable directory never stops the rest */ }
  }
  return removed;
}

export type Applied = RunRecord['applied'][number];
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Watch a run registered under its session name and apply its result once when it ends. Shared by
 * a run's start and its adoption after a restart: the same registration, the same single apply.
 */
export function superviseRun<T>(input: { runner: Pick<Runner, 'name'>; run: Run<T>; name: string; role: RunRole; work: string; subject: string; startedAt: string; checkout?: string;
  apply: (result: RunResult<T>) => Promise<Applied[]> }) {
  const { run } = input;
  registerRun({ name: input.name, role: input.role, work: input.work, subject: input.subject, run: run as Run<unknown>, ...(input.checkout ? { checkout: input.checkout } : {}) });
  watched.add(run as Run<unknown>);
  const settled = run.result().then(async result => {
    watched.delete(run as Run<unknown>);
    const applied = await applyOnce(run.directory, async () => {
      let entries: Applied[];
      try { entries = await input.apply(result); }
      catch (error) { entries = [{ subject: input.subject, outcome: 'refused', detail: failure(error) }]; }
      return runRecord(input.runner.name, run, result, input.startedAt, new Date().toISOString(), entries);
    });
    // Another watcher applied it: its record is the one kept.
    const record = applied ?? (run.directory ? readEndedRecord(run.directory) : null) ?? runRecord(input.runner.name, run, result, input.startedAt, new Date().toISOString(), []);
    endRun(input.name, record);
    return record;
  });
  return settled;
}

/**
 * How a role takes back a run after a restart: the options its output is judged by (the tool and
 * validation it was started with), how its result is applied, and what its owner does once it has
 * been. Null when the role no longer wants it (its subject settled some other way).
 */
export type RunAdopter = (owner: RunOwner) => Promise<{
  options: Pick<RunOptions<any>, 'tool' | 'validate' | 'timeoutMs'>;
  apply: (result: RunResult<any>) => Promise<Applied[]>;
  settled?: (record: RunRecord) => Promise<unknown> | unknown;
  /** The role's subject settled while the run was unwatched: the run is stopped with this reason, and applies nothing. */
  cancel?: string;
  /** The managed directory the run works in (GY-391). */
  checkout?: string;
} | null>;
export interface AdoptedRun { name: string; role: RunRole; work: string; subject: string; directory: string; live: boolean; settled: Promise<RunRecord> }

/**
 * Adopt every run the registry on disk holds that has not been applied and that no watcher in this
 * process holds (GY-453): a restarted loop or executor keeps waiting on each live one and applies
 * its result when it ends. A run whose process is gone without a result resolves as `lost`, which
 * its role records and retries without spending an attempt. A role with no adopter is left alone.
 */
export async function adoptRuns(root: string, adopters: Partial<Record<RunRole, RunAdopter>>, options: { runner?: Runner; now?: number } = {}): Promise<AdoptedRun[]> {
  const runsRoot = runsDirectory(root), runner = options.runner ?? piRunner();
  if (!existsSync(runsRoot)) return [];
  pruneRunDirectories(runsRoot, options.now);
  const adopted: AdoptedRun[] = [];
  for (const { directory, owner, record } of listRunDirectories(runsRoot)) {
    if (record || !adopters[owner.role] || !runner.adopt) continue;
    if (liveRun(owner.name)) continue;
    // Another live process — the loop, or an executor on this host — is watching it already.
    if (!claimRunWatch(directory)) continue;
    let plan: Awaited<ReturnType<RunAdopter>>;
    try { plan = await adopters[owner.role]!(owner); } catch { releaseRunWatch(directory); continue; }
    if (!plan) { releaseRunWatch(directory); continue; }
    const meta = readRunMeta(directory);
    const run = runner.adopt(directory, plan.options);
    const settled = superviseRun({ runner, run, name: owner.name, role: owner.role, work: owner.work, subject: owner.subject, startedAt: owner.startedAt, apply: plan.apply, ...(plan.checkout ? { checkout: plan.checkout } : {}) })
      .then(async ended => { await plan!.settled?.(ended); return ended; });
    if (plan.cancel) run.cancel(plan.cancel);
    adopted.push({ name: owner.name, role: owner.role, work: owner.work, subject: owner.subject, directory, live: !!meta && runAlive(meta), settled });
  }
  return adopted;
}

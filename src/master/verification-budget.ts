// Concern: host heavy-job budget — machine inventory, scaled slot limits, drain and strict-cap state.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { dataDirectory } from '../install/worktree-root.js';
import { budgetLine, machineName, mergeFactories } from '../model/machine-load.js';
import { setting } from '../setting.js';
import { busiestLocalJobs, forgetLocalJobs, localJobsText, type LocalJob } from './local-jobs.js';

export const slotsDirectoryVariable = 'MAINWORKS_VERIFICATION_SLOTS_DIR', projectVariable = 'MAINWORKS_HEAVY_JOB_PROJECT';
/** How many heavy jobs a host runs at once unless its `limit` file says otherwise. */
export const defaultHeavyJobs = 2;
/** The one lock directory every Mainworks project of this user shares: under the data directory, outside every repository. */
export const hostHeavyJobsDirectory = (environment: NodeJS.ProcessEnv = process.env) => resolve(dataDirectory(environment), 'heavy-jobs');
/** The lock directory this process uses: the one it joined (`joinHostHeavyBudget`), else the host's. */
export const heavyJobsDirectory = (environment: NodeJS.ProcessEnv = process.env) => setting(slotsDirectoryVariable, environment) ?? hostHeavyJobsDirectory(environment);
/** This machine's limit: its `limit` file, else its share of the budget (GY-3528), else two; a strict cap standing now lowers it (GY-3446). */
export const heavyJobLimit = (directory: string) => Math.min(ordinaryLimit(directory), readStrictCap(directory)?.limit ?? Infinity);
export function limitFile(directory: string) {
  try { const limit = Number(readFileSync(join(directory, 'limit'), 'utf8').trim()); return Number.isInteger(limit) && limit >= 1 ? limit : null; } catch { return null; }
}
const ordinaryLimit = (directory: string) => limitFile(directory) ?? heavyJobBudget(directory).machines[0]!.slots;

export const readJson = <T>(file: string): T | null => { try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return null; } };
export function writeJsonAtomic<T>(file: string, value: T, ensureDir = true): T {
  const pending = `${file}.${randomUUID()}`;
  if (ensureDir) mkdirSync(dirname(file), { recursive: true });
  writeFileSync(pending, JSON.stringify(value));
  renameSync(pending, file);
  return value;
}

/** GY-3528: the machines the loop read last — this machine first, then every added compute host — written beside the slots each cycle. */
export interface Machine { name: string; local?: boolean; away: boolean; reason?: string; cores: number | null; busy: number | null; celsius: number | null; limit?: number | null; sensor?: string; share?: { shards: number; shardsTotal: number; shardsOthers: number } | null; factories?: string[] }
type ReadyMachine = Machine & { cores: number };
const isReadyMachine = (machine: Machine): machine is ReadyMachine => !machine.away && !!machine.cores;
export const readyHosts = (machines: readonly Machine[]) => machines.slice(1).filter(isReadyMachine);
export const scaledMachines = (directory: string) => limitFile(directory) === null ? readMachines(directory) : null;

export const machinesFile = (directory: string) => join(directory, 'machines.json');
export function writeMachines(directory: string, machines: readonly Machine[], now = new Date(), proc = '/proc') {
  writeJsonAtomic(machinesFile(directory), machines.map(({ name, local, away, reason, cores, busy, celsius, limit, sensor, share, factories }) => ({
    name, ...(local ? { local } : {}), away, ...(away && reason ? { reason } : {}), cores, busy, celsius,
    ...(limit != null ? { limit } : {}), ...(sensor ? { sensor } : {}), ...(share ? { share } : {}), ...(factories?.length ? { factories: mergeFactories(factories) } : {}),
  })));
  // GY-3706 / GY-3722: track when this machine is above its cores in load while a ready host has more than half its cores free.
  const local = machines[0], idle = readyHosts(machines).find(host => host.busy !== null && host.cores - host.busy > host.cores / 2);
  const since = local?.cores && local.busy !== null && local.busy > local.cores && idle ? readImbalance(directory)?.since ?? now.toISOString() : null;
  if (since) writeFileSync(imbalanceFile(directory), JSON.stringify({ since, jobs: busiestLocalJobs(proc, now.getTime()) }));
  else { rmSync(imbalanceFile(directory), { force: true }); forgetLocalJobs(proc); }
}
const imbalanceFile = (directory: string) => join(directory, 'imbalance.json');
const readImbalance = (directory: string) => readJson<{ since: string; jobs?: LocalJob[] }>(imbalanceFile(directory));
/** GY-3706: one line once this machine has been above its cores in load for 5 minutes while a ready host had more than half its cores free. */
export function imbalanceLine(directory: string, now = Date.now()): string | null {
  const imbalance = readImbalance(directory), since = Date.parse(imbalance?.since ?? ''), machines = readMachines(directory);
  if (!(now - since >= 5 * 60_000) || !machines) return null;
  const local = machines[0]!, idle = readyHosts(machines).filter(host => host.busy !== null).sort((a, b) => (b.cores - b.busy!) - (a.cores - a.busy!))[0];
  if (!idle) return null;
  return `This machine is at load ${Math.round(local.busy!)} on ${local.cores} cores while ${machineName(idle.name)} has ${Math.round(idle.cores - idle.busy!)} of ${idle.cores} cores free, for ${Math.floor((now - since) / 60_000)} minutes.${imbalance?.jobs?.length ? ` Busiest here: ${localJobsText(imbalance.jobs)}.` : ''}`;
}
export function readMachines(directory: string): Machine[] | null {
  const machines = readJson<unknown>(machinesFile(directory));
  if (!Array.isArray(machines) || !machines[0]?.local) return null;
  const byMachine = new Map<string, Machine>();
  for (const entry of machines as Machine[]) {
    const key = entry.local ? '__local__' : machineName(entry.name), prev = byMachine.get(key);
    const factories = mergeFactories(prev?.factories, entry.factories);
    byMachine.set(key, { ...(prev && !(prev.away && !entry.away) ? prev : entry), ...(factories.length ? { factories } : {}) });
  }
  return [...byMachine.values()];
}
/** A machine's heavy-job share: one job per six cores. */
export const machineSlots = (cores: number) => Math.floor(cores / 6);
/** GY-3528: the heavy-job budget — this machine's share and each ready host's, at least two in all (or the fixed `limit` file alone). */
export function heavyJobBudget(directory: string): { slots: number; machines: { name: string; local?: true; slots: number }[]; hostsBounded: boolean } {
  const fixed = limitFile(directory), machines = fixed === null ? readMachines(directory) : null;
  return machines ? scaledBudget(machines) : { slots: fixed ?? defaultHeavyJobs, machines: [{ name: 'this machine', local: true, slots: fixed ?? defaultHeavyJobs }], hostsBounded: false };
}
function scaledBudget(machines: readonly Machine[]) {
  const hosts = readyHosts(machines).map(host => ({ name: host.name, slots: machineSlots(host.cores) }));
  const shared = hosts.reduce((sum, host) => sum + host.slots, 0), local = machineSlots(machines[0]!.cores ?? availableParallelism());
  // A trial holds a slot here while its shards run elsewhere, so this machine keeps at least one.
  const own = Math.max(1, local, defaultHeavyJobs - shared);
  return { slots: own + shared, machines: [{ name: 'this machine', local: true as const, slots: own }, ...hosts], hostsBounded: true };
}
/** GY-3701: while a `limit` file fixes the budget and a compute host is ready, the fixed and machine-scaled budgets. */
export function fixedHeavyJobLimit(directory: string): { fixed: number; scaled: number; file: string } | null {
  const fixed = limitFile(directory), machines = fixed === null ? null : readMachines(directory);
  return machines && readyHosts(machines).length ? { fixed: fixed!, scaled: scaledBudget(machines).slots, file: join(directory, 'limit') } : null;
}
/** GY-3701: remove the fixed `limit` file, recording who lifted it, and answer the machine-scaled budget now standing. */
export function liftHeavyJobLimit(directory: string, by: string, now = new Date()) {
  const lifted = limitFile(directory);
  rmSync(join(directory, 'limit'), { force: true });
  writeFileSync(join(directory, 'limit-lifted.json'), JSON.stringify({ lifted, by, at: now.toISOString() }));
  return { lifted, by, budget: budgetLine(heavyJobBudget(directory).machines) };
}

/** This process (the loop, the deploy watch) joins the host budget as `project`: everything heavy it runs from here on takes a slot. */
export function joinHostHeavyBudget(project: string, environment: NodeJS.ProcessEnv = process.env) {
  environment[slotsDirectoryVariable] ??= hostHeavyJobsDirectory(environment);
  environment[projectVariable] = project;
}

/** The loop's host readings with each one's slots in `budget` (GY-3528); a host outside it holds none. */
export const hostsWithSlots = <H extends { host: string; local?: boolean }>(hosts: readonly H[], budget: ReturnType<typeof heavyJobBudget>) =>
  hosts.map(host => { const slots = host.local ? budget.machines[0]!.slots : budget.machines.find(machine => !machine.local && machine.name === host.host)?.slots; return slots === undefined ? host : { ...host, slots }; });

/** GY-3304 / GY-3445: host heavy-work drain file in `drain/` (writable by master; read by sessions). Deploy path is never drained. */
export interface HeavyDrain { reason: string; requestedBy: string; at: string }
export const heavyDrainDirectory = (directory: string) => join(directory, 'drain');
export const heavyDrainFile = (directory: string) => join(heavyDrainDirectory(directory), 'drain.json');
export function readHeavyDrain(directory: string): HeavyDrain | null {
  const drain = readJson<HeavyDrain>(heavyDrainFile(directory));
  return typeof drain?.reason === 'string' ? drain : null;
}
export const requestHeavyDrain = (directory: string, reason: string, requestedBy: string, now = new Date()): HeavyDrain =>
  writeJsonAtomic(heavyDrainFile(directory), { reason: reason.slice(0, 500), requestedBy, at: now.toISOString() });
/** Remove the drain; answers the one it lifted, or null when none stood. */
export function resumeHeavyDrain(directory: string): HeavyDrain | null {
  const drain = readHeavyDrain(directory);
  rmSync(heavyDrainFile(directory), { force: true });
  return drain;
}
/** GY-3446: temporary host-wide strict cap in `drain/strict-cap.json`; ignored once `until` passes. */
export interface StrictCap { limit: number; until: string; requestedBy: string; at: string }
export const strictCapFile = (directory: string) => join(heavyDrainDirectory(directory), 'strict-cap.json');
export function readStrictCap(directory: string, now = Date.now()): StrictCap | null {
  const cap = readJson<StrictCap>(strictCapFile(directory));
  return cap && Number.isInteger(cap.limit) && cap.limit >= 1 && Date.parse(cap.until) > now ? cap : null;
}
/** Set (limit) or lift (null) the strict cap; refuses a limit above the host's ordinary one or an expiry already past. */
export function setStrictCap(directory: string, set: { value: number; until: string } | null, requestedBy: string, now = new Date()): StrictCap | null {
  if (set === null) { rmSync(strictCapFile(directory), { force: true }); return null; }
  const ordinary = ordinaryLimit(directory);
  if (!Number.isInteger(set.value) || set.value < 1 || set.value > ordinary) throw new Error(`hostHeavyJobs only tightens the host's heavy-job limit: give a whole number from 1 to ${ordinary}`);
  if (!(Date.parse(set.until) > now.getTime())) throw new Error('hostHeavyJobs is temporary: give until=TIME, a future ISO time such as 2026-11-18T16:00:00Z');
  return writeJsonAtomic(strictCapFile(directory), { limit: set.value, until: new Date(Date.parse(set.until)).toISOString(), requestedBy, at: now.toISOString() });
}

export const heavyDrainLine = (drain: HeavyDrain) => `Heavy work is drained since ${drain.at} by ${drain.requestedBy}: ${drain.reason}. Running jobs finish and batch gates and deploys go on; new merge trials, declared checks, worker verification and session suites wait until mainworks master resume.`;

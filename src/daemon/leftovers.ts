import { legacyName } from '../../bin/legacy-names.mjs';
// Concern: the daily leftovers report (GY-3190) — what the close step's sweeps stopped or removed across
// one UTC day, with the disk Mainworks's own directories and Docker images hold, reported once a day.
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChildRun } from '../child-runner.js';
import type { DaemonState, LeftoverCounts, LeftoverDisk } from './state.js';

export const emptyLeftoverCounts = (): LeftoverCounts => ({ processes: 0, trialContainers: 0, reclaimed: 0, panes: 0, worktrees: 0, networks: 0, cliReleases: 0, cliReleaseBytes: 0, trialCheckouts: 0, trialCheckoutBytes: 0 });

/** Adds what one sweep stopped or removed to the day's counts. */
export function tallyLeftovers(state: DaemonState, kind: keyof LeftoverCounts, count = 1) {
  if (count > 0) state.leftovers.counts[kind] += count;
}

/**
 * Persist-step rollover: on the first persist of a new UTC day, the previous day's counts and the disk
 * readings taken now become the report, logged as one journal line, and the counts restart. The cycle
 * that crosses midnight closes the day its tallies began in. A fresh cursor only marks its day. Removes nothing.
 */
export async function leftoversStep(state: DaemonState, clock: number, disk: (() => Promise<LeftoverDisk>) | undefined, log: (line: string) => void) {
  const day = new Date(clock).toISOString().slice(0, 10), leftovers = state.leftovers;
  if (leftovers.day === day) return;
  const ended = leftovers.day, counts = leftovers.counts;
  // The day turns before the readings are awaited: a walk that outlasts the step's timeout still lands its one report, never a second.
  leftovers.day = day;
  if (!ended) return;
  leftovers.counts = emptyLeftoverCounts();
  const readings = disk ? await disk() : { trialRuns: null, worktrees: null, trialCheckouts: null, trialImages: null, buildCache: null };
  leftovers.report = { day: ended, counts, disk: readings, at: new Date(clock).toISOString() };
  log(`[mainworks-master] leftovers report ${JSON.stringify(leftovers.report)}`);
}

/**
 * The disk a directory takes in bytes — allocated blocks, each hard-linked file once, symlinks not
 * followed (GY-3691: the real use, not the files' apparent sizes) — or null when it cannot be read.
 */
export async function directoryBytes(path: string): Promise<number | null> {
  const root = await lstat(path).catch(() => null);
  if (!root) return null;
  const seen = new Set<string>();
  let total = root.blocks * 512;
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const child = join(directory, entry.name), info = await lstat(child).catch(() => null);
      if (!info) continue;
      if (info.nlink > 1 && !info.isDirectory()) { const inode = `${info.dev}:${info.ino}`; if (seen.has(inode)) continue; seen.add(inode); }
      total += info.blocks * 512;
      if (info.isDirectory()) await walk(child);
    }
  };
  if (root.isDirectory()) await walk(path);
  return total;
}

/** The disk several directories take together, or null when none can be read. */
export async function pathsBytes(paths: string[]): Promise<number | null> {
  const readings = (await Promise.all([...new Set(paths)].map(directoryBytes))).filter((bytes): bytes is number => bytes !== null);
  return readings.length ? readings.reduce((sum, bytes) => sum + bytes, 0) : null;
}

const units: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };
/** Docker's human size ("1.2GB", "512kB") in bytes. */
export const dockerBytes = (size: unknown) => {
  const match = /^([\d.]+)\s*([a-z]+)$/i.exec(String(size ?? '').trim());
  return match && units[match[2]!.toLowerCase()] ? Math.round(Number(match[1]) * units[match[2]!.toLowerCase()]!) : 0;
};

/** `docker system df -v`: the bytes of images named mainworks-trial* and the build cache total, each null without Docker. */
export async function dockerLeftoverBytes(run: ChildRun): Promise<{ trialImages: number | null; buildCache: number | null }> {
  try {
    const df = JSON.parse(String(await run('docker', ['system', 'df', '-v', '--format', 'json'], { timeoutMs: 60_000 })));
    const sum = (rows: { Size?: string }[] = []) => rows.reduce((total, row) => total + dockerBytes(row.Size), 0);
    return { trialImages: sum((df.Images ?? []).filter((image: { Repository?: string }) => new RegExp("^(" + legacyName + "|mainworks)-trial", "").test(image.Repository ?? ''))), buildCache: sum(df.BuildCache) };
  } catch { return { trialImages: null, buildCache: null }; }
}

/** The disk readings the report carries. Core dumps are left out: they are root-owned. */
export async function leftoverDisk(paths: { trialRuns: string | string[]; worktrees: string | string[]; trialCheckouts: string | string[] }, run: ChildRun): Promise<LeftoverDisk> {
  const [trialRuns, worktrees, trialCheckouts, docker] = await Promise.all([pathsBytes([paths.trialRuns].flat()), pathsBytes([paths.worktrees].flat()), pathsBytes([paths.trialCheckouts].flat()), dockerLeftoverBytes(run)]);
  return { trialRuns, worktrees, trialCheckouts, ...docker };
}

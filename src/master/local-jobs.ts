// Concern: what is loading this machine (GY-3722): CPU per process between two readings of /proc, summed per job and named by its item and kind.
import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { gateTrialKey } from '../merge-writer/trial-load.js';

type JobKind = 'builder session' | 'builder test run' | 'merge trial' | 'batch gate' | 'review' | 'other';
export interface LocalJob { item: string | null; kind: JobKind; name?: string; cores: number }
interface Process { ticks: number; cwd: string; command: string }
interface Sample { at: number; processes: Map<string, Process> }

// Linux reports CPU time in clock ticks of 1/100 s.
const ticksPerSecond = 100;
/** A test run's command line (GY-5259); a test file run straight through node or tsx is one too (GY-5573). */
export const testCommand = /vitest|playwright|run-tests|test-affected|node:test|--test\b|\bnpm (run )?test|\.(test|spec)\.[cm]?[jt]sx?\b/;
const testRun = new RegExp(`${testCommand.source}|\\btsc\\b`);

/** Every process's CPU ticks, working directory and command line, keyed by pid and start time. */
function readProcesses(proc: string): Map<string, Process> {
  const processes = new Map<string, Process>();
  for (const pid of readdirSync(proc).filter(name => /^\d+$/.test(name))) {
    try {
      const stat = readFileSync(join(proc, pid, 'stat'), 'utf8'), close = stat.lastIndexOf(')');
      const fields = stat.slice(close + 2).split(' ');
      let cwd = '', command = '';
      try { cwd = readlinkSync(join(proc, pid, 'cwd')); } catch { /* another user's process */ }
      // A session's request rides on its command line (GY-5259): long arguments are prose, never the command.
      try { command = readFileSync(join(proc, pid, 'cmdline'), 'utf8').split('\0').filter(arg => arg.length < 200).join(' ').trim(); } catch { /* gone */ }
      processes.set(`${pid}:${fields[19]}`, { ticks: Number(fields[11]) + Number(fields[12]), cwd, command: command || stat.slice(stat.indexOf('(') + 1, close) });
    } catch { /* the process ended while read */ }
  }
  return processes;
}

/** A process's job: a builder worktree, or a review or trial checkout (a trial container mounts its checkout at the same path), else other by command. */
function classify(cwd: string, command: string): Omit<LocalJob, 'cores'> {
  const builder = /\/worktrees\/([A-Z][A-Z0-9]*-\d+)-\d+(?:\/|$)/.exec(cwd);
  if (builder) return { item: builder[1]!, kind: testRun.test(command) ? 'builder test run' : 'builder session' };
  const checkout = /\/mainworks-(review|trial|proof|approval)-([a-z0-9-]+?)-[0-9a-f]{7}-[0-9a-f]{8}(?:\/|$)/.exec(cwd);
  if (checkout?.[2] === gateTrialKey) return { item: null, kind: 'batch gate' };
  if (checkout) return { item: checkout[2]!.toUpperCase(), kind: checkout[1] === 'review' ? 'review' : checkout[1] === 'trial' ? 'merge trial' : 'other' };
  return { item: null, kind: 'other', name: basename(command.split(' ')[0] ?? '') || 'unknown' };
}

/** GY-5324: the file the Lead keeps in a checkout's git directory while its session on a build machine runs a test there, out of this machine's sight. */
export function remoteTestMark(root: string): string | null {
  const dotGit = join(root, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return join(dotGit, 'mainworks-remote-test');
    const gitDir = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
    return gitDir ? join(resolve(root, gitDir.trim()), 'mainworks-remote-test') : null;
  } catch { return null; }
}
/** A remote session reports its live test run every sync tick; a mark this old outlived the session that kept it. */
const remoteTestMarkFreshMs = 60_000;
/** Keep (each report renews it) or clear the mark of a live test run in the checkout at `root`. */
export async function markRemoteTest(root: string, live: boolean) {
  const mark = remoteTestMark(root);
  if (mark) await (live ? writeFile(mark, '') : rm(mark, { force: true }));
}

/** GY-5259: whether a test run (a test script, not a build) is live in the checkout at `root`: a process working inside it whose command runs tests, or (GY-5324) one its session on a build machine reports. */
export function testRunIn(root: string, proc = '/proc', now = Date.now()): boolean {
  const mark = remoteTestMark(root);
  try { if (mark && now - statSync(mark).mtimeMs < remoteTestMarkFreshMs) return true; } catch { /* no remote run */ }
  let real: string;
  try { real = realpathSync(root); } catch { return false; }
  try { return [...readProcesses(proc).values()].some(({ cwd, command }) => (cwd === real || cwd.startsWith(`${real}/`)) && testCommand.test(command)); } catch { return false; }
}

const previous = new Map<string, Sample>();
/** The five jobs that used the most CPU since the last reading of `proc` (none on the first), in cores. */
export function busiestLocalJobs(proc = '/proc', now = Date.now()): LocalJob[] {
  const before = previous.get(proc), processes = readProcesses(proc);
  previous.set(proc, { at: now, processes });
  if (!before || now <= before.at) return [];
  const jobs = new Map<string, LocalJob>(), seconds = (now - before.at) / 1000;
  for (const [key, process] of processes) {
    const used = process.ticks - (before.processes.get(key)?.ticks ?? 0);
    if (!(used > 0)) continue;
    const job = classify(process.cwd, process.command), id = `${job.item}|${job.kind}|${job.name ?? ''}`;
    const entry = jobs.get(id) ?? { ...job, cores: 0 };
    entry.cores += used / ticksPerSecond / seconds;
    jobs.set(id, entry);
  }
  return [...jobs.values()].sort((a, b) => b.cores - a.cores).slice(0, 5).map(job => ({ ...job, cores: Math.round(job.cores * 10) / 10 }));
}
/** Forget the readings of `proc`: the next reading starts over. */
export const forgetLocalJobs = (proc = '/proc') => previous.delete(proc);

export const localJobsText = (jobs: readonly LocalJob[]) =>
  jobs.map(job => `${job.item ?? 'none'} ${job.kind}${job.name ? ` (${job.name})` : ''} ${job.cores.toFixed(1)} cores`).join(', ');

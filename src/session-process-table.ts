// Concern: the process-table helpers `mainworks watch` uses to find and signal every process a session started (moved from session-watch.ts, GY-5413).
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

export type ProcessRecord = { ppid: number; identity: string };

export function captureTrackedRoot(rootPid: number, supervisedPids: Map<number, string>, root: ProcessRecord | null) {
  if (root) supervisedPids.set(rootPid, root.identity);
}

export function procStatFields(stat: string): string[] | null {
  const end = stat.lastIndexOf(') ');
  return end < 0 ? null : stat.slice(end + 2).trim().split(/\s+/);
}

export function linuxProcessRecord(stat: string): ProcessRecord | null {
  const fields = procStatFields(stat);
  if (!fields) return null;
  const ppid = Number(fields[1]), starttime = fields[19];
  return Number.isSafeInteger(ppid) && ppid >= 0 && /^\d+$/.test(starttime ?? '') ? { ppid, identity: starttime } : null;
}

/** macOS has no /proc: one `ps` read of every process's parent, cumulative CPU and start time (the identity). */
export function psRows(text: string): Map<number, ProcessRecord & { cpuMs: number }> {
  const rows = new Map<number, ProcessRecord & { cpuMs: number }>();
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    // cputime is [[dd-]hh:]mm:ss.cc
    const [days, clock] = match[3]!.includes('-') ? match[3]!.split('-') : ['0', match[3]!];
    const seconds = clock!.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86_400;
    rows.set(Number(match[1]), { ppid: Number(match[2]), identity: match[4]!, cpuMs: Number.isFinite(seconds) ? seconds * 1000 : 0 });
  }
  return rows;
}
export const darwinProcesses = () => { try { return psRows(execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,cputime=,lstart='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })); } catch { return new Map<number, ProcessRecord & { cpuMs: number }>(); } };

export function readProcTable<T>(parse: (stat: string) => T | null): Map<number, T> {
  const rows = new Map<number, T>();
  if (process.platform !== 'linux') return rows;
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const row = parse(readFileSync(`/proc/${name}/stat`, 'utf8'));
        if (row) rows.set(Number(name), row);
      } catch {}
    }
  } catch {}
  return rows;
}

export const processRecord = (pid: number): ProcessRecord | null => {
  if (process.platform === 'darwin') return darwinProcesses().get(pid) ?? null;
  try { return linuxProcessRecord(readFileSync(`/proc/${pid}/stat`, 'utf8')); }
  catch { return null; }
};

export function signalTrackedProcesses(rootPid: number, supervisedPids: Map<number, string>, rows: Map<number, ProcessRecord>, signal: NodeJS.Signals, kill: (pid: number, signal: NodeJS.Signals) => void = process.kill) {
  const pending = [...supervisedPids.keys()];
  while (pending.length) {
    const parent = pending.shift()!;
    if (rows.get(parent)?.identity !== supervisedPids.get(parent)) {
      supervisedPids.delete(parent);
      continue;
    }
    for (const [pid, record] of rows) if (record.ppid === parent && !supervisedPids.has(pid)) {
      supervisedPids.set(pid, record.identity); pending.push(pid);
    }
  }
  for (const [pid, identity] of [...supervisedPids].reverse()) {
    if (rows.get(pid)?.identity !== identity) { supervisedPids.delete(pid); continue; }
    try { kill(pid, signal); } catch {}
  }
}

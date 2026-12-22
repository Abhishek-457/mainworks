// Concern: GY-4833 — the loop, which runs unconfined, writes what the Lead's sandbox cannot see:
// this machine's load, who listens on the e2e serve ports, every trial, e2e and test process with
// its age and trial run, each trial host's load and containers, and the revisions the loop, server
// and host shims run beside main's tip. `lead diagnose` prints the snapshot.
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { cpus, hostname, loadavg } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { atomicPrivateWrite } from '../private-file.js';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { gateRecordPath, readGateRecord } from '../batch-gate.js';
import { deployRecordPath, readDeployRecord } from '../deploy-watch.js';
import { hostShimDigest } from '../host-shim.js';
import { declaredServe } from '../merge-writer/e2e-trial.js';
import { trialRunFiles, trialRunsDirectory } from '../merge-writer/trial-run.js';
import { readRunMeta, runAlive, runFiles } from '../runner/pi.js';
import type { DaemonState } from './state.js';
import type { MasterConfig } from '../master/profiles.js';

export interface DiagnosticsSnapshot {
  version: 1; at: string; host: string; intervalSeconds: number; load: number[]; cores: number;
  revisions: { main: string | null; loop: string | null; server: string | null; shim: string; loopBehind: string | null };
  listeners: { port: number; pid: number | null; command: string | null; startedAt: string | null; trial: string | null }[];
  processes: { pid: number; kind: 'trial' | 'e2e' | 'test'; startedAt: string | null; command: string; trial: string | null }[];
  trials: { id: string; key: string; head: string; pid: number | null; alive: boolean; startedAt: string; host: string | null }[];
  hosts: { host: string; away: boolean; reason: string | null; load: number | null; cores: number | null; shim: string | null; containers: { name: string; startedAt: string | null }[] }[];
  faults: string[];
}

const short = (sha: string | null | undefined) => sha ? sha.slice(0, 12) : 'none';
const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const trialIdPattern = /trial-runs\/([0-9a-f-]{36})/;

/**
 * Why the loop runs a revision behind main, in one line, or null when it runs main (or code that is
 * not this repository's: another project's Lead runs Mainworks, never its repository's main).
 */
export function loopBehindMain(input: { loop: string | null; main: string | null; verified: string | null; verifying: string | null; served: string | null; deployFailure: string | null; isAncestor: (older: string, newer: string) => boolean }): string | null {
  const { loop, main } = input;
  if (!loop || !main || loop === main || !input.isAncestor(loop, main)) return null;
  const head = `The loop runs ${short(loop)}, behind main ${short(main)}`;
  if (input.verified !== main) return `${head}: the batch gate has not verified main's tip${input.verifying === main ? ' (it is verifying it now)' : ` (last verified ${short(input.verified)})`}`;
  if (input.served !== main) return `${head}: the deploy watch has not served the verified tip${input.deployFailure ? ` (last deploy failed: ${input.deployFailure})` : ''}`;
  return `${head}: main is verified and served, but the loop has not restarted onto it`;
}

/** The loop-behind line read from ROOT's own records: main's tip, the gate's verified commit and the deploy record. */
export async function readLoopBehind(root: string, baseBranch: string, loop: string | null, run: ChildRun = defaultChildRun): Promise<{ main: string | null; line: string | null }> {
  const git = async (...args: string[]) => String(await run('git', ['-C', root, ...args], { timeoutMs: 10_000 })).trim();
  const main = await git('rev-parse', '--verify', '-q', `refs/remotes/origin/${baseBranch}`).then(sha => /^[0-9a-f]{40}$/.test(sha) ? sha : null, () => null);
  const ancestor = !!loop && !!main && loop !== main && await git('merge-base', '--is-ancestor', loop, main).then(() => true, () => false);
  const gate = readGateRecord(gateRecordPath(root)), deploy = readDeployRecord(deployRecordPath(root));
  return { main, line: loopBehindMain({ loop, main, verified: gate?.verified ?? null, verifying: gate?.inFlight?.tip ?? null, served: deploy?.tip ?? null, deployFailure: deploy?.failed ? deploy.reason : null, isAncestor: () => ancestor }) };
}

interface ProcessEntry { pid: number; ppid: number; startedAt: string | null; command: string; words: string[] }
/** Every process this user can read under /proc: parent, start time (clock ticks after boot, 100 a second) and command line. */
function readProcesses(): Map<number, ProcessEntry> {
  const boot = Number(/^btime (\d+)$/m.exec(read('/proc/stat'))?.[1]);
  const entries = new Map<number, ProcessEntry>();
  // No /proc (a macOS install) reads as no processes, never a failed snapshot.
  for (const name of (() => { try { return readdirSync('/proc'); } catch { return []; } })()) {
    if (!/^\d+$/.test(name)) continue;
    const stat = read(`/proc/${name}/stat`), end = stat.lastIndexOf(') ');
    if (end < 0) continue;
    const fields = stat.slice(end + 2).split(' '), words = read(`/proc/${name}/cmdline`).split('\0').filter(Boolean);
    if (!words.length) continue;
    entries.set(Number(name), { pid: Number(name), ppid: Number(fields[1]), startedAt: Number.isFinite(boot) ? new Date(boot * 1000 + Number(fields[19]) * 10).toISOString() : null, command: words.join(' '), words });
  }
  return entries;
}

/** The trial run a process belongs to: the first of it and its ancestors whose command names a trial run directory. */
function trialOf(pid: number, processes: Map<number, ProcessEntry>): string | null {
  for (let at = processes.get(pid), hops = 0; at && hops < 64; at = processes.get(at.ppid), hops++) {
    const match = trialIdPattern.exec(at.command);
    if (match) return match[1]!;
  }
  return null;
}

/** An e2e or test process by its program and first arguments: never a shell or agent whose script or prompt merely mentions one. */
const kindOf = (words: string[]): 'e2e' | 'test' | null => {
  if (/(?:^|\/)(?:ba|z|da)?sh$/.test(words[0] ?? '')) return null;
  const head = words.slice(0, 5).join(' ');
  return /\be2e\b|e2e-|playwright|agent-browser/.test(head) ? 'e2e' : /\s--test\b|vitest|run-tests|\bnpm (?:run )?test\b|pytest/.test(head) ? 'test' : null;
};

/** Listening TCP sockets on PORTS, by socket inode, from /proc/net/tcp and tcp6. */
function listeningSockets(ports: Set<number>): Map<string, number> {
  const sockets = new Map<string, number>();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) for (const line of read(file).split('\n').slice(1)) {
    const columns = line.trim().split(/\s+/), port = parseInt(columns[1]?.split(':').pop() ?? '', 16);
    if (columns[3] === '0A' && ports.has(port)) sockets.set(columns[9]!, port);
  }
  return sockets;
}

/** The e2e serve ports: the port of mainworks.json's `e2e.serve.url` in the loop's checkout. */
function servePorts(root: string): Set<number> {
  try { const url = declaredServe(root).serve?.url; return new Set(url ? [Number(new URL(url).port || 80)] : []); } catch { return new Set(); }
}

/** Takes the snapshot: what this machine runs now, and the hosts and revisions the cycle read. */
export async function collectDiagnostics(input: { root: string; baseBranch: string; state: Pick<DaemonState, 'release' | 'hosts'>; intervalSeconds: number; serverUrl: string | null; now?: number }): Promise<DiagnosticsSnapshot> {
  const processes = readProcesses(), faults: string[] = [];
  const trials = (() => { try { return readdirSync(trialRunsDirectory(input.root)); } catch { return []; } })().flatMap(id => {
    const directory = join(trialRunsDirectory(input.root), id);
    if (existsSync(trialRunFiles(directory).result) || existsSync(runFiles(directory).exit) || existsSync(runFiles(directory).stopped)) return [];
    let spec: { key?: string; head?: string; startedAt?: string; trialHost?: string };
    try { spec = JSON.parse(read(trialRunFiles(directory).spec)); } catch { return []; }
    const meta = readRunMeta(directory), alive = !!meta && runAlive(meta);
    const trial = { id, key: spec.key ?? '?', head: spec.head ?? '', pid: meta?.pid ?? null, alive, startedAt: spec.startedAt ?? '', host: spec.trialHost ?? null };
    if (!alive) faults.push(`Trial run ${id} (${trial.key} at ${short(trial.head)}) is in flight but its process ${trial.pid ?? '(none recorded)'} no longer exists`);
    return [trial];
  });
  const live = new Set(trials.filter(trial => trial.alive).map(trial => trial.id));
  const sockets = listeningSockets(servePorts(input.root)), owners = new Map<string, number>();
  if (sockets.size) for (const pid of processes.keys()) {
    let fds: string[] = [];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) { try { const inode = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1]; if (inode && sockets.has(inode) && !owners.has(inode)) owners.set(inode, pid); } catch { /* closed meanwhile */ } }
  }
  const listeners = [...sockets].map(([inode, port]) => {
    const pid = owners.get(inode) ?? null, entry = pid ? processes.get(pid) : undefined, trial = pid ? trialOf(pid, processes) : null;
    if (!trial || !live.has(trial)) faults.push(`Port ${port} is held by ${pid ? `pid ${pid} (${entry?.command.slice(0, 120) ?? 'unknown'})` : 'a process this user cannot read'}, which no in-flight trial owns`);
    return { port, pid, command: entry?.command.slice(0, 300) ?? null, startedAt: entry?.startedAt ?? null, trial };
  });
  const listed = [...processes.values()].flatMap((entry): DiagnosticsSnapshot['processes'] => {
    if (entry.pid === process.pid) return [];
    const trial = trialOf(entry.pid, processes), kind = kindOf(entry.words) ?? (trial ? 'trial' : null);
    return kind ? [{ pid: entry.pid, kind, startedAt: entry.startedAt, command: entry.command.slice(0, 300), trial }] : [];
  }).slice(0, 300);
  const server = input.serverUrl ? await fetch(`${input.serverUrl}/healthz`, { signal: AbortSignal.timeout(5_000) }).then(response => response.json()).then((body: any) => typeof body?.commit === 'string' ? body.commit : null, () => null) : null;
  const loop = input.state.release?.commit ?? null, behind = await readLoopBehind(input.root, input.baseBranch, loop);
  return {
    version: 1, at: new Date(input.now ?? Date.now()).toISOString(), host: hostname(), intervalSeconds: input.intervalSeconds, load: loadavg().map(value => Math.round(value * 100) / 100), cores: cpus().length,
    revisions: { main: behind.main, loop, server, shim: hostShimDigest, loopBehind: behind.line },
    listeners, processes: listed, trials,
    hosts: input.state.hosts.map(host => ({ host: host.host, away: host.away, reason: host.reason ?? null, load: host.busy ?? null, cores: host.cores, shim: host.shim ?? null, containers: host.containers ?? [] })),
    faults,
  };
}

/** The snapshot's file, beside the loop's cursor in the credential's directory, which the Lead's confinement reads. */
export const diagnosticsPath = (credentialFile: string) => join(dirname(credentialFile), `${basename(credentialFile).replace(/\.token$/, '')}.diagnostics.json`);
/** What the loop's cycle calls: take the snapshot and write it beside the cursor. */
export const writeHostDiagnostics = async (root: string, config: Pick<MasterConfig, 'credentialFile' | 'baseBranch' | 'url' | 'run'>, state: Pick<DaemonState, 'release' | 'hosts'>) =>
  atomicPrivateWrite(diagnosticsPath(config.credentialFile), await collectDiagnostics({ root, baseBranch: config.baseBranch, state, intervalSeconds: config.run.intervalSeconds, serverUrl: config.url ?? null }));

const age = (since: string | null, now: number) => {
  const seconds = since ? Math.max(0, Math.round((now - Date.parse(since)) / 1000)) : NaN;
  return !Number.isFinite(seconds) ? '?' : seconds < 120 ? `${seconds}s` : seconds < 7200 ? `${Math.round(seconds / 60)}m` : `${Math.round(seconds / 3600)}h`;
};

/** `lead diagnose`: the snapshot as lines, its age first; a snapshot older than two loop cycles says the loop is not writing it. */
export function diagnosticsLines(snapshot: DiagnosticsSnapshot | null, now = Date.now()): string[] {
  if (!snapshot) return ['No diagnostics snapshot yet: the loop writes one each cycle; check lead status that the loop runs.'];
  const old = now - Date.parse(snapshot.at) > 2 * snapshot.intervalSeconds * 1000;
  const { revisions: r } = snapshot;
  return [
    `Snapshot from ${snapshot.host}, ${age(snapshot.at, now)} old${old ? ` — older than two loop cycles (${2 * snapshot.intervalSeconds}s): the loop has stopped writing it; check lead status` : ''}`,
    `Load ${snapshot.load.join(' ')} on ${snapshot.cores} cores`,
    `Revisions: main ${short(r.main)} · loop ${short(r.loop)} · server ${short(r.server)} · host shim ${short(r.shim)}`,
    ...(r.loopBehind ? [r.loopBehind] : []),
    ...snapshot.faults.map(fault => `Fault: ${fault}`),
    ...(snapshot.listeners.length ? snapshot.listeners.map(l => `Port ${l.port}: pid ${l.pid ?? '?'} ${age(l.startedAt, now)} ${l.trial ? `trial ${l.trial}` : 'no trial'} — ${l.command ?? 'unknown command'}`) : ['No listener on the e2e serve ports']),
    ...snapshot.trials.map(t => `Trial ${t.id}: ${t.key} at ${short(t.head)}, pid ${t.pid ?? '?'} ${t.alive ? 'running' : 'gone'}, ${age(t.startedAt, now)}${t.host ? ` on ${t.host}` : ''}`),
    ...snapshot.processes.map(p => `${p.kind} pid ${p.pid} ${age(p.startedAt, now)}${p.trial ? ` trial ${p.trial}` : ''} — ${p.command}`),
    ...snapshot.hosts.map(h => `Host ${h.host}: ${h.away ? `away (${h.reason ?? 'no answer'})` : `load ${h.load ?? '?'} on ${h.cores ?? '?'} cores, shim ${h.shim ? `${short(h.shim)}${h.shim === r.shim ? '' : ' (older)'}` : 'local'}, ${h.containers.length} trial container${h.containers.length === 1 ? '' : 's'}${h.containers.map(c => ` ${c.name} ${age(c.startedAt, now)}`).join(',')}`}`),
  ];
}

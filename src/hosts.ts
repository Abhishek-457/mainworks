import { legacyName } from '../bin/legacy-names.mjs';
// Compute hosts Mainworks watches for test shards and agent sessions (GY-3407..GY-4348).
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir, hostname, userInfo } from 'node:os';
import { defaultChildRun, type ChildRun } from './child-runner.js';
import { atomicPrivateWrite } from './private-file.js';
import { standardConfigPair } from './install/layout.js';
import { configHome } from './install/secrets.js';
import { parseProbeLaunchChecks } from './host-account-readiness.js';
import { setting } from './setting.js';
import { cpuSensorNames, trialHotCelsius } from './merge-writer/trial-load.js';
import { cpuStatTotals, stealPercent } from './daemon/cpu-pressure.js';
import { hasSharedTrialSlots, hasUncappedTrialMemory, hostProbeScript, hostShimDigest, hostShimScript, hostShimScriptWithSigner, missingHelperVerbs, missingTrialVerbs, probeShimVerbs, supportsNetworkedE2e, trialVerbs } from './host-shim.js';
import { buildHostPrepareScript, hostHelperReplaceScript } from './hosts-scripts.js';
import { shellQuote } from './install/transport.js';
import { dockerNotAnswering, machineName, mergeFactories } from './model/machine-load.js';
import { isMissingSignersUpdateError } from './model/loop-presence.js';

/** GY-4010: this install's share on a shared compute host, reported by its helper when ~/.mainworks/shares.json exists. */
export interface HostShareProbe { install: string; shards: number; shardsTotal: number; shardsUsed: number; shardsOthers: number; containers: number; containersTotal: number; containersUsed: number; sessions: number; sessionsTotal: number; sessionsUsed: number; sessionsOthers: number }
/** `sessions` (GY-3405): how many agent sessions the host takes at once; absent or 0, it takes test shards only. `login` (GY-3836): the owner's USER@HOST login the host was added with. `factories` (GY-4245): factories using this build machine. `hotCelsius` (GY-4255): optional per-host heat limit override in °C. */
export interface HostRecord { target: string; addedAt: string; sessions?: number; login?: string; factory?: string; factories?: string[]; hotCelsius?: number }
/** GY-3517: `at` is when this probe read the host; `update` marks one away only because its shim lacks a trial verb. */
export interface HostReading { sliceCpuWeight?: number | null; /** GY-5613: the compute slice carries both memory caps; false when either is unset. */ sliceMemoryCapped?: boolean | null; sessionCooldown?: SessionCooldown; /** GY-4160: benched after a missing-image or pull-denied fault. */ bench?: HostBench; /** GY-4062: why a host opened to sessions takes none while its helper lacks run-session; it keeps taking test shards. */ takesNone?: string; host: string; local?: boolean; at?: string; missingReport?: boolean; away: boolean; /** GY-3601: when an away host stopped answering. */ since?: string; update?: boolean; /** GY-3780: why it did not take this release's helper; GY-3896: when, so the loop retries at most hourly; GY-4313: which release recorded the failure. */ updateError?: string; updateFailedAt?: string; updateDigest?: string; /** GY-3744: its helper's digest is not this release's. */ older?: boolean; /** GY-4150: its helper still counts trial slots per install instead of in gy-compute's shared pool. */ perInstallPool?: boolean; /** GY-4348: its helper still caps trial container memory. */ memoryCapped?: boolean; /** GY-4140: its helper has no run-e2e, so e2e cases run on this machine; it keeps taking test shards. */ e2eLocal?: boolean; /** GY-3891: updated through update-shim:1 without sudo; the root-installed helper is still the previous one. */ migrated?: boolean; /** GY-3836: the owner's login target (`USER@HOST`) for hints. */ login?: string; /** GY-4245: factories using this build machine. */ factories?: string[]; reason?: string; cores: number | null; celsius: number | null; /** GY-4255: this machine's heat limit in °C (from its CPU sensor or host-list override). */ limit?: number; /** GY-4255: the CPU sensor name and label the probe read. */ sensor?: string; steal: number | null; runs: number | null; /** GY-4833: the digest its helper printed, and its running trial containers. */ shim?: string | null; containers?: { name: string; startedAt: string | null }[]; /** GY-3528: cores busy (the 1-minute load). */ busy?: number | null; /** GY-4008: turbo or boost is off; absent on a CPU with neither. */ turboOff?: boolean; stat?: { total: number; steal: number } | null; /** GY-4010: this install's share on the host when shares.json is present. */ share?: HostShareProbe | null }

/** GY-4243: one machine directory per owner, shared by every factory on this machine (or MAINWORKS_CLUSTER_HOME). */
export function ownerMachineDirectory(home?: string): string {
  const cluster = !home ? setting('CLUSTER_HOME') : undefined;
  if (cluster) return resolve(cluster);
  const base = home ? resolve(home) : configHome(), pair = standardConfigPair(base), legacy = pair ? join(pair.legacy, 'machine') : null;
  return !pair ? join(base, 'machine') : existsSync(join(legacy!, 'hosts.json')) || existsSync(join(legacy!, 'helper-signing-key')) ? legacy! : join(pair.mainworks, 'machine');
}
export const hostsFile = (home?: string) => join(ownerMachineDirectory(home), 'hosts.json');
export const hostKnownHostsFile = (home?: string) => join(ownerMachineDirectory(home), 'known_hosts');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const ensureParent = (path: string) => mkdir(dirname(path), { recursive: true });
export interface SessionCooldown { reason: string; until: string; step?: string }
export interface HostBench { reason: string; image?: string; until: string }
export const hostBenchMs = 30 * 60_000, remoteLaunchCooldownMs = 15 * 60_000, localBenchKey = 'local';
const timedFile = (prefix: string, target: string, file = hostsFile()) => join(dirname(file), `${prefix}-${sha256(target)}.json`);
async function readTimed<T extends { until: string }>(prefix: string, target: string, file?: string): Promise<T | null> {
  const entry = JSON.parse(await readFile(timedFile(prefix, target, file), 'utf8').catch(() => 'null')) as T | null;
  return entry && Date.parse(entry.until) > Date.now() ? entry : null;
}
async function writeTimed<T extends { until: string }>(prefix: string, target: string, record: T, file?: string): Promise<T> {
  const path = timedFile(prefix, target, file);
  await ensureParent(path); await atomicPrivateWrite(path, record); return record;
}
export const sessionCooldown = (target: string, file?: string) => readTimed<SessionCooldown>('session-cooldown', target, file);
/** GY-5205: a long failure keeps its first error line (a missing module's path) ahead of its tail. */
export function errorHeadAndTail(text: string, limit = 500): string {
  if (text.length <= limit) return text;
  const head = /^\s*\w*Error(?: \[\w+\])?: .+$/m.exec(text)?.[0].trim().slice(0, 200);
  return head ? `${head} … ${text.slice(-(limit - head.length - 3))}` : text.slice(-limit);
}
export const coolSessionHost = async (
  target: string,
  reason: string,
  file?: string,
  options: { durationMs?: number; step?: string; now?: number } = {},
): Promise<SessionCooldown> => writeTimed(
  'session-cooldown',
  target,
  {
    reason: errorHeadAndTail(reason),
    ...(options.step ? { step: options.step } : {}),
    until: new Date((options.now ?? Date.now()) + (options.durationMs ?? hostBenchMs)).toISOString(),
  },
  file,
);
export const hostBench = (target: string, file?: string) => readTimed<HostBench>('host-bench', target, file);
export const benchHost = (target: string, reason: string, options: { image?: string; file?: string; durationMs?: number } = {}) =>
  writeTimed<HostBench>('host-bench', target, { reason: reason.replace(/\s+/g, ' ').trim().slice(0, 300), ...(options.image ? { image: options.image } : {}), until: new Date(Date.now() + (options.durationMs ?? hostBenchMs)).toISOString() }, options.file);
const hostKeySshOptions = (knownHosts = hostKnownHostsFile()) => ['-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=accept-new'];
const hostTargetPattern = /^(?:[a-z_][a-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?|[A-Za-z0-9][A-Za-z0-9._-]*)$/;
const computePort = 2222;
export const hostUser = 'gy-compute';
const parseJsonArray = <T>(text: string, guard: (entry: any) => entry is T): T[] => { try { const p = JSON.parse(text) as unknown; return Array.isArray(p) ? p.filter(guard) : []; } catch { return []; } };
const pickHostFields = (r: { sessions?: number; login?: string; hotCelsius?: number; factories?: string[] }) => ({
  ...(r.sessions !== undefined ? { sessions: r.sessions } : {}), ...(r.login ? { login: r.login } : {}), ...(r.hotCelsius !== undefined ? { hotCelsius: r.hotCelsius } : {}), ...(r.factories?.length ? { factories: r.factories } : {}),
});
export const parseHostRecords = (text: string): HostRecord[] => parseJsonArray(text, (entry): entry is HostRecord => typeof entry?.target === 'string');
export function deduplicateHostRecords(records: HostRecord[]): HostRecord[] {
  const byMachine = new Map<string, HostRecord>();
  for (const entry of records) {
    const key = machineName(entry.target), prev = byMachine.get(key), { factory: _f, factories: _fs, ...rest } = entry;
    byMachine.set(key, { ...(prev ?? rest), ...pickHostFields({ sessions: prev?.sessions ?? entry.sessions, login: prev?.login || entry.login, hotCelsius: prev?.hotCelsius ?? entry.hotCelsius, factories: mergeFactories(prev?.factories, entry.factory, entry.factories) }) });
  }
  return [...byMachine.values()];
}
function siblingHostsFile(file: string): string | null {
  const resolved = resolve(file), parent = dirname(dirname(resolved)), pair = basename(dirname(resolved)) === 'machine' ? standardConfigPair(parent) : null;
  const sibling = pair ? join(parent === pair.mainworks ? pair.legacy : pair.mainworks, 'machine', basename(resolved)) : null;
  return sibling && sibling !== resolved ? sibling : null;
}
async function readMachineJson<T>(file: string, parse: (text: string) => T[]): Promise<T[]> {
  const resolved = resolve(file), sibling = siblingHostsFile(resolved);
  return (await Promise.all((sibling && existsSync(sibling) ? [resolved, sibling] : [resolved]).map(p => readFile(p, 'utf8').then(parse, () => [])))).flat();
}
async function writeMachineJson(file: string, value: unknown) {
  const payload = JSON.stringify(value, null, 2) + '\n', sibling = siblingHostsFile(file);
  await ensureParent(file); await writeFile(file, payload);
  if (sibling && existsSync(sibling)) await writeFile(sibling, payload);
}
export const readHosts = async (file = hostsFile()): Promise<HostRecord[]> => deduplicateHostRecords(await readMachineJson(file, parseHostRecords));
const writeHosts = (file: string, hosts: HostRecord[]) => writeMachineJson(file, deduplicateHostRecords(hosts));
const removedHostsFile = (file = hostsFile()) => join(dirname(file), 'hosts-removed.json');
const readRemovedHosts = async (file = hostsFile()) => new Set(await readMachineJson(removedHostsFile(file), text => parseJsonArray(text, (entry): entry is string => typeof entry === 'string')));
const writeRemovedHosts = (file: string, targets: Iterable<string>) => writeMachineJson(removedHostsFile(file), [...new Set(targets)].sort());
async function updateHosts(file: string, hosts: HostRecord[], patchFor: (host: HostRecord) => { login?: string; factory?: string; sessions?: number } | null): Promise<HostRecord[]> {
  let changed = false;
  const next = hosts.map(host => {
    const patch = patchFor(host), factories = patch ? mergeFactories(host.factories, patch.factory) : null;
    if (!patch || (!(patch.login && host.login !== patch.login) && factories!.length === (host.factories?.length ?? 0) && (patch.sessions === undefined || host.sessions === patch.sessions))) return host;
    changed = true;
    return { ...host, ...pickHostFields({ login: patch.login || host.login, sessions: patch.sessions ?? host.sessions, factories: factories! }) };
  });
  if (changed) await writeHosts(file, next);
  return next;
}
const updateRemovedHosts = async (file: string, mutate: (removed: Set<string>) => boolean) => { const removed = await readRemovedHosts(file); if (mutate(removed)) await writeRemovedHosts(file, removed); };
export const helperSigningKeyFile = (home?: string) => join(ownerMachineDirectory(home), 'helper-signing-key');
export const tailnetPeersFile = (home?: string) => join(ownerMachineDirectory(home), 'tailnet-peers.json');
const defaultSshIdentityNames = ['id_ed25519', 'id_ecdsa', 'id_rsa', 'id_ed25519_sk', 'id_ecdsa_sk'] as const;
export const sshIdentityArgs = (config?: string, home = homedir()): string[] =>
  existsSync(helperSigningKeyFile(config)) ? [...new Set([...defaultSshIdentityNames.map(n => join(home, '.ssh', n)).filter(existsSync), helperSigningKeyFile(config)])].flatMap(f => ['-i', f]) : [];
export function helperSigner(home?: string) {
  const file = helperSigningKeyFile(home);
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    const pair = mkdtempSync(join(dirname(file), '.helper-signing-key-'));
    try { execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'mainworks-helper', '-f', join(pair, 'key')], { stdio: 'ignore' }); try { linkSync(join(pair, 'key'), file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; } }
    finally { rmSync(pair, { recursive: true, force: true }); }
  }
  return execFileSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/).slice(0, 2).join(' ');
}
const signHelper = (text: string, home?: string) => execFileSync('ssh-keygen', ['-Y', 'sign', '-q', '-f', helperSigningKeyFile(home), '-n', 'mainworks-helper'], { input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });

/** The one-time script `host prepare` prints for the host's owner to run with sudo (GY-3688). */
export function hostPrepareScript(publicKey: string, shim = { script: hostShimScript, digest: hostShimDigest }, signer = helperSigner()) {
  return buildHostPrepareScript(publicKey, { hostUser, computePort, signer, shim });
}

export async function localPublicKey(home = homedir()) {
  for (const name of ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub']) { const key = await readFile(join(home, '.ssh', name), 'utf8').catch(() => null); if (key?.trim()) return key.trim(); }
  if (home === homedir() && existsSync(helperSigningKeyFile())) return helperSigner();
  throw new Error(`No SSH public key in ${join(home, '.ssh')}: create one with ssh-keygen -t ed25519, then run that command again`);
}
const shareFields = ['shards', 'shards-total', 'shards-used', 'shards-others', 'containers', 'containers-total', 'containers-used', 'sessions', 'sessions-total', 'sessions-used', 'sessions-others'] as const;
function parseHostShare(text: string): HostShareProbe | null {
  const line = /^share (.+)$/m.exec(text)?.[1];
  if (!line) return null;
  const pairs = Object.fromEntries(line.split(/\s+/).map(part => { const eq = part.indexOf('='); return eq > 0 ? [part.slice(0, eq), part.slice(eq + 1)] : ['', '']; }));
  return pairs.install && !shareFields.some(k => !Number.isFinite(Number(pairs[k])))
    ? { install: pairs.install, ...Object.fromEntries(shareFields.map(k => [k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()), Number(pairs[k])])) } as HostShareProbe : null;
}
export function parseHostProbe(text: string) {
  if (new RegExp("^(?:" + legacyName + "|mainworks)-no-docker$", "m").test(text)) return null;
  const number = (pattern: RegExp) => { const value = Number(pattern.exec(text)?.[1]); return Number.isFinite(value) ? value : null; };
  const tempMedian = number(/^temp-median (\d+)$/m), tempLimit = /^temp-limit (\d+)(?: (.+))?$/m.exec(text);
  const temps = [...text.matchAll(/^temp (\S+) (\d+)$/gm)].filter(m => cpuSensorNames.includes(m[1]!)).map(m => Math.floor(Number(m[2]) / 1000));
  const user = /^user (\d+) ?(.*)$/m.exec(text), verbs = /^verbs (.*)$/m.exec(text)?.[1]?.split(' ').filter(Boolean) ?? null, share = parseHostShare(text), launchChecks = parseProbeLaunchChecks(text);
  const sliceMemory = /^slice-memory (\S+) (\S+)$/m.exec(text);
  return { sliceCpuWeight: /^slice-cpu-weight /m.test(text) ? number(/^slice-cpu-weight (\d+)$/m) : undefined, sliceMemoryCapped: sliceMemory ? (sliceMemory[1] === 'max' || sliceMemory[2] === 'max' ? false : /^\d+$/.test(sliceMemory[1]!) && /^\d+$/.test(sliceMemory[2]!) ? true : null) : undefined, shim: /^shim ([0-9a-f]{64})$/m.exec(text)?.[1] ?? null, verbs, migrated: /^migrated 1$/m.test(text), compose: /^compose \S/m.test(text), sandbox: /^sandbox 1$/m.test(text), cores: number(/^cores (\d+)$/m), load: number(/^load ([\d.]+)$/m), runs: number(/^runs\s+(\d+)$/m), celsius: tempMedian ?? (temps.length ? Math.max(...temps) : null), limit: tempLimit ? Number(tempLimit[1]) : trialHotCelsius, sensor: tempLimit?.[2]?.trim() || null, stat: cpuStatTotals(text), containers: [...text.matchAll(/^container (\S+) (\S+ \S+) ([+-]\d\d)(\d\d)/gm)].map(m => ({ name: m[1]!, startedAt: new Date(`${m[2]!.replace(' ', 'T')}${m[3]}:${m[4]}`).toISOString() })), turboOff: /^turbo-off ([01])$/m.exec(text) ? /^turbo-off 1$/m.test(text) : null, uid: user ? Number(user[1]) : null, groups: user ? user[2]!.split(/\s+/).filter(Boolean) : [], ...(share ? { share } : {}), ...(launchChecks ? { launchChecks } : {}) };
}
const targetHost = (target: string) => target.replace(/^.*@/, '').replace(/:\d+$/, '');
const parseSshConfig = (output: string) => ({ hostname: /^hostname (\S+)$/m.exec(output)?.[1] ?? null, port: /^port (\d+)$/m.exec(output)?.[1] ?? null });
function loginTargetFromSsh(target: string, sshOutput: string, account = userInfo().username): string {
  const { hostname: resolvedHost, port } = parseSshConfig(sshOutput), explicitUser = target.includes('@') ? target.split('@')[0]! : null;
  const isCompute = !explicitUser || explicitUser === hostUser || explicitUser === 'root';
  return `${isCompute ? account : explicitUser}@${resolvedHost && (isCompute || port === String(computePort)) ? resolvedHost : targetHost(target)}`;
}
const sshConfigArgs = () => { const config = join(homedir(), '.ssh', 'config'); return homedir() !== userInfo().homedir && existsSync(config) ? ['-F', config] : []; };
const sshGArgs = (target: string, useConfig = true) => [...(useConfig ? sshConfigArgs() : []), '-G', ...sshTarget(target)];
const sshConfig = async (target: string, run: ChildRun, useConfig = true) => String(await Promise.resolve(run('ssh', sshGArgs(target, useConfig), { timeoutMs: 5_000 })).catch(() => ''));
const resolveLoginTarget = async (target: string, run: ChildRun = defaultChildRun) => loginTargetFromSsh(target, await sshConfig(target, run));
export const hostLoginTarget = (target: string, login?: string) => {
  if (login) return login;
  const result = spawnSync('ssh', sshGArgs(target), { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
  return loginTargetFromSsh(target, result.status === 0 ? result.stdout : '');
};
export const hostAddCommand = (target: string, login?: string) => `mainworks host add ${hostLoginTarget(target, login)}`;
const outdatedShimReason = (target: string, missing: readonly string[] = [], login?: string) => `${target}'s mainworks-host-shim is older than this release: run ${hostAddCommand(target, login)}${missing.length ? ` (it lacks ${missing.join(', ')})` : ''}`;
const lastLine = (text: string) => text.trim().split('\n').filter(Boolean).at(-1) ?? '';
export const sshTarget = (target: string) => { const port = /^(.+@.+):(\d+)$/.exec(target); return port ? ['-p', port[2]!, port[1]!] : [target]; };
const knownHostsFor = (options: { file?: string; knownHosts?: string }) => options.knownHosts ?? (options.file ? join(dirname(options.file), 'known_hosts') : hostKnownHostsFile());
const sshArgs = (target: string, verb: string, knownHosts: string, extraArgs: readonly string[] = [], connectTimeout = 5) =>
  ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${connectTimeout}`, ...sshIdentityArgs(), ...hostKeySshOptions(knownHosts), ...extraArgs, ...sshTarget(target), verb];
const ssh = async (target: string, verb: string, run: ChildRun, knownHosts = hostKnownHostsFile(), extraArgs: readonly string[] = [], timeoutMs = 15_000, connectTimeout = 5) =>
  (await ensureParent(knownHosts).catch(() => {}), run('ssh', sshArgs(target, verb, knownHosts, extraArgs, connectTimeout), { timeoutMs }));
const sshPipe = async (target: string, verb: string, input: string, run: ChildRun, knownHosts: string, extraArgs: readonly string[] = []) =>
  (await ensureParent(knownHosts).catch(() => {}), run('sh', ['-c', `printf %s ${shellQuote(input)} | ${['ssh', ...sshArgs(target, verb, knownHosts, extraArgs)].map(shellQuote).join(' ')}`], { timeoutMs: 15_000 }));
export const sshSessionEnv = (env: Record<string, string>, { cli, gitName, gitEmail }: { cli: string; gitName?: string; gitEmail?: string }): Record<string, string> => ({
  ...(gitName ? { GIT_AUTHOR_NAME: gitName, GIT_COMMITTER_NAME: gitName } : {}), ...(gitEmail ? { GIT_AUTHOR_EMAIL: gitEmail, GIT_COMMITTER_EMAIL: gitEmail } : {}),
  ...env, HOME: '/tmp/mainworks-home', MAINWORKS_CLI: cli, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*',
});
/** GY-5249: cap any single SSH stderr line so an oversized remote frame or output never hits V8's string limit (RangeError: Invalid string length). */
export const defaultMaxStderrLineBytes = 64 * 1024 * 1024;
export function spawnSshSession(
  words: readonly string[], command: string,
  handlers: { stdin?: string; stdio?: ['inherit' | 'pipe', 'pipe', 'inherit' | 'pipe']; signal?: AbortSignal; maxStderrLineBytes?: number; onStdout?: (chunk: Buffer) => void; onStderrLine?: (line: string, write: (text: string) => void) => void; onStderrOverflow?: (bytes: number) => void; onError?: (error: Error) => void; onClose?: (status: number | null, signal: NodeJS.Signals | null) => void; beforeClose?: () => Promise<void> } = {},
): Promise<number> {
  return new Promise<number>(resolve => {
    const child = spawn('ssh', [...words, command], { stdio: handlers.stdio ?? ['pipe', 'pipe', 'pipe'] });
    const forward = (signal: NodeJS.Signals) => { try { child.kill(signal); } catch {} }, onAbort = () => forward('SIGTERM');
    const cleanup = () => { process.off('SIGTERM', forward); process.off('SIGINT', forward); handlers.signal?.removeEventListener('abort', onAbort); }, write = (text: string) => { child.stdin?.write(text); };
    process.on('SIGTERM', forward); process.on('SIGINT', forward); child.stdin?.on('error', () => {});
    if (handlers.signal?.aborted) onAbort(); else handlers.signal?.addEventListener('abort', onAbort, { once: true });
    if (handlers.stdin) write(handlers.stdin);
    if (handlers.onStdout && child.stdout) child.stdout.on('data', handlers.onStdout);
    if (handlers.onStderrLine && child.stderr) {
      const limit = handlers.maxStderrLineBytes ?? defaultMaxStderrLineBytes;
      let parts: Buffer[] = [], buffered = 0, skipping = false, skipped = 0;
      const emit = (buf: Buffer) => {
        const text = buf.toString('utf8');
        handlers.onStderrLine!(text.endsWith('\r') ? text.slice(0, -1) : text, write);
      };
      child.stderr.on('data', (chunk: Buffer) => {
        let offset = 0;
        while (offset < chunk.length) {
          const nl = chunk.indexOf(0x0a, offset);
          if (nl === -1) {
            const slice = chunk.subarray(offset);
            if (skipping) skipped += slice.length;
            else if (buffered + slice.length > limit) { skipping = true; skipped = buffered + slice.length; parts = []; buffered = 0; }
            else { parts.push(slice); buffered += slice.length; }
            return;
          }
          const slice = chunk.subarray(offset, nl);
          if (skipping) { handlers.onStderrOverflow?.(skipped + slice.length); skipping = false; skipped = 0; }
          else if (buffered + slice.length > limit) { handlers.onStderrOverflow?.(buffered + slice.length); parts = []; buffered = 0; }
          else { emit(parts.length ? Buffer.concat([...parts, slice], buffered + slice.length) : slice); parts = []; buffered = 0; }
          offset = nl + 1;
        }
      });
      child.stderr.on('end', () => {
        if (skipping) { handlers.onStderrOverflow?.(skipped); skipping = false; skipped = 0; }
        else if (buffered > 0) { emit(parts.length === 1 ? parts[0]! : Buffer.concat(parts, buffered)); parts = []; buffered = 0; }
      });
    }
    child.on('error', error => { cleanup(); handlers.onError?.(error); resolve(255); });
    child.on('close', (status, signal) => { cleanup(); handlers.onClose?.(status, signal); void (handlers.beforeClose?.() ?? Promise.resolve()).then(() => resolve(status ?? 255)); });
  });
}
export async function cleanupSshSession(options: { timer?: ReturnType<typeof setInterval> | null; tasks?: readonly (() => unknown | Promise<unknown>)[]; scratch?: string }): Promise<void> {
  if (options.timer) clearInterval(options.timer);
  for (const task of options.tasks ?? []) await Promise.resolve().then(task).catch(() => {});
  if (options.scratch) await rm(options.scratch, { recursive: true, force: true }).catch(() => {});
}
const errorText = (error: any) => `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
const isSshTransportError = (error: any) => error?.status === 255 || Boolean(error?.timedOut);
const hostKeyChanged = (error: any) => /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed/i.test(errorText(error));
const sshPermissionDenied = (error: any) => /permission denied/i.test(errorText(error));
export const isSshKeyRefusal = (reason: string) => /refused this session's SSH key \(Permission denied\)/i.test(reason);
const sshFailure = (target: string, error: any, knownHosts: string) => hostKeyChanged(error)
  ? `${target}'s SSH host key changed: remove its old line from ${knownHosts} if you rebuilt the host`
  : sshPermissionDenied(error)
    ? `${target} refused this session's SSH key (Permission denied): authorize this machine's key on ${target} or run with an SSH identity that can reach it`
    : `${target} is unreachable over SSH: ${lastLine(String(error?.stderr ?? '')) || (error?.timedOut ? 'no answer within 15 seconds' : String(error?.message ?? error))}`;
const sshShare = (target: string, verb: string, input: string, action: string, label: string, run: ChildRun, knownHosts: string) =>
  sshPipe(target, verb, input, run, knownHosts).then(() => label, (error: any) => {
    throw new Error(`${target} was not ${action}: ${isSshTransportError(error) ? sshFailure(target, error, knownHosts) : lastLine(String(error?.stderr ?? '')).replace(/^mainworks-host-shim refuses(?: the key)?: /, '') || `exit ${error?.status}`}`);
  });
const shimUpdateForm = (verbs?: readonly string[] | null): 'v2' | 'v1' | null => verbs?.includes('update-shim:2') ? 'v2' : verbs?.includes('update-shim:1') ? 'v1' : null;
function noDockerReason(name: string, output: string, login?: string) {
  const [, enabled, active] = /^docker-unit (\S*) ?(\S*)$/m.exec(output) ?? [];
  // GY-4884: its Docker took too long to answer, or one of the helper's Docker calls timed out since Docker last answered.
  return /^docker-hung$/m.test(output) ? `${name}: ${dockerNotAnswering}; restart it there: sudo systemctl --user -M ${hostUser}@ restart docker`
    : active === 'failed' ? `${name} answers but its Docker failed (docker.service failed): see journalctl --user -u docker.service as ${hostUser} there, or run ${hostAddCommand(name, login)}`
    : enabled && enabled !== 'enabled' ? `${name} answers but its Docker is not enabled (docker.service is ${enabled}), so it stops at reboot: run ${hostAddCommand(name, login)}`
    : `${name} answers but its Docker does not: run ${hostAddCommand(name, login)}`;
}
export async function probeHost(target: string | null, run: ChildRun = defaultChildRun, knownHosts = hostKnownHostsFile(), login?: string) {
  let output: string;
  try { output = String(await (target ? ssh(target, 'probe', run, knownHosts) : run('sh', ['-c', hostProbeScript], { timeoutMs: 15_000 }))); }
  catch (error: any) { return { ok: false as const, reason: !target ? `this machine could not be read: ${lastLine(String(error?.stderr ?? '')) || String(error?.message ?? error)}` : isSshTransportError(error) ? sshFailure(target, error, knownHosts) : `${target} does not answer mainworks-host-shim's probe: run ${hostAddCommand(target, login)}` }; }
  const reading = parseHostProbe(output);
  if (!reading) return { ok: false as const, reason: noDockerReason(target ?? 'this machine', output, login) };
  const missing = target ? missingTrialVerbs(reading) : [];
  return missing.length ? { ok: false as const, update: true, reason: outdatedShimReason(target!, missing, login), shim: reading.shim, verbs: reading.verbs } : { ok: true as const, ...reading };
}
export const skipHostHelperUpdate = (host: { updateError?: string; updateFailedAt?: string; updateDigest?: string } | undefined, now: number): boolean =>
  Boolean(host?.updateError && (isMissingSignersUpdateError(host.updateError) ? host.updateDigest === hostShimDigest : Boolean(host.updateFailedAt && now - Date.parse(host.updateFailedAt) < 3_600_000)));
const replaceHelperOverLogin = async (target: string, run: ChildRun, knownHosts: string, login?: string) =>
  ssh(login ?? await resolveLoginTarget(target, run), `sudo -n sh -c ${shellQuote(hostHelperReplaceScript(await localPublicKey(), { hostUser, signer: helperSigner() }))}`, run, knownHosts, [], 30_000).then(() => true, () => false);
async function updateHostShim(target: string, run: ChildRun, knownHosts: string, form: 'v1' | 'v2' = 'v2'): Promise<string | null> {
  let payload: string, body: string;
  try { payload = hostShimScriptWithSigner(helperSigner()); body = form === 'v2' ? signHelper(payload) + payload : payload; }
  catch (error: any) { return `this machine could not sign the helper: ${String(error?.message ?? error).split('\n')[0]}`; }
  return sshPipe(target, `update-shim ${sha256(payload)}`, body, run, knownHosts, form === 'v2' ? ['-o', 'SetEnv=MAINWORKS_SIGNERS=/etc/ssh/mainworks_helper_signers'] : []).then(() => null, (error: any) =>
    lastLine(String(error?.stderr ?? '')) || (error?.timedOut ? 'no answer within 15 seconds' : error?.status !== undefined ? `exit ${error.status}` : lastLine(String(error?.message ?? '')) || 'exit signal'));
}
const lacksHelperVerbs = (probe: Awaited<ReturnType<typeof probeHost>>) => probe.shim !== undefined && missingHelperVerbs({ shim: probe.shim, verbs: probe.verbs ?? null }).length > 0;
async function applyHostHelperUpdate(target: string, verbs: readonly string[] | null | undefined, run: ChildRun, knownHosts: string, login?: string, requireCurrent = false) {
  let error: string | null = 'no update form';
  for (const form of (['v2', 'v1'] as const).filter(f => verbs?.includes(`update-shim:${f[1]}`))) { error = await updateHostShim(target, run, knownHosts, form); if (!error) break; }
  if (error && isMissingSignersUpdateError(error) && await replaceHelperOverLogin(target, run, knownHosts, login)) error = null;
  if (error) return { error, probe: undefined };
  const probe = await probeHost(target, run, knownHosts, login);
  const failed = requireCurrent ? (!probe.ok ? probe.reason : probe.shim === hostShimDigest ? null : 'it took the update but still runs the older helper') : (lacksHelperVerbs(probe) ? 'it took the update but still runs the older helper' : null);
  return { error: failed, probe };
}
export async function refreshHostHelper(target: string, options: { run?: ChildRun; knownHosts?: string; login?: string } = {}): Promise<string | null> {
  const run = options.run ?? defaultChildRun, knownHosts = options.knownHosts ?? hostKnownHostsFile(), probe = await probeHost(target, run, knownHosts, options.login);
  if (!probe.ok && !('update' in probe)) return probe.reason;
  if (probe.shim === hostShimDigest) return null;
  return shimUpdateForm(probe.verbs) ? (await applyHostHelperUpdate(target, probe.verbs, run, knownHosts, options.login, true)).error : `${target}'s helper cannot self-update: ${hostAddCommand(target, options.login)}`;
}
const opensPlainShell = (target: string, run: ChildRun, knownHosts: string) =>
  ssh(target, 'echo mainworks-plain-shell', run, knownHosts).then(out => String(out).includes('mainworks-plain-shell') ? 'yes' : 'no', (error: any) => isSshTransportError(error) ? sshFailure(target, error, knownHosts) : 'no');
async function operatorLogin(target: string, run: ChildRun = defaultChildRun, account = userInfo().username, knownHosts = hostKnownHostsFile()) {
  const login = `${account}@${parseSshConfig(await sshConfig(target, run, false)).hostname ?? targetHost(target)}`;
  return { login, unattended: await ssh(login, 'true', run, knownHosts, ['-p', '22']).then(() => true, () => false) };
}
const loginUser = async (target: string, run: ChildRun) => target.includes('@') ? target.split('@')[0]! : /^user (\S+)$/m.exec(await sshConfig(target, run, false))?.[1] ?? hostUser;
export function parseTailnetPeers(raw: string): Record<string, string> {
  const peers: Record<string, string> = {};
  let parsed: { Self?: any; Peer?: Record<string, any> } | null = null;
  try { parsed = JSON.parse(raw); } catch { return peers; }
  for (const node of [parsed?.Self, ...Object.values(parsed?.Peer ?? {})]) {
    if (!node || typeof node !== 'object') continue;
    const hostName = node.HostName?.trim().toLowerCase() ?? '', dnsName = node.DNSName?.trim().toLowerCase().replace(/\.$/, '') ?? '', ips: unknown[] = Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs : [];
    const addr = ips.find((ip): ip is string => typeof ip === 'string' && !ip.includes(':')) ?? (typeof ips[0] === 'string' ? ips[0] : null) ?? (dnsName || null);
    if (addr) for (const key of [hostName, dnsName, dnsName.split('.')[0] ?? '']) if (key && key !== addr.toLowerCase()) peers[key] = addr;
  }
  return peers;
}
const liveTailnetPeers = async (run: ChildRun) => parseTailnetPeers(String(await run('tailscale', ['status', '--json'], { timeoutMs: 2_000 })));
export async function refreshTailnetPeers(options: { configHome?: string; run?: ChildRun } = {}): Promise<Record<string, string>> {
  const file = tailnetPeersFile(options.configHome);
  try { const peers = await liveTailnetPeers(options.run ?? defaultChildRun); await ensureParent(file); await writeFile(file, JSON.stringify(peers, null, 2) + '\n', { mode: 0o600 }); return peers; }
  catch { return readTailnetPeers(options.configHome); }
}
export async function readTailnetPeers(configHome?: string): Promise<Record<string, string>> {
  try { const parsed = JSON.parse(await readFile(tailnetPeersFile(configHome), 'utf8')) as unknown; return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[0] === 'string' && typeof e[1] === 'string')) : {}; }
  catch { return {}; }
}
export async function resolveTailnetAddress(host: string, run: ChildRun = defaultChildRun, configHome?: string): Promise<string | null> {
  const needle = host.trim().toLowerCase().replace(/\.$/, '');
  const pick = (map: Record<string, string>) => { const addr = map[needle]; return addr && addr.toLowerCase() !== needle ? addr : null; };
  return needle ? (await liveTailnetPeers(run).then(pick, () => null)) ?? pick(await readTailnetPeers(configHome)) : null;
}
const replaceTargetHost = (target: string, newHost: string) => `${target.includes('@') ? `${target.split('@')[0]}@` : ''}${newHost}${/:\d+$/.exec(target)?.[0] ?? ''}`;
const isSudoPasswordError = (text: string) => /sudo:.*(?:password is required|a terminal is required|no tty present|askpass)/i.test(text);
const isSshConnectError = (error: any, text: string) => !sshPermissionDenied(error) && (error?.status === 255 || error?.timedOut || /connection refused|no route to host|could not resolve hostname|name or service not known|unreachable over ssh/i.test(text));
async function prepareOverSsh(target: string, script: string, knownHosts: string, options: { interactive: boolean; run: ChildRun }) {
  await ensureParent(knownHosts).catch(() => {});
  if (options.interactive) {
    let output = '', errored = false;
    const code = await spawnSshSession(['-t', ...sshIdentityArgs(), ...hostKeySshOptions(knownHosts), ...sshTarget(target)], `sudo sh -c ${shellQuote(script)}`, {
      stdio: ['inherit', 'pipe', 'inherit'], onStdout: chunk => { output += chunk; process.stdout.write(chunk); }, onError: () => { errored = true; },
    });
    if (code === 0) return output;
    throw Object.assign(new Error(`${target} was not prepared: the script stopped${errored ? '' : ` (exit ${code})`}; its output is above`), !errored && code === 255 ? { sshConnectFailed: true } : {});
  }
  try { return String(await ssh(target, `sudo -n sh -c ${shellQuote(script)}`, options.run, knownHosts, [], 120_000, 10)); }
  catch (error: any) {
    const detail = errorText(error);
    if (isSudoPasswordError(detail)) throw new Error(`${target} needs a sudo password once to prepare ${hostUser}: run mainworks host add ${target}`);
    if (sshPermissionDenied(error)) throw new Error(sshFailure(target, error, knownHosts));
    throw Object.assign(new Error(`${target} was not prepared: ${lastLine(String(error?.stderr ?? '')) || (error?.timedOut ? 'no answer within 120 seconds' : String(error?.message ?? error))}`), isSshConnectError(error, detail) ? { sshConnectFailed: true } : {});
  }
}
export async function addHost(target: string, options: { file?: string; knownHosts?: string; run?: ChildRun; terminal?: boolean; publicKey?: string; factory?: string; prepare?: boolean } = {}) {
  const file = options.file ?? hostsFile(), run = options.run ?? defaultChildRun, knownHosts = knownHostsFor(options), factory = options.factory ?? setting('REPOSITORY') ?? undefined;
  if (target.length > 300 || !hostTargetPattern.test(target)) throw new Error(`Name the host as USER@HOST, USER@HOST:PORT or an ssh-config alias, for example ${hostUser}@worker-east:${computePort}: got ${JSON.stringify(target)}`);
  const record = (t: string, checkOp: boolean, login?: string) => recordHost(t, file, run, knownHosts, checkOp, login, factory);
  if (['root', hostUser].includes(await loginUser(target, run))) {
    try { return await record(target, true); }
    catch (error: any) {
      const addr = isSshConnectError(error, String(error?.message ?? '')) ? await resolveTailnetAddress(targetHost(target), run) : null;
      if (!addr) throw error;
      return record(replaceTargetHost(target, addr), true);
    }
  }
  const existing = await readHosts(file), login = await resolveLoginTarget(target, run), host = targetHost(login);
  const inCluster = existing.find(e => e.target === target || targetHost(e.target) === targetHost(target) || targetHost(e.target) === host || e.login === login || (e.login ? targetHost(e.login) === host : false));
  const loginTarget = inCluster?.login ?? login;
  let candidates = [...new Set([...(inCluster ? [inCluster.target] : []), `${hostUser}@${host}`, `${hostUser}@${host}:${computePort}`, target])];
  let probes = await Promise.all(candidates.map(c => probeHost(c, run, knownHosts, loginTarget))), tailnetAddr: string | null | undefined;
  const resolveTailnet = async () => tailnetAddr === undefined ? (tailnetAddr = await resolveTailnetAddress(host, run)) : tailnetAddr;
  if (probes.every(p => !p.ok && !('shim' in p))) {
    const addr = await resolveTailnet(), extra = addr ? [`${hostUser}@${addr}`, `${hostUser}@${addr}:${computePort}`].filter(c => !candidates.includes(c)) : [];
    if (extra.length) { candidates = [...candidates, ...extra]; probes = [...probes, ...(await Promise.all(extra.map(c => probeHost(c, run, knownHosts, loginTarget))))]; }
  }
  const current = candidates.find((_, i) => { const p = probes[i]!; return p.ok && p.shim === hostShimDigest; });
  if (current && !options.prepare) return { ...(await record(current, false, loginTarget)), target: current, prepared: true };
  const updatableIndex = candidates.findIndex((_, i) => { const p = probes[i]!; return 'shim' in p && p.shim !== hostShimDigest && Boolean(shimUpdateForm(p.verbs)); });
  if (updatableIndex >= 0 && !options.prepare) {
    const updatable = candidates[updatableIndex]!, probed = probes[updatableIndex]!;
    if (!(await applyHostHelperUpdate(updatable, 'verbs' in probed ? probed.verbs : null, run, knownHosts, loginTarget, true)).error) return { ...(await record(updatable, false, loginTarget)), target: updatable, prepared: false };
  }
  const interactive = options.terminal ?? Boolean(process.stdin.isTTY && process.stdout.isTTY), script = hostPrepareScript(options.publicKey ?? await localPublicKey());
  let effectiveHost = host, effectiveLogin = loginTarget, output: string;
  try { output = await prepareOverSsh(loginTarget, script, knownHosts, { interactive, run }); }
  catch (error: any) {
    const addr = error?.sshConnectFailed ? await resolveTailnet() : null;
    if (!addr) throw error;
    effectiveHost = addr; effectiveLogin = replaceTargetHost(loginTarget, addr);
    output = await prepareOverSsh(effectiveLogin, script, knownHosts, { interactive, run });
  }
  const port = /host add \S+?:(\d+)\s*$/m.exec(output)?.[1], compute = `${hostUser}@${effectiveHost}${port ? `:${port}` : ''}`;
  return { ...(await record(compute, false, effectiveLogin)), target: compute, prepared: false };
}
async function hostKeys(target: string, run: ChildRun) {
  const { hostname, port } = parseSshConfig(await sshConfig(target, run));
  const output = String(await Promise.resolve(run('ssh-keyscan', ['-T', '5', '-p', port ?? '22', hostname ?? targetHost(target)], { timeoutMs: 10_000 })).catch(() => ''));
  return new Set([...output.matchAll(/^\S+ ((?:ssh|ecdsa|sk)-\S+ \S+)$/gm)].map(match => match[1]!));
}
async function recordHost(target: string, file: string, run: ChildRun, knownHosts: string, checkOperator = true, login?: string, factory?: string) {
  const hosts = await readHosts(file);
  if (hosts.some(h => h.target === target)) return { added: false, target, hosts: await updateHosts(file, hosts, h => h.target === target ? { login, factory } : null) };
  if (hosts.length) {
    const [keys, ...others] = await Promise.all([target, ...hosts.map(h => h.target)].map(name => hostKeys(name, run)));
    const matched = hosts.find((_, i) => [...others[i]!].some(k => keys!.has(k)));
    if (matched) return { added: false, target, matched: matched.target, hosts: await updateHosts(file, hosts, h => h.target === matched.target ? { factory } : null) };
  }
  const refuse = (reason: string): never => { throw new Error(`${target} was not added: ${reason}`); }, shell = await opensPlainShell(target, run, knownHosts);
  if (shell === 'yes') refuse(`its SSH key opens a plain shell, so Mainworks could reach everything that user can; run ${hostAddCommand(target, login)}`);
  if (shell !== 'no') refuse(shell);
  const probe = await probeHost(target, run, knownHosts, login);
  if (!probe.ok) return refuse(probe.reason);
  if (probe.uid === 0) refuse(`it logs in as root; run ${hostAddCommand(target, login)}, which creates the unprivileged ${hostUser} user`);
  if (probe.groups.includes('docker')) refuse(`${target.split('@')[0]} is in the docker group, which is root on that host; run ${hostAddCommand(target, login)} for ${hostUser} with rootless Docker`);
  const next = [...hosts, { target, addedAt: new Date().toISOString(), ...pickHostFields({ login, factories: mergeFactories(factory) }) }];
  await writeHosts(file, next); await updateRemovedHosts(file, removed => removed.delete(target));
  return { added: true, target, hosts: next, probe, operator: checkOperator ? await operatorLogin(target, run, userInfo().username, knownHosts) : null };
}
export const sshEd25519PublicKeyPattern = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}(?: [A-Za-z0-9@._+-]{1,100})?$/;
export const shareHost = (target: string, publicKey: string, options: { remove?: boolean; run?: ChildRun; knownHosts?: string } = {}) =>
  sshShare(target, options.remove ? 'unshare' : 'share', `${publicKey}\n`, options.remove ? 'unshared' : 'shared', publicKey.trim().split(/\s+/)[2] ?? 'that key', options.run ?? defaultChildRun, options.knownHosts ?? hostKnownHostsFile());
export async function shareHostKeySigned(target: string, publicKey: string, options: { run?: ChildRun; knownHosts?: string; configHome?: string } = {}) {
  const trimmed = publicKey.trim();
  if (!sshEd25519PublicKeyPattern.test(trimmed)) throw new Error(`${target} was not shared: not one ssh-ed25519 public key line`);
  helperSigner(options.configHome);
  return sshShare(target, 'share-key', signHelper(`${trimmed}\n`, options.configHome) + `${trimmed}\n`, 'shared', trimmed.split(/\s+/)[2] ?? 'that key', options.run ?? defaultChildRun, options.knownHosts ?? hostKnownHostsFile(options.configHome));
}
const mergeClusterHosts = (local: readonly HostRecord[], remote: readonly HostRecord[], factory?: string): HostRecord[] =>
  deduplicateHostRecords([...local, ...remote.filter(e => typeof e?.target === 'string' && hostTargetPattern.test(e.target)).map(e => ({
    target: e.target, addedAt: typeof e.addedAt === 'string' && e.addedAt ? e.addedAt : new Date().toISOString(),
    ...pickHostFields({ sessions: typeof e.sessions === 'number' ? e.sessions : undefined, login: typeof e.login === 'string' ? e.login : undefined, hotCelsius: typeof e.hotCelsius === 'number' ? e.hotCelsius : undefined, factories: mergeFactories(e.factories, e.factory, factory) }),
  }))]);
export interface ClusterJoinResult { target: string; added: boolean; error?: string }
const clusterJoinAttempted = new Map<string, number>(), clusterJoinRetryMs = 10 * 60_000;
export async function syncClusterHosts(options: {
  url: string; host?: string; token: string; publicKey?: string; file?: string; knownHosts?: string; localHost?: string;
  factory?: string; previous?: readonly HostReading[]; force?: boolean; fetch?: typeof fetch; timeoutMs?: number;
}): Promise<{ hosts: HostRecord[]; joined: ClusterJoinResult[] }> {
  const file = options.file ?? hostsFile(), base = options.url.replace(/\/+$/, ''), fetcher = options.fetch ?? fetch, timeoutMs = options.timeoutMs ?? 20_000;
  const headers: Record<string, string> = { Authorization: `Bearer ${options.token}`, ...(options.factory ? { 'X-Mainworks-Factory': options.factory } : {}) };
  const fetchJson = async <T>(path: string, label: string, body?: unknown): Promise<T> => {
    const res = await fetcher(`${base}${path}`, { ...(body ? { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { headers }), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`cluster host ${label} ${options.host ?? base} answered HTTP ${res.status}${body ? await res.text().then(d => d ? `: ${d}` : '', () => '') : ''}`);
    return res.json() as Promise<T>;
  };
  const listed = await fetchJson<{ hosts?: HostRecord[] }>('/hosts', 'list from');
  const [local, removed] = await Promise.all([readHosts(file), readRemovedHosts(file)]);
  const filterActive = (entries: HostRecord[]) => options.force ? entries : entries.filter(e => !removed.has(e.target));
  const activeRemote = filterActive(Array.isArray(listed.hosts) ? listed.hosts : []);
  if (!activeRemote.length) return { hosts: local, joined: [] };
  const now = Date.now(), localTargets = new Set(local.map(e => e.target)), awayTargets = new Set((options.previous ?? []).filter(r => r.away && !r.bench).map(r => r.host));
  const needsJoin = activeRemote.map(e => e.target).filter(t => options.force || !localTargets.has(t) || (awayTargets.has(t) && now - (clusterJoinAttempted.get(`${base}|${t}`) ?? 0) >= clusterJoinRetryMs));
  let joined: ClusterJoinResult[] = [], effectiveRemote = activeRemote;
  if (needsJoin.length) {
    for (const t of needsJoin) clusterJoinAttempted.set(`${base}|${t}`, now);
    const payload = await fetchJson<{ hosts?: HostRecord[]; results?: ClusterJoinResult[] }>('/hosts/join', 'join on', { publicKey: (options.publicKey ?? await localPublicKey()).trim(), ...(options.localHost ? { host: options.localHost } : {}), ...(options.factory ? { factory: options.factory } : {}), targets: needsJoin });
    if (Array.isArray(payload.hosts)) effectiveRemote = filterActive(payload.hosts);
    if (Array.isArray(payload.results)) joined = payload.results;
  }
  const merged = mergeClusterHosts(local, effectiveRemote, options.factory);
  if (JSON.stringify(merged) !== JSON.stringify(local)) await writeHosts(file, merged);
  if (options.force && effectiveRemote.some(e => removed.has(e.target))) { for (const e of effectiveRemote) removed.delete(e.target); await writeRemovedHosts(file, removed); }
  return { hosts: merged, joined };
}
export async function removeHost(target: string, options: { file?: string } = {}) {
  const file = options.file ?? hostsFile(), hosts = await readHosts(file);
  if (!hosts.some(h => h.target === target)) return { removed: false, hosts };
  const next = hosts.filter(h => h.target !== target);
  await writeHosts(file, next); await updateRemovedHosts(file, removed => { removed.add(target); return true; });
  return { removed: true, hosts: next };
}
const sessionHelperReason = (target: string, probe: Awaited<ReturnType<typeof probeHost>>, login?: string) =>
  probe.ok && probe.verbs?.includes('run-session:1') ? null : probe.ok || probe.update ? `${target}'s helper is older than this release and takes no sessions: run ${hostAddCommand(target, login)} first` : probe.reason;
export const sessionHelperProblem = async (target: string, run: ChildRun = defaultChildRun): Promise<string | null> => sessionHelperReason(target, await probeHost(target, run));
export async function setHostSessions(target: string, sessions: number, options: { file?: string; run?: ChildRun } = {}) {
  const file = options.file ?? hostsFile(), hosts = await readHosts(file);
  if (!Number.isSafeInteger(sessions) || sessions < 0 || sessions > 64) throw new Error(`Name how many sessions ${target} takes at once, 0 to 64: got ${sessions}`);
  if (!hosts.some(h => h.target === target)) throw new Error(`${target} is not added yet (add it with mainworks host add ${target} first)`);
  const run = options.run ?? defaultChildRun, probe = sessions ? await probeHost(target, run) : null, problem = probe && sessionHelperReason(target, probe);
  if (problem) throw new Error(problem);
  // GY-5502: a shared build machine caps sessions at its helper's total, so the owner's count becomes that total.
  if (probe?.ok && probe.share?.install === 'owner') await ssh(target, `share-sessions ${sessions}`, run).catch((error: any) => {
    throw new Error(`${target} kept its shared session total: ${lastLine(String(error?.stderr ?? '')) || String(error?.message ?? error)}`);
  });
  await updateHosts(file, hosts, h => h.target === target ? { sessions } : null);
}
/** Include configured machines before their first probe completes; status must not hide capacity. */
export function configuredHostReadings(readings: readonly HostReading[], configured: readonly HostRecord[]): HostReading[] {
  const seen = new Set(readings.filter(host => !host.local).map(host => machineName(host.host)));
  return [...readings, ...configured.filter(host => !seen.has(machineName(host.target))).map(host => ({
    host: host.target, factories: host.factories, missingReport: true, away: true,
    reason: 'Last reported never; last probe error: none recorded',
    cores: null, celsius: null, steal: null, runs: null,
  }))];
}

export async function readHostReadings(previous: HostReading[], options: { file?: string; knownHosts?: string; run?: ChildRun; local?: string; update?: boolean; factory?: string; log?: (line: string) => void } = {}): Promise<HostReading[]> {
  const knownHosts = knownHostsFor(options), factory = options.factory?.trim();
  if (options.update && !setting('CONFINEMENT')) await refreshTailnetPeers({ run: options.run }).catch(() => {});
  let listed = await readHosts(options.file).catch(() => []);
  if (factory && listed.length) listed = await updateHosts(options.file ?? hostsFile(), listed, () => ({ factory })).catch(() => listed);
  return Promise.all(([null, ...listed] as (HostRecord | null)[]).map(async record => {
    const target = record?.target ?? null, host = target ?? options.local ?? hostname(), was = previous.find(r => r.host === host);
    let login = record?.login, probe = await probeHost(target, options.run, knownHosts, login), updateError: string | undefined, updateFailedAt: string | undefined, updateDigest: string | undefined;
    if (options.update && target && lacksHelperVerbs(probe) && shimUpdateForm(probe.verbs)) {
      if (skipHostHelperUpdate(was, Date.now())) ({ updateError, updateFailedAt, updateDigest } = was!);
      else {
        const updated = await applyHostHelperUpdate(target, probe.verbs, options.run ?? defaultChildRun, knownHosts, login);
        if (updated.error) { updateError = updated.error; updateFailedAt = new Date().toISOString(); updateDigest = hostShimDigest; } else probe = updated.probe!;
      }
    }
    const [cooldown, bench] = await Promise.all([target ? sessionCooldown(target, options.file) : null, hostBench(target ?? localBenchKey, options.file)]);
    const at = new Date().toISOString(), since = was?.away ? was.since ?? was.at ?? at : at;
    const shared = { host, ...(target ? {} : { local: true }), ...(record?.factories?.length ? { factories: record.factories } : {}), at, ...(updateError ? { updateError, updateFailedAt, ...(updateDigest ? { updateDigest } : {}) } : {}), ...(cooldown ? { sessionCooldown: cooldown } : {}), ...(bench ? { bench } : {}) };
    if (!probe.ok) {
      if (target && (!login || login.startsWith(`${hostUser}@`))) login = await resolveLoginTarget(target, options.run);
      if (target && isSshKeyRefusal(probe.reason) && !(was?.away && was.reason === probe.reason)) options.log?.(`[hosts] ${probe.reason}`);
      return { ...shared, ...(login ? { login } : {}), away: true, since, ...('update' in probe ? { update: true } : {}), reason: probe.reason, cores: null, celsius: null, steal: null, runs: null, busy: null, stat: null };
    }
    const older = Boolean(target && (probe.shim !== hostShimDigest || (probe.verbs !== null && trialVerbs.some(v => !probe.verbs!.includes(v)))));
    const perInstallPool = Boolean(target && !hasSharedTrialSlots(probe)), memoryCapped = Boolean(target && !hasUncappedTrialMemory(probe)), migrated = Boolean(target && probe.migrated), e2eLocal = Boolean(target && !supportsNetworkedE2e(probeShimVerbs(probe)));
    if (target && (older || perInstallPool || memoryCapped || migrated || updateError || (typeof probe.sliceCpuWeight === 'number' && probe.sliceCpuWeight > 20) || probe.sliceMemoryCapped === false) && (!login || login.startsWith(`${hostUser}@`))) login = await resolveLoginTarget(target, options.run);
    const takesNone = record?.sessions && target ? sessionHelperReason(target, probe, login) : null;
    const limit = typeof record?.hotCelsius === 'number' && Number.isFinite(record.hotCelsius) ? record.hotCelsius : probe.limit;
    const reading = { ...shared, ...(target && probe.sliceCpuWeight !== undefined ? { sliceCpuWeight: probe.sliceCpuWeight } : {}), ...(target && probe.sliceMemoryCapped !== undefined ? { sliceMemoryCapped: probe.sliceMemoryCapped } : {}), ...(login ? { login } : {}), away: false, ...(older ? { older: true } : {}), ...(perInstallPool ? { perInstallPool: true } : {}), ...(memoryCapped ? { memoryCapped: true } : {}), ...(e2eLocal ? { e2eLocal: true } : {}), ...(migrated ? { migrated: true } : {}), ...(takesNone ? { takesNone } : {}), cores: probe.cores, celsius: probe.celsius, limit, ...(probe.sensor ? { sensor: probe.sensor } : {}), steal: stealPercent(was?.stat ?? null, probe.stat), runs: probe.runs, busy: probe.load, shim: probe.shim, containers: probe.containers.slice(0, 50), ...(probe.turboOff === null ? {} : { turboOff: probe.turboOff }), stat: probe.stat, ...(probe.share ? { share: probe.share } : {}) };
    return bench && target ? { ...reading, away: true, since, reason: bench.reason } : reading;
  }));
}

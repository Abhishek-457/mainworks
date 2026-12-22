import { legacyName } from '../../bin/legacy-names.mjs';
import { readConfig } from '../model/repository-policy.js';
// Concern: GY-3412 — a trial's test shards fanned out across hosts over SSH via mainworks-host-shim
// (src/host-shim.ts). A host that drops or turns away a shard has it re-queued elsewhere: capacity, never a fault.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { ChildRun } from '../child-runner.js';
import { shellQuote } from '../shell-quote.js';
import { hostShimDigest, probeShimVerbs, supportsCheckImages, supportsHeatLimit, supportsNetworkedE2e, supportsRunShardNonce, supportsWarmImageV2, yieldedShareLine } from '../host-shim.js';
import { benchHost, hostAddCommand, hostBench, hostLoginTarget, probeHost, readHosts, refreshHostHelper, type HostReading as HostProbe } from '../hosts.js';
import { HostBusyError, HostDroppedError, HostGoneError, readyHost, realFreeCores, underHeatLimit, underLoadLimit, type HostReading, type PlacedHost } from '../shard-placement.js';
export * from '../shard-placement.js';
import { generateTrialVerdictNonce, parseTrialVerdict, trialImage, trialVerdictMissingNonce } from './trial-container.js';
import { missingImageFault, trialContainerFault, trialHotCelsius } from './trial-load.js';
import { stateDirectory } from '../install/layout.js';
import { declaredServe, declaredServeFromText, type TrialE2eCase } from './e2e-trial.js';
import { loadCase, parseCase } from '../e2e/case.js';
import { localEnvironment } from '../app-environments.js';
import { featureMapCaseId } from '../app-feature-check.js';
import { machineName, mergeFactories, stripHostAdd } from '../model/machine-load.js';
import { isMissingSignersUpdateError } from '../model/loop-presence.js';
import { sendImagePipe, sendInTurn } from './image-send.js';
import { shardSshSession, type ShardSshSession } from './shard-ssh.js';
import { catalogImage, errorTail, imageId, localRunner, remainingMs, sendWarmCommitToHosts, shardHosts, sshPipe, warmBase, warmDirectory, warmInUseDirectory, type LocalRun, type ReadHosts } from './remote-shard-images.js';
export * from './remote-shard-images.js';

export interface RemoteCheckEnd { out: string; status: number; steps: { step: string; ms: number }[] }
export interface RemoteShardEnd { ok: boolean; out: string; status: number | null; records: string; verdictError?: string }
export interface RemoteStepEnd { ok: boolean; out: string; status: number | null; verdictError?: string }
export interface RemoteShardRun { label?: string; at: string; wallMs: number; shards: number; remote: number; /** GY-4964: shards the Lead machine ran because no build machine was ready. */ lead?: number; e2e?: { cases: number; remote: number }; queuedWhileIdle: number; host: string; celsius: number | null; hosts: { name: string; away: boolean; reason?: string; celsius: number | null; limit?: number; freeCores: number }[] }
export interface HeatFallbackRecord { kind: 'check' | 'shard'; count: number; at: string; hosts: string[] }

export const isOverloadedHost = (reading: HostReading) => !reading.away && reading.cores > 0 && reading.busy > reading.cores;
export const overloadedHostReason = (reading: HostReading) => `overloaded (load ${reading.busy} on ${reading.cores} cores)`;
export const hostNotReadyReason = (reading: HostReading) => reading.away ? reading.reason ?? 'away'
  : !underHeatLimit(reading) ? `too hot (${reading.sensor ? `${reading.sensor} ` : ''}${reading.celsius}°C, limit ${reading.limit}°C)` : overloadedHostReason(reading);
const isHotHost = (reading: HostReading) => !reading.away && !underHeatLimit(reading);
// GY-4835: remoteCleanMs bounds a host's clean, so a host that never answers it cannot hold the verdict to the deadline.
// GY-5062: a catalog shard's `{budget}` ends this long before the coordinator's kill of its run, so its records come back.
export const shardReportMs = 60_000;
export const remoteCleanMs = 30_000, heatRereadDelayMs = 10_000, remoteShardSilenceMs = 3 * 60_000, remoteSelectionTimeoutMs = 5 * 60_000, remoteHostBusyThreshold = 0.25, staleHostReadingMs = 10 * 60_000;
const formatSilenceDuration = (ms: number) => ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1_000).toFixed(1)}s`;
/** GY-5049: a timed-out remote shard's filed detail names the bound (and a stderr tail), not the printf request.
 *  GY-5132: it still says `timedOut` and carries the run's output, as the runner's error it replaces did: a trial reads both to
 *  fall back from a step that hit its own bound and to file a run killed at the deadline as its timeout, not a host failure. */
export const remoteRunTimeoutError = (kind: 'shard' | 'step', stepTimeoutMs: number, failed: { stdout?: unknown; stderr?: unknown }) => {
  const stderr = String(failed.stderr ?? '').trim().replace(/\s+/g, ' ').slice(-500);
  return Object.assign(new Error(`remote ${kind} timed out after ${Math.max(1, Math.round(stepTimeoutMs))} ms${stderr ? `: ${stderr}` : ''}`), {
    timedOut: true, stdout: String(failed.stdout ?? ''), stderr: String(failed.stderr ?? ''),
  });
};
const sleepMs = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** GY-3948: re-read hot hosts with free cores once after `delayMs` before falling back elsewhere. */
export async function rereadHotHosts(readings: readonly HostReading[], read: (targets: readonly string[]) => Promise<HostReading[]>, options: { delayMs?: number; eligible?: (reading: HostReading) => boolean; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal } = {}): Promise<HostReading[]> {
  const hot = readings.filter(reading => isHotHost(reading) && realFreeCores(reading) > 0 && (options.eligible?.(reading) ?? true));
  if (!hot.length || options.signal?.aborted) return [...readings];
  await (options.sleep ?? (ms => sleepMs(ms, options.signal)))(options.delayMs ?? heatRereadDelayMs);
  if (options.signal?.aborted) return [...readings];
  const second = new Map((await read(hot.map(entry => entry.name))).map(entry => [entry.name, entry]));
  return readings.map(first => {
    const reread = second.get(first.name);
    return !reread ? first : isHotHost(reread) ? { ...reread, reason: `too hot (${first.celsius}°C, then ${reread.celsius}°C; limit ${reread.limit}°C)${reread.sensor ? ` (${reread.sensor})` : ''}` } : reread;
  });
}

/** GY-3419/3522/3612/4036: words naming capabilities a remote shard lacks. */
export const localOnlyTestPattern = /docker|bwrap|unshare|landlock|hard-math|delivery-pipeline|npm exec|\/var\/tmp|npm_config_cache|worktreeRoot|setupMaster/i;
export const hostSafeMarker = '// mainworks: runs on a test machine; its local-only words are text, not use.';
export const remoteableTestFile = (text: string) => text.includes(hostSafeMarker) || !localOnlyTestPattern.test(text);

export async function testFileRemoteable(file: string, read: (file: string) => Promise<string>): Promise<boolean> {
  const text = await read(file).catch(() => null);
  if (text === null) return false;
  const helpers = [...text.matchAll(/from '\.\/(helpers\/[\w.-]+)\.js'/g)].map(match => `tests/${match[1]}.ts`);
  return [text, ...await Promise.all(helpers.map(helper => read(helper).catch(() => '')))].every(remoteableTestFile);
}

export async function caseTestsRemoteable(files: readonly string[], read: (file: string) => Promise<string>): Promise<boolean> {
  for (const file of files) if (!await testFileRemoteable(file, path => read(path).catch(() => ''))) return false;
  return true;
}

export const trialImageHasBrowser = (image: string, run: ChildRun): Promise<boolean> => Promise.resolve().then(() => run('docker', ['image', 'inspect', '--format', '{{range .Config.Env}}{{println .}}{{end}}', image], { timeoutMs: 10_000 }))
  .then(out => /^PLAYWRIGHT_BROWSERS_PATH=\S+/m.test(String(out)) || /^sha256:[0-9a-f]{64}$/.test(String(out).trim()), () => false);

/** GY-5798: the test shards a trial may place on a build machine: one per `breadth` of its free cores (at least one while a core is free), or its own
 *  heavy-job share when that is more, within `room` (the heavy-jobs directory's count). A machine over its cores takes none, so a shard stays on the Lead
 *  only when no ready build machine has a core free. `whole`: the trial runs whole there and always places a shard. */
export const buildMachineShardRoom = (reading: HostReading, breadth: number, room = Infinity, whole = false) => {
  if (!underLoadLimit(reading)) return 0;
  const free = realFreeCores(reading), byCores = free >= 1 ? Math.max(1, Math.floor(free / breadth)) : whole ? 1 : 0;
  return Math.min(Math.max(reading.share?.shards ?? 0, byCores), room);
};

/** The hosts a trial's test shards are placed on: this machine with `lanes`, then each named build machine (`readings[index + 1]`) with buildMachineShardRoom. */
export const trialShardHosts = (local: HostReading, hosts: readonly string[], readings: readonly HostReading[], lanes: number, breadth: number, room: (host: string) => number, whole = false): PlacedHost<string>[] =>
  [{ name: local.name, room: lanes, reading: local }, ...hosts.map((host, index) => ({ name: host, remote: host, reading: readings[index + 1]!, room: buildMachineShardRoom(readings[index + 1]!, breadth, room(host), whole) }))];

export async function splitLocalOnlyTests(files: readonly string[], read: (file: string) => Promise<string>, options: { remoteBrowser?: boolean | (() => Promise<boolean>) } = {}): Promise<{ remoteable: string[]; localOnly: string[]; browserLocalOnly?: boolean }> {
  const remoteable: string[] = [], localOnly: string[] = [];
  let browserChecked: boolean | undefined = typeof options.remoteBrowser === 'boolean' ? options.remoteBrowser : undefined, browserLocalOnly = false;
  for (const file of files) {
    if (!await testFileRemoteable(file, read)) { localOnly.push(file); continue; }
    if (options.remoteBrowser !== undefined && (/^browser-tests\/.*\.spec\.[cm]?[jt]sx?$/i.test(file) || /playwright|chromium|projectCaseSuite/i.test(await read(file).catch(() => '')))) {
      browserChecked ??= await (options.remoteBrowser as () => Promise<boolean>)();
      if (!browserChecked) { localOnly.push(file); browserLocalOnly = true; continue; }
    }
    remoteable.push(file);
  }
  return browserLocalOnly ? { remoteable, localOnly, browserLocalOnly: true } : { remoteable, localOnly };
}

/** Read this machine and every remote host once through the shim's probe; benched or unreachable hosts are away. */
export async function readShardHosts(targets: readonly string[], run: ChildRun, cores: number, transport?: ShardSshSession, hostsFile?: string): Promise<HostReading[]> {
  const ssh = transport ?? shardSshSession(run);
  const overrides = new Map((await readHosts(hostsFile).catch(() => [])).flatMap(host => typeof host.hotCelsius === 'number' && Number.isFinite(host.hotCelsius) ? [[host.target, host.hotCelsius] as const] : []));
  const awayReading = (name: string, hostCores: number, limit: number, away: boolean, reason?: string): HostReading => ({ name, cores: hostCores, busy: 0, steal: 0, celsius: null, limit, away, ...(reason ? { reason } : {}) });
  try {
    return await Promise.all([null, ...targets].map(async target => {
      const name = target ?? hostname(), override = target ? overrides.get(target) : undefined;
      const bench = target ? await hostBench(target, hostsFile) : null;
      if (bench) return awayReading(name, 0, override ?? trialHotCelsius, true, bench.reason);
      const probe = await probeHost(target, async (program, args, options) => target && program === 'ssh' ? ssh.session(target, words => run(program, [...words, args.at(-1)!], options)) : run(program, args, options));
      if (!probe.ok) return awayReading(name, target ? 0 : cores, override ?? trialHotCelsius, target !== null, target ? probe.reason : undefined);
      const verbs = target ? probeShimVerbs(probe) : undefined;
      const oldVerbs = verbs && [supportsWarmImageV2, supportsCheckImages, supportsRunShardNonce, supportsNetworkedE2e, supportsHeatLimit].some(supports => !supports(verbs));
      return { name, cores: probe.cores ?? cores, busy: probe.load ?? 0, steal: probe.stat?.total ? probe.stat.steal / probe.stat.total : 0, celsius: probe.celsius, limit: override ?? probe.limit, away: false,
        ...(probe.sensor ? { sensor: probe.sensor } : {}), ...(override !== undefined ? { hotCelsiusOverride: override } : {}), ...(target && probe.compose ? { compose: true } : {}),
        ...(target && probe.sandbox ? { sandbox: true } : {}), ...(oldVerbs ? { verbs } : {}), ...(target && probe.shim ? { shim: probe.shim } : {}), ...(target && probe.share ? { share: probe.share } : {}) };
    }));
  } finally { if (!transport) await ssh.close(); }
}

export { shardSshSession, type ShardSshSession } from './shard-ssh.js';

/** Build the commit's warm image here and send it to every ready host (remote-shard-images.ts), reading hosts as a trial does. */
export const warmCommitOnHosts = (input: Omit<Parameters<typeof sendWarmCommitToHosts>[0], 'read'> & { read?: ReadHosts }) =>
  sendWarmCommitToHosts({ ...input, read: input.read ?? ((targets, transport) => readShardHosts(targets, input.run, availableParallelism(), transport)) });

const readRemoteHosts = async (targets: readonly string[], run: ChildRun, transport: ShardSshSession, read?: ReadHosts, hostsFile?: string) =>
  (await (read ? read(targets, transport) : readShardHosts(targets, run, availableParallelism(), transport, hostsFile))).slice(1);
const lastLine = (out: string) => out.trim().split('\n').at(-1) ?? '';


export const mirrorName = (root: string) => `${createHash('sha1').update(root).digest('hex').slice(0, 8)}-${basename(root).replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 100);

/** GY-4198: abort a remote shard that goes silent with no CPU activity for `silenceMs`, so it reruns elsewhere; GY-5238: bench its host only if its probe fails. */
function watchShardSilence(target: string, id: number, silenceMs: number, pollMs: number, readHost: (target: string) => Promise<HostReading | null>, signal?: AbortSignal, hostsFile?: string, onLog?: (line: string) => void) {
  const abort = new AbortController(), onAbort = () => abort.abort(signal?.reason);
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
  let lastOutputAt = Date.now(), lastActiveAt = lastOutputAt, finished = false, silentReason: string | null = null, timer: NodeJS.Timeout | undefined;
  const active = () => !finished && !signal?.aborted && !abort.signal.aborted;
  if (silenceMs > 0 && Number.isFinite(silenceMs)) void (async () => {
    while (active()) {
      await new Promise<void>(resolve => { timer = setTimeout(resolve, Math.min(pollMs, Math.max(10, lastActiveAt + silenceMs - Date.now()))); timer.unref?.(); });
      if (!active()) break;
      if (Date.now() - lastOutputAt < pollMs) { lastActiveAt = Math.max(lastActiveAt, lastOutputAt); continue; }
      const reading = await readHost(target).catch(() => null);
      if (!active()) break;
      if (reading && !reading.away && reading.busy >= remoteHostBusyThreshold) { lastActiveAt = Date.now(); continue; }
      if (Date.now() - lastActiveAt >= silenceMs) {
        const duration = formatSilenceDuration(Date.now() - lastActiveAt);
        // GY-5238: the silence is the shard's failure; its host is benched only when its own probe fails too.
        const probeFailed = !reading || reading.away;
        silentReason = `shard ${id} silent for ${duration} with no CPU use or output`;
        onLog?.(`[remote] dropped shard ${id} on ${target} after ${duration} with no CPU use or output; re-running elsewhere${probeFailed ? ` and benching ${target}` : ''}`);
        if (probeFailed) await benchHost(target, silentReason, { file: hostsFile }).catch(() => {});
        abort.abort(); break;
      }
    }
  })();
  const noteOutput = (chunk: string) => { if (chunk.length) lastOutputAt = lastActiveAt = Date.now(); };
  return { opts: { signal: abort.signal, group: true, onStdout: noteOutput, onStderr: noteOutput }, reason: () => silentReason, stop: () => { finished = true; if (timer) clearTimeout(timer); signal?.removeEventListener('abort', onAbort); } };
}

/** One trial's remote hosts: prepares each host once via `prepare-run`, runs shards/steps/checks, and cleans up on `close`. */
type HostStep = <T>(host: string, body: () => Promise<T>) => Promise<T>;
export function remoteShardSession(input: { withHostStep?: HostStep; root: string; sha: string; baseTip?: string; image: string; run: ChildRun; deadline: number; signal?: AbortSignal; transport?: ShardSshSession; hosts?: readonly Pick<HostReading, 'name' | 'verbs' | 'hotCelsiusOverride' | 'shim'>[]; warm?: (version: 'v1' | 'v2') => Promise<string>; onWait?: (reason: string | null) => unknown; hostsFile?: string; silenceMs?: number; silencePollMs?: number; readHost?: (target: string) => Promise<HostReading | null>; onLog?: (line: string) => void; /** GY-5833: a Builder session's preparation: a bench a trial shard earned says nothing about whether a session can run there, so it holds the session out of nothing. */ ignoreBench?: boolean }) {
  const withHostStep: HostStep = (host, body) => input.withHostStep ? input.withHostStep(host, body) : body();
  const repo = mirrorName(input.root), local = localRunner(input.run, input.deadline), transport = input.transport ?? shardSshSession(input.run);
  // GY-4839: `end` fires when this run closes, so every remote step still open ends with it and none starts after it.
  const end = new AbortController(), sendSignal = input.signal ? AbortSignal.any([input.signal, end.signal]) : end.signal;
  const hostsByName = new Map((input.hosts ?? []).map(host => [host.name, host])), verbsOf = (target: string) => hostsByName.get(target)?.verbs;
  const hotOverride = (target: string) => { const override = hostsByName.get(target)?.hotCelsiusOverride; return override !== undefined && supportsHeatLimit(verbsOf(target)) ? { hotCelsius: override } : {}; };
  const noteMissingImage = async (target: string, output: string, missing = missingImageFault(output)) => {
    if (missing) await benchHost(target, `${target}: ${missing.reason}`, { ...(missing.image ? { image: missing.image } : {}), file: input.hostsFile }).catch(() => {});
    return missing;
  };
  const shim = async (target: string, verb: string, source?: string, timeoutMs?: number) => {
    const cleaning = verb.startsWith('clean '), stepSignal = cleaning ? end.signal : sendSignal;
    try {
      return await transport.session(target, async words => {
        const piped = () => input.run('sh', ['-c', sshPipe(source!, words, verb)], { timeoutMs: remainingMs(input.deadline), signal: stepSignal, ...(cleaning ? {} : { group: true }) });
        return String(!source ? await input.run('ssh', [...words, verb], { timeoutMs: Math.min(timeoutMs ?? Infinity, remainingMs(input.deadline)), signal: stepSignal, ...(cleaning ? {} : { group: true }) })
          : source.startsWith('docker save ') ? await sendInTurn(target, () => sendImagePipe(input.run, s => sshPipe(s, words, verb), source, remainingMs(input.deadline), sendSignal), input.onWait, input.hostsFile) : await piped());
      });
    } catch (error) {
      if (!cleaning && input.signal?.aborted) throw input.signal.reason;
      if ((error as { timedOut?: boolean }).timedOut && verb.startsWith('run-check ')) throw error;
      const detail = errorTail(error, 500), missing = await noteMissingImage(target, detail);
      // A failed image transfer is a failure of the image this launch needs, even when SSH closed.
      const transportOnly = !verb.startsWith('receive-image ') && (error as { status?: unknown } | null)?.status === 255;
      throw new HostDroppedError(target, missing ? missing.reason : detail, transportOnly ? 'transport' : null);
    }
  };
  const sendImage = (target: string, args: string, image: string) => withHostStep(target, () => shim(target, `receive-image ${args}`, `docker save ${image}`));
  const warmByVersion = new Map<'v1' | 'v2', Promise<string>>(), markers: string[] = [];
  const warmImage = (version: 'v1' | 'v2') => warmByVersion.get(version) ?? warmByVersion.set(version, (input.warm ? input.warm(version) : warmBase(input, version)).then(async tag => {
    await mkdir(warmInUseDirectory(), { recursive: true });
    const path = join(warmInUseDirectory(), `${tag.slice('mainworks-warm:'.length)}.${process.pid}.${randomUUID().slice(0, 8)}`);
    markers.push(path); await writeFile(path, ''); return tag;
  })).get(version)!;
  const prepare = async (target: string) => {
    if (end.signal.aborted) throw new HostDroppedError(target, 'this shard run has ended');
    const bench = input.ignoreBench ? null : await hostBench(target, input.hostsFile);
    if (bench) throw new HostDroppedError(target, bench.reason);
    // GY-4812: a host on another release's helper takes this release's before its first shard, as it takes the image it lacks; one that cannot keeps its shard.
    const installed = hostsByName.get(target)?.shim;
    if (installed && installed !== hostShimDigest) { const problem = await refreshHostHelper(target, { run: input.run }).catch((error: Error) => error.message); input.onLog?.(`[remote] ${target} ${problem ? `keeps an older helper: ${problem}` : "runs this release's helper before its first shard"}`); }
    const image = await warmImage(supportsWarmImageV2(verbsOf(target)) ? 'v2' : 'v1').catch(error => { throw new HostDroppedError(target, error instanceof Error ? error.message : String(error)); });
    return withHostStep(target, async () => {
      for (let step = 0; step < 3; step++) {
        const answer = lastLine(await shim(target, `prepare-run ${repo} ${input.sha} ${image}`));
        if (answer.startsWith('run ')) return answer.slice(4);
        if (answer.startsWith('need-pack ')) {
          const last = answer.slice('need-pack '.length), known = /^[0-9a-f]+$/.test(last) && await local('git', ['-C', input.root, 'cat-file', '-e', `${last}^{commit}`]).then(() => true, () => false);
          await shim(target, `receive-pack ${repo} ${input.sha}`, `printf '%s\\n' ${[input.sha, ...(known ? [`^${last}`] : [])].join(' ')} | git -C ${shellQuote(input.root)} pack-objects --revs --stdout -q`);
        } else if (answer === 'need-image') await sendImage(target, image, image);
        else throw new HostDroppedError(target, `prepare-run answered ${answer.slice(0, 200)}`);
      }
      throw new HostDroppedError(target, 'not ready after the commit and image were sent');
    });
  };
  const ready = new Map<string, Promise<string>>(), runs = new Map<string, string>(), ensureReady = (target: string) => ready.get(target) ?? ready.set(target, prepare(target).then(run => { runs.set(target, run); return run; })).get(target)!;
  const readHost = input.readHost ?? (async (name: string) => (await readRemoteHosts([name], input.run, transport, undefined, input.hostsFile))[0] ?? null);
  const executeRemote = async (target: string, verb: 'run-shard' | 'run-e2e', id: number, files: readonly string[], argv: string[], cpus: number, kind: 'shard' | 'step', withRecords: boolean, timeoutMs?: number, signal?: AbortSignal): Promise<RemoteShardEnd> => {
    const runSignal = signal && input.signal ? AbortSignal.any([input.signal, signal]) : (signal ?? input.signal);
    runSignal?.throwIfAborted();
    const run = await ensureReady(target);
    const execute = async () => {
    runSignal?.throwIfAborted();
    const nonce = supportsRunShardNonce(verbsOf(target)) ? generateTrialVerdictNonce() : null, stepTimeoutMs = timeoutMs === undefined ? remainingMs(input.deadline) : Math.min(remainingMs(input.deadline), Math.max(1, timeoutMs));
    // `{budget}` is read here, after the host is prepared, from the same bound the run is killed at.
    const request = JSON.stringify({ files, argv: argv.map(word => word === '{budget}' ? String(Math.max(1_000, stepTimeoutMs - shardReportMs)) : word), cpus, deadline: timeoutMs === undefined ? input.deadline : Math.min(input.deadline, Date.now() + stepTimeoutMs + 15_000), ...(nonce ? { nonce } : {}), ...hotOverride(target) });
    const silenceMs = input.silenceMs ?? remoteShardSilenceMs, pollMs = input.silencePollMs ?? Math.min(30_000, Math.max(50, Math.floor(silenceMs / 3)));
    const watcher = kind === 'shard' ? watchShardSilence(target, id, silenceMs, pollMs, readHost, runSignal, input.hostsFile, input.onLog) : null;
    let end: Omit<RemoteShardEnd, 'records'>;
    try {
      const opts = watcher ? { timeoutMs: stepTimeoutMs, ...watcher.opts } : { timeoutMs: stepTimeoutMs, ...(timeoutMs !== undefined || runSignal ? { group: true } : {}), ...(runSignal ? { signal: runSignal } : {}) };
      end = { ok: true, out: String(await transport.session(target, words => input.run('sh', ['-c', sshPipe(`printf '%s' ${shellQuote(request)}`, words, `${verb} ${run} ${id}`, false)], opts))), status: 0 };
    } catch (error) {
      if (input.signal?.aborted) throw input.signal.reason;
      if (watcher?.reason() != null) throw new HostDroppedError(target, watcher.reason()!);
      if (runSignal?.aborted) throw error;
      const failed = error as { status?: number | null; stdout?: unknown; stderr?: unknown; timedOut?: boolean };
      if (failed.timedOut) throw remoteRunTimeoutError(kind, stepTimeoutMs, failed);
      end = { ok: false, out: `${String(failed.stdout ?? '')}${String(failed.stderr ?? '')}`, status: failed.status ?? null };
    } finally { watcher?.stop(); }
    if (!end.ok && end.out.includes(yieldedShareLine)) throw new HostBusyError(target);
    const fault = trialContainerFault(end.out);
    const said = /Cannot find (?:package|module) '[^'\n]+'[^\n]*/.exec(end.out)?.[0] ?? end.out.replace(new RegExp("^(?:" + legacyName + "|mainworks) trial container: (waiting|starting).*\\n", "gm"), '').slice(-500).trim();
    const drop = async (reason: string): Promise<never> => { if (withRecords) await noteMissingImage(target, end.out); throw new HostDroppedError(target, reason); };
    const closed = (code: number | null) => `the SSH connection to ${target} closed mid-${kind} (exit ${code ?? 'signal'})`;
    // Older helpers (no verdict nonce) leave records behind for `fetch-records`; newer ones return them in the verdict.
    const fetched = nonce === null && withRecords && (end.ok || end.status !== 255) ? await shim(target, `fetch-records ${run} ${id}`) : '';
    if (!end.ok && (end.status === 255 || end.status === null || fault || (nonce === null && withRecords && !fetched.trim()))) await drop(fault ?? (said || closed(end.status)));
    if (nonce === null) return { ...end, records: fetched };
    const parsed = parseTrialVerdict<{ status?: unknown; records?: unknown }>(end.out, nonce);
    if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) {
      if (!end.ok && /mainworks-host-shim refuses:/i.test(end.out)) throw new HostDroppedError(target, said);
      return { ok: false, out: `${parsed.stripped ? `${parsed.stripped}\n` : ''}${trialVerdictMissingNonce}`, status: end.status || 1, records: '', verdictError: trialVerdictMissingNonce };
    }
    const records = typeof parsed.value.records === 'string' ? parsed.value.records : '', status = typeof parsed.value.status === 'number' ? parsed.value.status : end.status, ok = end.ok && status === 0;
    if (withRecords && !ok && !records.trim()) await drop(said || closed(status));
    return { ok, out: parsed.stripped, status, records };
    };
    return withHostStep(target, execute);
  };
  return {
    ready: ensureReady,
    run: (target: string, index: number, files: readonly string[], argv: (list: string, records: string) => string[], cpus: number, verb: 'run-shard' | 'run-e2e' = 'run-shard', signal?: AbortSignal): Promise<RemoteShardEnd> =>
      executeRemote(target, verb, index + 1, files, argv('{list}', '{records}'), cpus, 'shard', true, undefined, signal),
    async step(target: string, index: number, argv: readonly string[], cpus: number, options?: { network?: boolean; timeoutMs?: number }): Promise<RemoteStepEnd> {
      const network = options?.network === true;
      if (network && !supportsNetworkedE2e(verbsOf(target))) throw new HostDroppedError(target, 'host helper lacks run-e2e:1 for networked trial steps');
      const { ok, out, status, verdictError } = await executeRemote(target, network ? 'run-e2e' : 'run-shard', index, ['-'], [...argv], cpus, 'step', false, options?.timeoutMs);
      return verdictError ? { ok, out, status, verdictError } : { ok, out, status };
    },
    async check(target: string, check: { file: string; services: { service: string; port: number }[]; argv: string[]; cpus: number }): Promise<RemoteCheckEnd> {
      const run = await ensureReady(target);
      if (supportsCheckImages(verbsOf(target))) {
        for (const image of await checkServiceImages(input.root, input.sha, check.file, check.services.map(entry => entry.service), local)) {
          const id = await imageId(local, image).catch(() => ''), answer = /^sha256:[0-9a-f]{64}$/.test(id) ? lastLine(await shim(target, `receive-image ${run} ${check.file} ${image} ${id} check`)) : 'have';
          if (answer === 'need-image') await sendImage(target, `${run} ${check.file} ${image} ${id}`, shellQuote(image));
          else if (answer !== 'have') throw new HostDroppedError(target, `receive-image check answered ${answer.slice(0, 200)}`);
        }
      }
      const execute = () => shim(target, `run-check ${run}`, `printf '%s' ${shellQuote(JSON.stringify({ ...check, argv: check.argv, deadline: input.deadline, ...hotOverride(target) }))}`);
      const out = await withHostStep(target, execute);
      try { return remoteCheckEnd(target, out); }
      catch (error) { if (error instanceof HostDroppedError) await noteMissingImage(target, out); throw error; }
    },
    async close() {
      // GY-4839: the run ends here: a host already prepared is cleaned, one whose prepare is still open has no run to clean, and the masters close whatever is still in flight.
      await Promise.all([...runs.entries()].map(([target, run]) => shim(target, `clean ${run}`, undefined, remoteCleanMs).catch(() => {})));
      end.abort(); await transport.close();
      await Promise.all(markers.map(marker => rm(marker, { force: true })));
    },
  };
}

async function checkServiceImages(root: string, sha: string, file: string, services: readonly string[], local: LocalRun): Promise<string[]> {
  const blob = await local('git', ['-C', root, 'cat-file', 'blob', `${sha}:${file}`]).catch(() => '');
  if (!blob || /\b(?:include|extends|label_file)\b|\\[xuU]/.test(blob)) return [];
  let config: { services?: Record<string, { image?: unknown; depends_on?: string[] | Record<string, unknown> }> } | null = null;
  const dir = await mkdtemp(join(tmpdir(), 'check-compose-'));
  try {
    const tempFile = join(dir, basename(file) || 'compose.yml'), projectDir = dirname(join(root, file));
    await writeFile(tempFile, blob);
    const resolved = await local('docker', ['compose', '--project-directory', existsSync(projectDir) ? projectDir : dir, '--env-file', '/dev/null', '-f', tempFile, 'config', '--format', 'json']).catch(() => '');
    for (const text of [resolved, blob]) if (text && !config) { try { config = JSON.parse(text); } catch {} }
  } finally { await rm(dir, { recursive: true, force: true }); }
  const map = config?.services ?? {}, queue = new Set(services), images = new Set<string>();
  for (const name of queue) {
    const entry = map[name], needs = entry?.depends_on;
    if (typeof entry?.image === 'string' && entry.image) images.add(entry.image);
    for (const next of Array.isArray(needs) ? needs : needs && typeof needs === 'object' ? Object.keys(needs) : []) queue.add(next);
  }
  return [...images];
}

export function remoteCheckEnd(target: string, out: string): RemoteCheckEnd {
  const exit = new RegExp("\\n(?:" + legacyName + "|mainworks)-check exit (\\d+)\\n?$").exec(out), fault = trialContainerFault(out);
  if (!exit || fault) throw new HostDroppedError(target, fault ?? (out.slice(-300).trim() || 'the check ended without an exit code'));
  return { out: out.replace(new RegExp("\\n(?:(?:" + legacyName + "|mainworks)-check .*\\n?)+$"), '\n'), status: Number(exit[1]), steps: [...out.matchAll(new RegExp("^(?:" + legacyName + "|mainworks)-check (services|command|teardown) (\\d+)$", "gm"))].map(match => ({ step: match[1]!, ms: Number(match[2]) })) };
}

const readStateArray = <T>(root: string, file: string): T[] => { try { const items = JSON.parse(readFileSync(join(stateDirectory(root), file), 'utf8')); return Array.isArray(items) ? items : []; } catch { return []; } };
const writeStateArray = async (root: string, file: string, items: readonly unknown[]) => {
  const path = join(stateDirectory(root), file), temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}`;
  await mkdir(dirname(path), { recursive: true }); await writeFile(temporary, `${JSON.stringify(items)}\n`); await rename(temporary, path);
};

export const readRemoteShardRuns = (root: string) => readStateArray<RemoteShardRun>(root, 'remote-shards.json');
export const recordRemoteShardRun = (root: string, run: RemoteShardRun) => writeStateArray(root, 'remote-shards.json', [...readRemoteShardRuns(root), run].slice(-20));
export const readHeatFallbacks = (root: string) => readStateArray<HeatFallbackRecord>(root, 'heat-fallbacks.json');
export const recordHeatFallback = async (root: string, entry: HeatFallbackRecord): Promise<void> => {
  if (entry.count > 0) await writeStateArray(root, 'heat-fallbacks.json', [...readHeatFallbacks(root).filter(item => Date.parse(item.at) >= Date.now() - 24 * 60 * 60_000), entry]);
};
export const heatFallbacksInLastHour = (entries: readonly HeatFallbackRecord[], now = Date.now()) =>
  entries.reduce((sum, entry) => Date.parse(entry.at) >= now - 60 * 60_000 && Date.parse(entry.at) <= now ? sum + entry.count : sum, 0);

/** Master status's remote shard summary over the last 20 trials, or the loop's latest recorded host probes. */
export function remoteShardSummary(runs: readonly RemoteShardRun[], probes?: readonly HostProbe[], listed?: ReadonlySet<string>, factoriesByMachine?: ReadonlyMap<string, readonly string[]>, now = Date.now()) {
  const nonLocalProbes = probes?.filter(probe => !probe.local) ?? [];
  if (!runs.length && !nonLocalProbes.length) return null;
  const shards = runs.reduce((sum, run) => sum + run.shards + (run.e2e?.cases ?? 0), 0), remote = runs.reduce((sum, run) => sum + run.remote + (run.e2e?.remote ?? 0), 0);
  const walls = runs.map(run => run.wallMs).sort((a, b) => a - b), latest = runs.at(-1) ?? null;
  const peaks = runs.map(run => run.celsius).filter((value): value is number => value !== null);
  const cleanReason = (name: string, reason?: string) => reason && listed?.has(machineName(name)) ? stripHostAdd(reason) : reason;
  const rawHosts = (probes ? nonLocalProbes.map(probe => {
    const parsedAt = probe.at ? Date.parse(probe.at) : NaN, stale = Number.isFinite(parsedAt) && now - parsedAt > staleHostReadingMs;
    return { name: probe.host, away: probe.away, reason: probe.reason, celsius: probe.celsius, ...(probe.limit === undefined ? {} : { limit: probe.limit }), ...(probe.sensor ? { sensor: probe.sensor } : {}), readAt: probe.at ?? null, ...(stale ? { stale: true } : {}), state: stale ? 'stale' : probe.away ? 'away' : 'ready', factories: probe.factories };
  }) : latest!.hosts.map(host => ({ ...host, state: host.away ? 'away' : 'ready', factories: undefined as readonly string[] | undefined }))).map(({ reason: rawReason, factories: rawFactories, ...rest }) => {
    const reason = cleanReason(rest.name, rawReason), factories = mergeFactories(rawFactories, factoriesByMachine?.get(machineName(rest.name)));
    return { ...rest, ...(reason ? { reason } : {}), ...(factories.length ? { factories } : {}) };
  });
  const byMachine = new Map<string, (typeof rawHosts)[number] & { factories?: string[] }>();
  for (const host of rawHosts) {
    const key = machineName(host.name), prev = byMachine.get(key), factories = mergeFactories(prev?.factories, 'factories' in host ? host.factories : undefined);
    byMachine.set(key, { ...(prev && (!prev.away || host.away) ? prev : host), ...(factories.length ? { factories } : {}) });
  }
  return { trials: runs.length, shardsRemote: `${shards ? Math.round(remote / shards * 100) : 0}%`,
    trialWallSeconds: latest ? { median: Math.round(walls[Math.floor((walls.length - 1) / 2)]! / 1000), latest: Math.round(latest.wallMs / 1000) } : { median: 0, latest: 0 }, queuedWhileHostIdle: runs.reduce((sum, run) => sum + run.queuedWhileIdle, 0),
    peakCelsius: latest ? { host: latest.host, celsius: peaks.length ? Math.max(...peaks) : null } : { host: '', celsius: null }, hosts: [...byMachine.values()],
    latest: latest ? { run: latest.label ?? 'merge trial', shards: latest.shards, remote: latest.remote, ...(latest.lead ? { lead: `The Lead machine ran ${latest.lead} shard${latest.lead === 1 ? '' : 's'}: no build machine was ready` } : {}) } : { run: 'none', shards: 0, remote: 0 } };
}

export const outdatedShimAttention = (probes: readonly Pick<HostProbe, 'host' | 'away' | 'update' | 'updateError' | 'older' | 'perInstallPool' | 'memoryCapped' | 'e2eLocal' | 'migrated' | 'login' | 'sliceCpuWeight' | 'sliceMemoryCapped' | 'local'>[], listed?: ReadonlySet<string>) => {
  const first = new Map<string, (typeof probes)[number]>();
  for (const probe of probes) if (!probe.local && !first.has(machineName(probe.host))) first.set(machineName(probe.host), probe);
  return [...first].flatMap(([key, probe]) => {
    const isListed = listed?.has(key) ?? false, subject = `host ${probe.host}`, add = hostAddCommand(probe.host, probe.login);
    const slice = probe.away ? '' : [typeof probe.sliceCpuWeight === 'number' && probe.sliceCpuWeight > 20 ? 'the low CPU slice weight' : '', probe.sliceMemoryCapped === false ? 'the slice memory cap' : ''].filter(Boolean).join(' and ');
    if (slice) return [{ subject, text: `${key}: build work lacks ${slice}; run ${add} --prepare`, next: `Run ${add} --prepare` }];
    const notes = (prefix = '') => [probe.perInstallPool ? `${prefix}per-install trial-slots pool` : '', probe.memoryCapped ? 'still memory-capped' : ''].filter(Boolean).join(', ');
    if (probe.away && probe.update) return [{ subject, text: `${probe.host} takes no trial shards: its mainworks-host-shim is older than this release`, next: isListed ? `Update the helper on ${key}` : `Run ${add}` }];
    if (!probe.away && probe.updateError) return [{ subject, text: `${probe.host} keeps taking shards${notes('with the old ') ? ` (${notes('with the old ')})` : ''} but did not take this release's helper: ${probe.updateError}`, next: isMissingSignersUpdateError(probe.updateError) ? `Run mainworks host add ${hostLoginTarget(probe.host, probe.login)} once (sudo asked once)` : isListed ? `Fix the helper update error on ${key}; the loop retries hourly` : `Run ${add}` }];
    const detail = `${probe.host} runs an older helper${notes() ? ` (${notes()})` : ''}${probe.e2eLocal ? ', so its e2e cases run on this machine' : ''}`;
    if (!probe.away && (probe.older || probe.perInstallPool || probe.memoryCapped)) return [{ subject, text: isListed ? detail : `${detail}: run ${add} to update it`, next: isListed ? `The loop updates the helper on ${key} automatically when supported` : `Run ${add}` }];
    return !probe.away && probe.migrated && !isListed ? [{ subject, text: `${probe.host}: updated without sudo (running current helper)`, next: 'No owner action needed; helper updates automatically without sudo' }] : [];
  });
};

export const benchedHostAttention = (probes: readonly Pick<HostProbe, 'host' | 'bench'>[]) => probes.flatMap(probe => probe.bench ? [{ subject: `host ${probe.host}`,
  text: `${probe.host} is benched: ${probe.bench.image ? `missing image ${probe.bench.image}` : probe.bench.reason}`, next: probe.bench.image ? `Send or rebuild ${probe.bench.image} on ${probe.host}; the bench clears after 30 minutes` : 'The bench clears after 30 minutes; trials then take the host again' }] : []);

export const connectionResetAttention = (runs: readonly RemoteShardRun[]) => (runs.at(-1)?.hosts ?? []).filter(host => host.away && /connection reset|kex_exchange_identification/i.test(host.reason ?? '')).map(host => ({ subject: `host ${host.name}`, text: `${host.name} takes no trial shards: it reset the SSH connection`, next: `Check that sshd is running on ${host.name}; the next trial tries it again` }));

export function zeroRemoteShareAttention(runs: readonly RemoteShardRun[], probes?: readonly Pick<HostProbe, 'host' | 'local' | 'away'>[]) {
  const [previous, latest] = runs.filter(run => !run.label && run.shards > 10).slice(-2);
  if (!previous || !latest || previous.remote > 0 || latest.remote > 0) return [];
  const readyNames = new Set(probes ? probes.filter(probe => !probe.local && !probe.away).map(probe => probe.host) : latest.hosts.filter(host => host.name !== latest.host && (!host.away || host.freeCores > 0)).map(host => host.name));
  if (!readyNames.size) return [];
  const reasons = [...new Set([...latest.hosts, ...previous.hosts].filter(host => readyNames.has(host.name) && host.reason).map(host => `${host.name}: ${host.reason}`))];
  const detail = reasons.length ? reasons.join('; ') : latest.hosts.some(host => readyNames.has(host.name) && host.celsius !== null && host.celsius >= (host.limit ?? trialHotCelsius)) ? 'every ready host was at or above its heat limit' : 'no shard was placed remotely';
  return [{ subject: 'remote shards', text: `The last two merge trials (${previous.shards} and ${latest.shards} shards) placed 0 shards on ready hosts: ${detail}`, next: 'Inspect the host helper and placement reason above; this clears on the next merge trial that runs a shard remotely' }];
}


const catalogHarness = `\${MAINWORKS_WARM_DIR:-${warmDirectory}}/harness`;
export async function catalogHosts(input: { withHostStep?: HostStep; root: string; commit: string; baseTip?: string; run: ChildRun; deadline: number; screenshots?: boolean; keepGoing?: boolean; /** GY-5786: a Builder's budgeted check: the epoch time after which its shard starts no case, each case left being deferred to the merge trial. */ caseDeadline?: number; image?: string; hosts?: readonly string[]; read?: ReadHosts; heatRereadMs?: number; heatSleep?: (ms: number) => Promise<void>; signal?: AbortSignal; onLog?: (line: string) => void }) {
  const targets = input.hosts ?? await shardHosts(), transport = shardSshSession(input.run), image = input.image ?? trialImage();
  const read = (named: readonly string[]) => readRemoteHosts(named, input.run, transport, input.read);
  // GY-4839: a probe that fails before any session owns the transport still closes the masters the earlier probes opened.
  const readings = await (async () => targets.length ? rereadHotHosts(await read(targets), read, { delayMs: input.heatRereadMs, sleep: input.heatSleep, signal: input.signal }) : [])().catch(async error => { await transport.close(); throw error; });
  const session = remoteShardSession({ withHostStep: input.withHostStep, root: input.root, sha: input.commit, image, run: input.run, deadline: input.deadline, signal: input.signal, transport, hosts: readings, onLog: input.onLog, warm: version => catalogImage({ root: input.root, commit: input.commit, baseTip: input.baseTip, image, run: input.run, deadline: input.deadline, version }) });
  return {
    hosts: readings.filter(reading => readyHost(reading) && supportsNetworkedE2e(reading.verbs)),
    run: async (host: string, index: number, cases: readonly string[], signal?: AbortSignal): Promise<TrialE2eCase[]> => {
      const files = cases.map(proof => `e2e/cases/${proof.slice(4)}.json`), reading = readings.find(entry => entry.name === host);
      const ended = await session.run(host, index, files, (list, records) => ['sh', '-c', `exec node --import "${catalogHarness}/node_modules/tsx/dist/loader.mjs" "${catalogHarness}/scripts/e2e-shard.mjs" "$@"`, 'sh', list, records, '{budget}', input.screenshots ? 'screenshots' : 'none', ...(input.keepGoing ? ['keep-going'] : []), ...(input.caseDeadline === undefined ? [] : [`case-deadline=${input.caseDeadline}`])], Math.max(4, Math.floor(reading?.cores ?? 4)), 'run-e2e', signal);
      // GY-4929: the e2e container's own reading of its load and cores reaches the trial log; the harness prints it last, so the last match is never a case's text.
      const lines = ended.out.split('\n').map(line => line.trim());
      const cpu = lines.filter(line => /^\[cpu\] e2e: load [\d.]+ \/ \d+ cores \(/.test(line)).at(-1);
      if (cpu) input.onLog?.(cpu.replace(/^\[cpu\] /, `[cpu] [${host}] `));
      // GY-5786: forward the Builder check's defined vs distinct step counts from the shard into the trial log.
      for (const stepLine of lines.filter(line => /^\[e2e\] steps: \d+ defined, \d+ distinct$/.test(line))) input.onLog?.(stepLine);
      return ended.verdictError ? cases.map(proof => ({ proof, case: proof.slice(4), executed: 0, failed: 1, failingStep: ended.verdictError! })) : ended.records.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as TrialE2eCase);
    },
    close: () => session.close(),
  };
}

const localOnlyTagReasons: Record<string, string> = { compose: 'needs the host Docker daemon to start a Compose stack', fixture: 'fixture-project preview case runs only against the local fixture', sandbox: 'tagged sandbox: needs host-verified nested bubblewrap confinement' };
export async function localOnlyTrialCaseReason(worktree: string, name: string, read?: (path: string) => Promise<string>): Promise<string | null> {
  if (name === featureMapCaseId) return 'synthesized app-feature-map case has no e2e/cases file';
  const readSource = read ?? (file => readFile(join(worktree, file), 'utf8'));
  let def: Awaited<ReturnType<typeof loadCase>>['definition'];
  try { def = read ? parseCase(`e2e/cases/${name}.json`, await readSource(`e2e/cases/${name}.json`)) : (await loadCase(worktree, `e2e/cases/${name}.json`)).definition; } catch { return 'case file could not be read or parsed'; }
  const reason = def.environment !== localEnvironment ? `targets host-provisioned environment "${def.environment}"` : def.tags.map(tag => localOnlyTagReasons[tag]).find(Boolean) ?? (def.secrets.length ? 'declares install secrets withheld from build machines' : null);
  if (reason) return reason;
  const declared = read ? declaredServeFromText(await readConfig(readSource).catch(() => null)) : declaredServe(worktree);
  return servedApplication(declared, name)?.kind === 'compose' ? localOnlyTagReasons.compose! : null;
}
/** The application a case is served as when it binds none: its binding, else the only declared application when no serve is declared — as e2e-trial.ts `runTrialE2eCases` serves it. The daily catalog places cases by it too (GY-5086). */
export const servedApplication = (declared: ReturnType<typeof declaredServeFromText>, name: string) =>
  declared.applications.find(entry => entry.id === declared.bindings[name]) ?? (declared.serve ? null : declared.applications.length === 1 ? declared.applications[0]! : null);
export const hostableTrialCase = async (worktree: string, name: string, read?: (path: string) => Promise<string>): Promise<boolean> => (await localOnlyTrialCaseReason(worktree, name, read)) === null;

/** GY-5449, GY-5749: the ready compute hosts among `hosts` (default: the recorded ones), whatever this machine's load; `[]` when none is ready, so the
 *  e2e cases stay here. `read` answers this machine's reading first. */
export async function computeLaneHosts(input: { run: ChildRun; cores: number; hosts?: readonly string[]; read?: ReadHosts; transport?: ShardSshSession; hostsFile?: string }): Promise<string[]> {
  const targets = input.hosts ?? await shardHosts();
  if (!targets.length) return [];
  const transport = input.transport ?? shardSshSession(input.run);
  try {
    const readings = await (input.read ?? ((named, shared) => readShardHosts(named, input.run, input.cores, shared, input.hostsFile)))(targets, transport);
    return readings.slice(1).filter(readyHost).map(reading => reading.name);
  } finally { if (!input.transport) await transport.close(); }
}

/** Run hostable e2e proofs spread round-robin over the ready catalog hosts (most free cores first); host faults come back in `here` to run on this machine. */
export async function trialE2eOnHosts(input: Parameters<typeof catalogHosts>[0] & { proofs: readonly string[]; hosts: readonly string[] }) {
  const here: string[] = [], faults: string[] = [], cases: TrialE2eCase[] = [], remote = await catalogHosts({ ...input, screenshots: true });
  try {
    const ready = [...remote.hosts].sort((a, b) => realFreeCores(b) - realFreeCores(a));
    if (!ready.length) return { cases, here: [...input.proofs], faults };
    await Promise.all(ready.map(async ({ name: host }, index) => {
      const group = input.proofs.filter((_, at) => at % ready.length === index), ran = !group.length ? null : await remote.run(host, index + 1, group).catch((error: unknown) => { if (error instanceof HostGoneError) throw error; here.push(...group); faults.push(`${group.join(', ')} on ${host}: ${error instanceof Error ? error.message : String(error)}`); return null; });
      for (const proof of ran ? group : []) {
        const entry = ran!.find(result => result.proof === proof);
        if (!entry || entry.hostFailure) { here.push(proof); faults.push(`${proof} on ${host}: ${entry?.failingStep ?? 'no result came back'}`); }
        else cases.push({ ...entry, host });
      }
    }));
    return { cases, here, faults };
  } finally { await remote.close().catch(() => {}); }
}

// GY-3405, GY-4004, GY-4343: agent sessions on added compute hosts. Runs the runtime in a container via
// mainworks-host-shim `run-session`, streaming login files in memory only, mirroring checkout state back to
// this worktree, handing over the commits of the refs the item names (GY-5185), relaying `mainworks` CLI calls
// here, and delegating SSH spawn/env/cleanup to src/hosts.ts.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { defaultChildRun, type ChildRun } from './child-runner.js';
import { legacyName } from '../bin/legacy-names.mjs';
import { cleanupSshSession, coolSessionHost, errorHeadAndTail, probeHost, readHosts, sessionCooldown, spawnSshSession, sshSessionEnv, type HostRecord, type SessionCooldown } from './hosts.js';
import { remoteShardSession, shardSshSession } from './merge-writer/remote-shards.js';
import { trialImage } from './merge-writer/trial-container.js';
import { defaultMaxWorkBundleBytes, lentIncomplete, sessionBoot, sessionRelay, syncSeconds } from './remote-session-scripts.js';
import { borrowedEnvironment, conversationPaths, conversationSkippedLine, injectMemoryHomeIntoBwrap, lendWhole, LoginUnavailableError, tokenFiles, withBorrowedLogin, type LoginHomeClient } from './login-home.js';
import { checkHostAccountReadiness, defaultRemoteStartupTimeoutMs, recordHostAccountReadiness, remoteStartupGuard, type RemoteSessionHostOptions } from './host-account-readiness.js';
import { setting } from './setting.js';
import { noSessionSlotExit, yieldedShareLine } from './host-shim.js';
import { expandLoginHome } from './model/login-homes.js';
import { remoteRuntimeKinds } from './model/registry.js';
import { accountHomeEnvironment } from './master/runtimes.js';
import { detectLoggedOut } from './master/runtime-prompt.js';
import { heavyJobsDirectory, heldSlots, hostTrialsText, machineSlots } from './master/verification-slots.js';
import { machineName, stripHostAdd } from './model/machine-load.js';
import { markRemoteTest } from './master/local-jobs.js';
import { noRoomEnding, noRoomExit } from './model/capacity.js';
import { HostDroppedError } from './shard-placement.js';

export const remoteRuntimes = remoteRuntimeKinds;
export const loginFiles = ['.credentials.json', '.claude.json', 'settings.json', 'auth.json', 'config.toml', 'opencode/auth.json', 'cursor/auth.json', 'cli-config.json', 'models.json'];
const marker = '\u001emainworks-';

export interface RemoteSession {
  target: string; worktree: string; hostsFile?: string; account?: string; startupTimeoutMs?: number;
  localArgv?: string[]; noLocal?: boolean; onLocal?: () => void;
  /** GY-5749, GY-5836: whether the lead host has room for this session under its cap; without room a failed preparation ends with remoteFallbackExit instead of running here. May return a release callback held until the local run ends. */
  leadRoom?: () => boolean | (() => void);
  homes?: string[];
  loginHome?: { client: LoginHomeClient; account: string; home: string; sessionId: string; holder: string; factory?: string; homeVariable?: string | null; kind?: string | null; conversation?: string };
  cli: string; argv: string[]; env: Record<string, string>; confine?: string[];
  /** GY-5185: branches or commits of the coordinator repository the session receives under refs/mainworks/source/*. */
  sources?: string[];
  run?: ChildRun; image?: string; syncSeconds?: number; output?: NodeJS.WritableStream; errors?: NodeJS.WritableStream;
}

const droppedExit = 255;

/** GY-5185: the ref a session holds a source an item names under: the source without its refs/heads/ or refs/remotes/ prefix. */
const sourceSessionRef = (source: string) => `refs/mainworks/source/${source.replace(/^refs\/(?:heads|remotes)\//, '')}`;
/** GY-5185: the commit a source an item names in the repository at `directory`; one the repository lacks refuses in one line. */
export async function sourceCommit(run: ChildRun, directory: string, source: string): Promise<string> {
  const oid = (await Promise.resolve().then(() => run('git', ['-C', directory, 'rev-parse', '--verify', '--end-of-options', `${source}^{commit}`])).catch(() => '')).trim();
  if (!oid) throw new Error(`source ref ${JSON.stringify(source)} is not a branch or commit in the coordinator repository; name one it holds`);
  return oid;
}

/** GY-5004: a borrowed login home as a build machine reads it: a `~/` home lent from the login-home host becomes this
 * user's absolute home path, its lent files and every variable naming it moved there, since the host only binds absolute homes.
 * GY-5496: the runtime's home variable, and cursor's XDG_CONFIG_HOME, name that home whatever path the launch gave them. */
export function borrowedSessionHome(lent: string, borrowed: { files: Record<string, string> }, env: Record<string, string>, runtime: { kind?: string | null; homeVariable?: string | null } = {}) {
  const home = expandLoginHome(lent, homedir());
  return {
    home,
    entries: Object.entries(borrowed.files).map(([path, data]): [string, string] => [path.startsWith(`${lent}/`) ? home + path.slice(lent.length) : path, data]),
    env: { ...borrowedEnvironment(env, lent, home), ...(runtime.homeVariable ? { [runtime.homeVariable]: home } : {}), ...accountHomeEnvironment(runtime.kind, home) },
  };
}
/** GY-4131: exit code when `noLocal` is set and host preparation failed (distinct from 75 release handover); GY-5833: also the exit of a session that found no machine with room. */
export const remoteFallbackExit = noRoomExit;
/** GY-5836: stderr line written when a failed remote preparation finds the lead host at its leadSessions cap and exits with remoteFallbackExit. */
export const leadHostFullLine = 'The lead host is full, so this attempt waits for room on a compute host.';

function remoteSettingsFiles(argv: readonly string[], worktree: string): string[] {
  const root = resolve(worktree), paths: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i]!, value = word === '--settings' ? argv[++i] : word.startsWith('--settings=') ? word.slice(11) : undefined;
    if (!value || !isAbsolute(value)) continue;
    const target = resolve(value);
    if (target === root || target.startsWith(`${root}/`)) continue;
    try { if (statSync(target).isFile()) paths.push(value); } catch {}
  }
  return [...new Set(paths)];
}

/** The attempt starts here instead: `host` pauses the host's sessions, `full` (no room for it on the machine: no free slot, or its preparation did not complete) and `lead` (a step that ran on this machine) leave it open, `account` keeps only this account off it. */
class SessionPreparationError extends Error { constructor(message: string, readonly scope: 'host' | 'full' | 'lead' | 'account' = 'host', readonly lent = false) { super(message); } }

/** Preparation never ends the attempt: the same supervisor starts its local command instead. */
export async function runRemoteSession(input: RemoteSession): Promise<number> {
  const paused = await sessionCooldown(input.target, input.hostsFile);
  try {
    if (paused) throw new SessionPreparationError(paused.reason);
    return await runOnHost(input);
  } catch (error) {
    if (!(error instanceof SessionPreparationError)) throw error;
    const errors = input.errors ?? process.stderr;
    // GY-5833: a session pauses its machine's sessions only when its own launch there failed, and a pause that already stands is not written again.
    const pause = error.scope === 'host' ? paused ?? await coolSessionHost(input.target, error.message, input.hostsFile) : null;
    // GY-5122: a lent file that arrived incomplete is the transfer's fault, not the account's.
    if (error.scope !== 'full' && error.scope !== 'lead' && input.account && !error.lent) await recordHostAccountReadiness(input.target, input.account, { ok: false, reason: error.message }, input.hostsFile).catch(() => {});
    // GY-5833: with no room on the lead host the attempt has not started anywhere. Its last line says why the machine it was sent to could not take it,
    // and the launch returns the claim to the queue as no attempt.
    const leadClaim = !input.noLocal ? input.leadRoom?.() : true;
    if (leadClaim === false) {
      errors.write(`${pause ? `Sessions on ${input.target} are paused until ${pause.until}: ${error.message}` : error.message}${noRoomEnding}\n`);
      return remoteFallbackExit;
    }
    const releaseLead = typeof leadClaim === 'function' ? leadClaim : null;
    try {
      errors.write(`${pause ? `Sessions paused on ${input.target}: ${error.message}` : error.message}. Starting this attempt on this machine.\n`);
      input.onLocal?.();
      if (input.noLocal) return remoteFallbackExit;
      const [command, ...args] = input.localArgv ?? [...input.confine ?? [], ...input.argv];
      const spawnLocal = (cmd: string, cmdArgs: string[], env: Record<string, string>) => new Promise<number>((done, fail) => {
        const child = spawn(cmd, cmdArgs, { cwd: input.worktree, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', chunk => (input.output ?? process.stdout).write(chunk));
        child.stderr.on('data', chunk => (input.errors ?? process.stderr).write(chunk));
        child.on('error', fail);
        child.on('close', code => done(code ?? droppedExit));
      });
      if (!input.loginHome) return await spawnLocal(command!, args, input.env);
      const lh = input.loginHome;
      return await withBorrowedLogin(lh.client, { account: lh.account, home: lh.home, sessionId: lh.sessionId, holder: lh.holder, conversation: lh.conversation, ...(lh.factory ? { factory: lh.factory } : {}) }, ({ memoryHome }) => {
        const localEnv = borrowedEnvironment(input.env, lh.home, memoryHome);
        if (lh.homeVariable) localEnv[lh.homeVariable] = memoryHome;
        return spawnLocal(command!, injectMemoryHomeIntoBwrap(command!, args, memoryHome, lh.homeVariable ?? undefined, lh.home), localEnv);
      }, { log: line => { (input.errors ?? process.stderr).write(line); } });
    } finally { releaseLead?.(); }
  }
}

/** Run one agent session on `target` and return its exit code; the commits it made are in the worktree after. */
async function runOnHost(input: RemoteSession): Promise<number> {
  const run = input.run ?? defaultChildRun, output = input.output ?? process.stdout, errors = input.errors ?? process.stderr;
  const git = async (...args: string[]) => String(await run('git', ['-C', input.worktree, ...args])).trim();
  const gitPath = (name: string) => git('rev-parse', '--path-format=absolute', '--git-path', name);
  const sha = await git('rev-parse', 'HEAD'), root = dirname(await git('rev-parse', '--path-format=absolute', '--git-common-dir'));
  // The session takes main's warm image, which the batch gate already sent to build machines and disk cleanup keeps,
  // not the newest one for its own head: that one is new to the host and can be removed while it is still being sent.
  const baseTip = await git('rev-parse', '-q', '--verify', 'refs/remotes/origin/main').catch(() => '') || undefined;
  const transport = shardSshSession(run);
  const shards = remoteShardSession({ root, sha, ...(baseTip ? { baseTip } : {}), image: input.image ?? trialImage(), run, deadline: Date.now() + 24 * 3600_000, transport, hostsFile: input.hostsFile, ignoreBench: true });
  const scratch = await mkdtemp(join(tmpdir(), 'mainworks-session-'));
  let borrowed: Awaited<ReturnType<LoginHomeClient['lend']>> | null = null, borrowedReturned = false;
  // GY-5114: this session holds the refresh lease while it has one and hands each refresh straight back; without one it borrows again for the holder's.
  let leaseId: string | null = null, given: Record<string, string> = {}, tokens: [string, string][] = [];
  let loginTimer: ReturnType<typeof setInterval> | null = null, send: ((text: string) => void) | null = null, ended = false;
  try {
    // Sending a new test image takes minutes and prints nothing; this line keeps the Lead's 5-minute silent-launch stop from ending the attempt mid-send.
    errors.write(`Preparing ${input.target}: sending this commit and any test image it lacks\n`);
    let runName: string;
    try { runName = await shards.ready(input.target); }
    // GY-5833: a dropped or never opened SSH connection on the way to the machine is no fault of its sessions (a trial shard's fault too, which shard
    // placement already handles), so it pauses nothing: the attempt starts elsewhere and the next one may still start here. Any other preparation
    // failure of the launch itself (an old or missing helper, the image it needs or its warm image) still pauses the machine's sessions, as a failed
    // `run-session` does. A silent shard's bench holds a session out of nothing (`ignoreBench`).
    catch (error) {
      const notHost = error instanceof HostDroppedError ? error.notHost : null;
      throw new SessionPreparationError(`${input.target} could not be prepared for this session: ${String(error instanceof Error ? error.message : error).replace(/\.+$/, '')}`, notHost ? 'full' : 'host');
    }
    let login: string[] = [], whole: Record<string, [number, string]> = {}, loginEntries: [string, string][] = [], containerHomes: string[] = [], containerHome = '', sessionEnv = input.env;
    if (input.loginHome) {
      const lh = input.loginHome;
      borrowed = await lendWhole(lh.client, { account: lh.account, home: lh.home, sessionId: lh.sessionId, holder: lh.holder, conversation: lh.conversation, remote: true, ...(lh.factory ? { factory: lh.factory } : {}) });
      if (!Object.keys(borrowed.files).length) {
        throw new LoginUnavailableError(`no usable login files for ${lh.account} from login home ${lh.client.host}`);
      }
      if (borrowed.conversationSkipped) errors.write(conversationSkippedLine(lh.account, borrowed.conversationSkipped));
      ({ entries: loginEntries, home: containerHome, env: sessionEnv } = borrowedSessionHome(lh.home, borrowed, input.env, lh));
      login = loginEntries.map(([path]) => path);
      leaseId = borrowed.canRefresh ? borrowed.leaseId : null;
      tokens = loginEntries.filter(([path]) => tokenFiles.includes(path.slice(containerHome.length + 1)));
      given = Object.fromEntries(tokens);
      loginEntries.push(...Object.entries(borrowed.conversationFiles ?? {}).map(([name, data]): [string, string] => [join(containerHome, name), data]));
      whole = Object.fromEntries(Object.entries(borrowed.conversationDigests ?? {}).map(([name, digest]) => [join(containerHome, name), [digest.size, digest.sha256]]));
      containerHomes = [containerHome];
    }
    const harness = remoteSettingsFiles(input.argv, input.worktree);
    const files = Object.fromEntries([...loginEntries, ...harness.map(path => [path, readFileSync(path).toString('base64')]), [input.cli, Buffer.from(sessionRelay).toString('base64')]]);
    const [gitName, gitEmail] = [await git('config', 'user.name').catch(() => ''), await git('config', 'user.email').catch(() => '')];
    const request = {
      argv: ['python3', '-I', '-c', sessionBoot, basename(input.argv[0]!), ...input.argv.slice(1)],
      env: sshSessionEnv(sessionEnv, { cli: input.cli, gitName, gitEmail }),
      cwd: input.worktree, homes: [...new Set([...containerHomes, ...harness.map(dirname), dirname(input.cli)])],
    };
    const bundleToBase64 = async (name: string, refs: string | string[], before: string) => {
      const path = join(scratch, `${name}.bundle`);
      try { await git('bundle', 'create', path, ...(Array.isArray(refs) ? refs : [refs]), `^${before}`); return readFileSync(path).toString('base64'); }
      finally { await rm(path, { force: true }); }
    };
    const priorAttempts = async () => {
      const match = new RegExp(`^(?:mainworks|${legacyName})/(.+)-(\\d+)$`).exec(await git('rev-parse', '--abbrev-ref', 'HEAD').catch(() => ''));
      const epoch = match ? Number(match[2]) : 0, refs: Record<string, string> = {};
      if (!match || epoch <= 1) return refs;
      // An item's earlier attempts lie under either prefix: those from before GY-5025's rename under the former one.
      for (const prefix of [legacyName, 'mainworks']) {
        for (const line of (await git('for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/${prefix}/${match[1]}-*`).catch(() => '')).split('\n')) {
          const [ref, oid] = line.split(' '), prior = ref && new RegExp(`^refs/heads/${prefix}/(.+)-(\\d+)$`).exec(ref);
          if (prior && prior[1] === match[1] && oid && Number(prior[2]) >= 1 && Number(prior[2]) < epoch) refs[ref] = oid;
        }
      }
      return refs;
    };
    const sourceRefs = async (names: readonly string[]) => {
      const refs: Record<string, string> = {};
      for (const name of names) refs[sourceSessionRef(name)] = await sourceCommit(run, input.worktree, name);
      return refs;
    };
    // GY-5185, GY-5261: the commits earlier attempts' branches and the item's source refs add over the base, as the one bundle the session
    // receives. `git bundle` takes only refs as tips and an item may name a bare commit, so a scratch repository borrowing this one's objects
    // holds them, and the coordinator's own refs are untouched. A bundle that cannot be made names the refs: the session starts on this machine.
    // GY-5513: the bundle is made here, so its failure (a busy Lead's timeout) leaves the build machine open.
    const commitsBundle = async (refs: Record<string, string>, named: readonly string[]) => {
      if (!Object.keys(refs).length) return undefined;
      if (!await git('rev-list', '-n', '1', ...Object.values(refs), '--not', sha).catch(() => '')) return { refs, bundle: null };
      const held = join(scratch, 'commits.git'), path = join(scratch, 'commits.bundle');
      try {
        await run('git', ['init', '-q', '--bare', held]);
        await writeFile(join(held, 'objects', 'info', 'alternates'), `${join(await git('rev-parse', '--path-format=absolute', '--git-common-dir'), 'objects')}\n`);
        for (const [ref, oid] of Object.entries(refs)) await run('git', ['--git-dir', held, 'update-ref', ref, oid]);
        await run('git', ['--git-dir', held, 'bundle', 'create', path, ...Object.keys(refs), `^${sha}`]);
        return { refs, bundle: readFileSync(path).toString('base64') };
      } catch (error) {
        // What git said, not the invocation it was asked to run; a git that did not start says so in its error.
        const reason = String((error as { stderr?: unknown } | null)?.stderr ?? '').trim().replace(/\s+/g, ' ') || errorHeadAndTail(error instanceof Error ? error.message : String(error), 300).replace(/\s+/g, ' ').trim();
        throw new SessionPreparationError(`could not bundle the commits of ${(named.length ? named : Object.keys(refs)).join(', ')} for this session: ${reason.slice(-300).trim()}`, 'lead');
      } finally { await rm(held, { recursive: true, force: true }); await rm(path, { force: true }); }
    };
    const mirror = async (body: string) => {
      const { head, work, bundle, mergeHead, unmerged, mergeMsg } = JSON.parse(body) as {
        head: string; work: string; bundle: string | null; mergeHead?: string | null; unmerged?: string[]; mergeMsg?: string | null;
      };
      if (bundle) {
        const path = join(scratch, `${randomUUID()}.bundle`);
        await writeFile(path, Buffer.from(bundle, 'base64'));
        await git('bundle', 'unbundle', path);
        await rm(path, { force: true });
      }
      await git('reset', '-q', '--hard', head);
      await git('clean', '-fdq', '-e', 'node_modules');
      if (mergeHead) {
        if (!unmerged?.length) {
          await git('read-tree', '-u', '--reset', work);
          await writeFile(await gitPath('MERGE_HEAD'), `${mergeHead}\n`);
          await writeFile(await gitPath('MERGE_MSG'), mergeMsg ?? `Merge commit '${mergeHead}'\n`);
          return;
        }
        await git('merge', '--no-commit', '--no-edit', mergeHead).catch(() => '');
      }
      if (work !== head) {
        const index = join(scratch, `${randomUUID()}.index`), current = await gitPath('index');
        try {
          if (existsSync(current)) await copyFile(current, index);
          await run('git', ['-C', input.worktree, 'read-tree', '-u', '--reset', work], { env: { ...process.env, GIT_INDEX_FILE: index } });
        } finally { await rm(index, { force: true }); }
        if (mergeHead && unmerged?.length) {
          const still = new Set(unmerged);
          const resolved = (await git('diff', '--name-only', '--diff-filter=U').catch(() => '')).split('\n').filter(p => p && !still.has(p));
          if (resolved.length) await git('add', '--', ...resolved);
        }
      }
    };
    const originRefFor = async (oid: string) => (await git('for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes/origin/').catch(() => ''))
      .split('\n').map(line => line.split(' ')).find(([id, ref]) => id === oid && ref && ref !== 'refs/remotes/origin/HEAD')?.[1] ?? 'refs/remotes/origin/main';
    const relayCall = async (text: string, write: (data: string) => void) => {
      const { id, argv } = JSON.parse(text) as { id: string; argv: string[] };
      let reply: Record<string, unknown> = { status: 1, stdout: '', stderr: '', commits: null };
      try {
        const before = await git('rev-parse', 'HEAD');
        const [program, ...words] = [...input.confine ?? [], process.execPath, input.cli, ...argv];
        const ran = await new Promise<{ status: number; stdout: string; stderr: string }>(done => execFile(program!, words, { cwd: input.worktree, maxBuffer: 64 * 1024 * 1024 },
          (error, stdout, stderr) => done({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) })));
        const after = await git('rev-parse', 'HEAD'), mergeHead = await git('rev-parse', '-q', '--verify', 'MERGE_HEAD').catch(() => '');
        if (after !== before) {
          const secondParent = await git('rev-parse', '-q', '--verify', 'HEAD^2').catch(() => '');
          reply = { ...ran, commits: await bundleToBase64(id, 'HEAD', before), ...(secondParent ? { originRef: await originRefFor(secondParent), originSha: secondParent } : {}) };
        } else if (mergeHead) {
          const ref = await originRefFor(mergeHead);
          const bundleRef = (await git('rev-parse', '-q', '--verify', ref).catch(() => '')) === mergeHead ? ref : 'MERGE_HEAD';
          reply = { ...ran, commits: null, merge: { head: mergeHead, ref, bundle: await bundleToBase64(`${id}-merge`, bundleRef, before) } };
        } else reply = { ...ran, commits: null };
      } catch (error) { reply.stderr = `mainworks relay: ${error instanceof Error ? error.message : String(error)}\n`; }
      write(`${JSON.stringify({ id, ...reply })}\n`);
    };
    const envSync = Number(setting('SESSION_SYNC_SECONDS'));
    const syncInterval = input.syncSeconds ?? (Number.isFinite(envSync) && envSync > 0 ? envSync : syncSeconds);
    const envMaxBundle = Number(setting('MAX_WORK_BUNDLE_BYTES'));
    const maxWorkBundleBytes = Number.isFinite(envMaxBundle) && envMaxBundle > 0 ? envMaxBundle : defaultMaxWorkBundleBytes;
    const envMaxStderr = Number(setting('MAX_STDERR_LINE_BYTES'));
    const maxStderrLineBytes = Number.isFinite(envMaxStderr) && envMaxStderr > 0 ? envMaxStderr : undefined;
    const commits = await commitsBundle({ ...await priorAttempts(), ...await sourceRefs(input.sources ?? []) }, input.sources ?? []);
    const keepsConversation = Boolean(input.loginHome?.conversation && !borrowed?.conversationSkipped);
    const handover = { files, whole, back: login, tokens: tokens.map(([path]) => path), conversation: keepsConversation ? conversationPaths.map(name => join(containerHome, name)) : [], ...(syncInterval !== syncSeconds ? { syncSeconds: syncInterval } : {}), ...(maxWorkBundleBytes !== defaultMaxWorkBundleBytes ? { maxWorkBundleBytes } : {}), ...(commits ? { commits } : {}) };
    // GY-5114: each tick renews the lease this session holds; without one, it borrows again and the container is sent any token the holder refreshed.
    const homePath = (path: string) => input.loginHome!.home + path.slice(containerHome.length);
    const follow = async () => {
      const lh = input.loginHome;
      if (!borrowed || !lh) return;
      if (leaseId) {
        await lh.client.renew({ account: lh.account, leaseId }).catch((error: Error) => { if (/refresh lease lost/.test(error.message)) leaseId = null; });
        return;
      }
      // Nothing reaches the container before its own first line says the pipe to it is open.
      if (!send) return;
      const again = await lh.client.lend({ account: lh.account, home: lh.home, sessionId: lh.sessionId, holder: lh.holder, remote: true, tokens: true, ...(lh.factory ? { factory: lh.factory } : {}) });
      // A borrow that answered after the session ended hands its lease straight back.
      if (ended) { if (again.canRefresh && again.leaseId) await lh.client.release({ account: lh.account, leaseId: again.leaseId }).catch(() => {}); return; }
      const fresh = Object.fromEntries(tokens.filter(([path]) => again.files[homePath(path)] !== undefined && again.files[homePath(path)] !== given[path]).map(([path]) => [path, again.files[homePath(path)]!]));
      if (again.canRefresh && again.leaseId) leaseId = again.leaseId;
      if (Object.keys(fresh).length) { send(`${JSON.stringify({ refresh: fresh })}\n`); given = { ...given, ...fresh }; }
    };
    let following = false;
    // As often as the session syncs its work, and at least every 20 seconds, so the renewal keeps the 60-second lease.
    loginTimer = setInterval(() => { if (following) return; following = true; void follow().catch(() => {}).finally(() => { following = false; }); }, Math.min(20_000, Math.max(100, syncInterval * 1000)));
    loginTimer.unref();
    let agentStarted = false, yielded = false, preparationError = '', stdoutTail = '', said = '', printed = false, queue = Promise.resolve(), exitStatus: number | null = null, exitSignal: NodeJS.Signals | null = null;
    const startup = remoteStartupGuard(input.startupTimeoutMs ?? (Number(setting('REMOTE_SESSION_STARTUP_MS')) || defaultRemoteStartupTimeoutMs));
    const code = await transport.session(input.target, words => spawnSshSession(words, `run-session ${runName}`, {
      stdin: `${JSON.stringify(request)}\n${JSON.stringify(handover)}\n`, signal: startup.signal, ...(maxStderrLineBytes ? { maxStderrLineBytes } : {}),
      onStderrOverflow: bytes => { errors.write(`mainworks: dropped oversized remote stderr line (${bytes} bytes)\n`); },
      onStdout: chunk => { startup.clear(); printed = true; stdoutTail = (stdoutTail + chunk.toString('utf8')).slice(-1024); said = (said + chunk.toString('utf8')).slice(0, 4001); output.write(chunk); },
      onStderrLine: (line, write) => {
        send = write;
        if (line.includes(yieldedShareLine)) yielded = true;
        if (!line.startsWith(marker)) { startup.clear(); printed = true; preparationError = (preparationError + line + '\n').slice(-500); said = (said + line + '\n').slice(0, 4001); errors.write(`${line}\n`); return; }
        const space = line.indexOf(' '), kind = line.slice(marker.length, space), body = line.slice(space + 1);
        queue = queue.then(async () => {
          if (kind === 'started') { startup.clear(); agentStarted = true; if (input.account) await recordHostAccountReadiness(input.target, input.account, { ok: true }, input.hostsFile).catch(() => {}); }
          else if (kind === 'call') await relayCall(body, write);
          else if (kind === 'work') await mirror(body);
          // GY-5324: a test run in the container keeps the attempt as a local one would (testRunIn).
          else if (kind === 'testing') await markRemoteTest(input.worktree, JSON.parse(body) === true);
          // GY-5114: a login the lease holder's runtime refreshed goes back to the login home while the session runs.
          else if (kind === 'refresh') {
            const back = JSON.parse(body) as Record<string, string>, lh = input.loginHome;
            if (lh && leaseId) {
              const answer = await lh.client.returnFiles({ account: lh.account, home: lh.home, leaseId, files: Object.fromEntries(Object.entries(back).filter(([p]) => login.includes(p)).map(([p, d]) => [homePath(p), d])), keep: true });
              if (answer.accepted) given = { ...given, ...back };
              else leaseId = null;
            }
          }
          else if (kind === 'login') {
            const back = JSON.parse(body) as Record<string, string>;
            if (input.loginHome && borrowed) {
              const lh = input.loginHome;
              if (Object.keys(back).length || lh.conversation) {
                const conversationFiles = keepsConversation ? Object.fromEntries(Object.entries(back).filter(([p]) => !login.includes(p) && p.startsWith(`${containerHome}/`)).map(([p, d]) => [p.slice(containerHome.length + 1), d])) : undefined;
                borrowedReturned = (await lh.client.returnFiles({ account: lh.account, home: lh.home, leaseId: leaseId ?? '', files: leaseId ? Object.fromEntries(Object.entries(back).filter(([p]) => login.includes(p)).map(([p, d]) => [homePath(p), d])) : {}, conversation: lh.conversation, conversationFiles })).accepted;
              }
            }
          }
        }).catch(error => { errors.write(`mainworks relay: ${error instanceof Error ? error.message : String(error)}\n`); });
      },
      onError: error => { preparationError = error.message; },
      onClose: (status, signal) => { startup.clear(); exitStatus = status; exitSignal = signal; },
      beforeClose: () => queue,
    }));
    startup.clear(); if (code === noSessionSlotExit && !agentStarted) throw new SessionPreparationError(`${input.target} has no free session slot`, 'full');
    // GY-5225: another install took back the borrowed session share this session ran on (the helper says so, then exits 143 or 75);
    // the attempt goes on here, under the same lease, from the work mirrored here. A session that ended 0 is done.
    if (yielded && code !== 0) throw new SessionPreparationError(`${input.target} took back the borrowed session share this session ran on`, 'full');
    // GY-5033: an agent whose whole output is its login refusal is signed out on this host, not failing its work: the
    // attempt runs here, where the account's login is, and this account stays off the host until its readiness recheck.
    const signedOut = code !== 0 && code !== droppedExit ? detectLoggedOut(said) : null;
    if (signedOut) throw new SessionPreparationError(`${input.account ?? 'the account'} is signed out on ${input.target}: ${signedOut.replace(/\.$/, '')}`, 'account');
    if (startup.timedOut() && !agentStarted && !printed) throw new SessionPreparationError('the remote session wrote no output before startup timeout');
    const tail = stdoutTail.trim().slice(-300), helperReason = `helper ${exitSignal ? `killed by ${exitSignal}` : `exited ${exitStatus ?? code}`} before the agent started${tail ? ` (stdout: ${tail})` : ''}`;
    if (code !== 0 && !agentStarted && preparationError.includes(lentIncomplete)) throw new SessionPreparationError(preparationError.trim(), 'host', true);
    if (code !== 0 && (!agentStarted || (!printed && code !== droppedExit))) throw new SessionPreparationError(preparationError.trim() || (agentStarted ? `the agent exited ${code} before writing any output` : helperReason));
    if (code === droppedExit) errors.write(`The session on ${input.target} ended: the host dropped, so the attempt ends and the item returns to the queue\n`);
    return code;
  } finally {
    ended = true;
    await cleanupSshSession({
      timer: loginTimer,
      tasks: [
        ...(input.loginHome && leaseId && !borrowedReturned
          ? [() => input.loginHome!.client.release({ account: input.loginHome!.account, leaseId: leaseId! })] : []),
        () => shards.close(),
        () => markRemoteTest(input.worktree, false),
      ],
      scratch,
    });
  }
}

/** GY-5074: the loop's own phrase for a load wait, never a worker slot wait (src/daemon/master-stalled-delivery.ts isSlotWait). */
export const loadWaitPhrase = 'waits for machine load headroom, retried next cycle';
/** GY-5434: what a load wait's record names beyond its phrase — the machines and each account's refusal — as lead status's Builders line and the Overview's wait read it. */
export const loadWaitDetailOf = (detail: string) => detail.slice(detail.indexOf(loadWaitPhrase) + loadWaitPhrase.length + 2);
export const loadRefusal = (error: unknown): string | null => { const tag = error instanceof Error ? (error as Error & { loadWait?: unknown }).loadWait : null; return typeof tag === 'string' ? tag : null; };

/** GY-5749: the builders and reviews the lead host takes at once, only when no compute host has room (`lead config leadSessions=N`). */
export const defaultLeadSessions = 2;
export const leadSessionsOf = (run: { leadSessions?: number } | undefined) => run?.leadSessions ?? defaultLeadSessions;

function cleanHostReason(reason: string | undefined, target?: string, max = 120): string {
  if (!reason) return '';
  let text = stripHostAdd(reason).replace(/\s+/g, ' ').trim();
  if (target) {
    const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`^${escaped}(?::\\s*|'s\\s+|\\s+is\\s+|\\s+)`, 'i'), '').trim();
  }
  if (text.length <= max) return text;
  const cut = text.lastIndexOf(' ', max - 1);
  return `${text.slice(0, cut > 0 ? cut : max - 1).trimEnd()}…`;
}

/** GY-5749, GY-5836: why a session may not start on the lead host — its cap reached, or its load hold (GY-5698) standing — naming each compute host's own refusal, sessions and trials in use; or null when it may. */
export function leadRoomRefusal(
  running: number,
  limit: number,
  hold?: string | null,
  hostReasons: readonly string[] = [],
  slotsDirectory: string = heavyJobsDirectory(),
): string | null {
  if (!hold && running < limit) return null;
  const leadTrials = hostTrialsText(slotsDirectory, null);
  const lead = hold
    ? `lead host is held (${cleanHostReason(hold.replace(/^New sessions held: /, ''))}), sessions ${running} of ${limit}, ${leadTrials}`
    : `lead host runs ${running} of ${limit} sessions, ${leadTrials}`;
  return hostReasons.length ? `${hostReasons.join('; ')}; ${lead}` : `no compute host has room and the ${lead}`;
}
/** GY-5749: the wait a launch records when only the lead host could take it and it may not (cycle-dispatch.ts reads `loadWait`). */
export const leadRoomWait = (reason: string) => Object.assign(new Error(`${loadWaitPhrase}: ${reason}`), { loadWait: reason });

/** GY-5749: a ready, cool compute host serving this factory with session room for one more of `kind`, whatever its load; null leaves the session to the lead host's cap. */
export async function remoteSessionHost(
  kind: string,
  live: () => readonly string[],
  run: ChildRun = defaultChildRun,
  file?: string,
  options?: RemoteSessionHostOptions & {
    considered?: string[];
    /** GY-5836: human-readable per-host refusals with sessions and trials in use, for the load-wait line. */
    reasons?: string[];
    slotsDirectory?: string;
    factory?: string;
    failedHosts?: ReadonlySet<string>;
  },
): Promise<string | null> {
  const note = (line: string) => { options?.considered?.push(line); };
  const addReason = (line: string) => { options?.reasons?.push(line); };
  const hosts = await readHosts(file).catch(() => []);
  const slotsDir = options?.slotsDirectory ?? heavyJobsDirectory();
  const slots = options?.reasons && hosts.length ? heldSlots(slotsDir) : [];
  const hostStats = (host: HostRecord, liveTargets: readonly string[]) => {
    const name = machineName(host.target);
    const mine = liveTargets.filter(target => target === host.target).length;
    const sessions = typeof host.sessions === 'number' ? `${mine} of ${host.sessions}` : `${mine}`;
    const trials = options?.reasons ? hostTrialsText(slotsDir, host.target, slots) : '';
    return { name, mine, sessions, trials };
  };
  if (!remoteRuntimes.includes(kind)) {
    const liveTargets = options?.reasons ? live() : [];
    for (const host of hosts) {
      note(`${host.target} (${kind} runs on Lead only)`);
      if (options?.reasons) {
        const { name, sessions, trials } = hostStats(host, liveTargets);
        addReason(`${name}: ${kind} runs on Lead only, sessions ${sessions}, ${trials}`);
      }
    }
    return null;
  }
  const liveTargets = live();
  for (const host of hosts) {
    const { name, mine, sessions, trials } = hostStats(host, liveTargets);
    if (options?.failedHosts?.has(host.target)) {
      const cooled = options?.reasons ? await sessionCooldown(host.target, file) : null;
      note(`${host.target} cooldown (failed this dispatch)`);
      addReason(`${name}: paused (${cleanHostReason(cooled?.reason, host.target) || 'failed this dispatch'}), sessions ${sessions}, ${trials}`);
      continue;
    }
    if (options?.factory && host.factories?.length && !host.factories.includes(options.factory)) {
      note(`${host.target} factory (${host.factories.join(',')})`);
      addReason(`${name}: factory (${host.factories.join(',')}), sessions ${sessions}, ${trials}`);
      continue;
    }
    const cooldown = await sessionCooldown(host.target, file);
    if (cooldown) {
      note(`${host.target} cooldown until ${cooldown.until}`);
      addReason(`${name}: paused (${cleanHostReason(cooldown.reason, host.target) || `until ${cooldown.until}`}), sessions ${sessions}, ${trials}`);
      continue;
    }
    if (host.sessions === 0) {
      note(`${host.target} slots (0 configured)`);
      addReason(`${name}: sessions 0 of 0, ${trials}`);
      continue;
    }
    if (typeof host.sessions === 'number' && mine >= host.sessions) {
      note(`${host.target} slots (${mine}/${host.sessions} used)`);
      addReason(`${name}: sessions ${mine} of ${host.sessions}, ${trials}`);
      continue;
    }
    const probe = await probeHost(host.target, run);
    if (!probe.ok) {
      note(`${host.target} away`);
      const detail = cleanHostReason(probe.reason, host.target);
      addReason(`${name}: away${detail ? ` (${detail})` : ''}, sessions ${sessions}, ${trials}`);
      continue;
    }
    if (!probe.verbs?.includes('run-session:1')) {
      note(`${host.target} away (old helper)`);
      addReason(`${name}: away (old helper), sessions ${sessions}, ${trials}`);
      continue;
    }
    const cores = probe.cores ?? 0;
    const capacity = typeof host.sessions === 'number' ? host.sessions : Math.max(1, machineSlots(cores));
    const used = typeof host.sessions === 'number' ? mine : Math.max(mine, probe.runs ?? 0);
    const probedSessions = typeof host.sessions === 'number' ? sessions : `${used} of ${capacity}`;
    const limit = typeof host.hotCelsius === 'number' && Number.isFinite(host.hotCelsius) ? host.hotCelsius : probe.limit;
    if (probe.celsius !== null && probe.celsius >= limit) {
      note(`${host.target} hot (${Math.round(probe.celsius)}°C/${Math.round(limit)}°C)`);
      addReason(`${name}: hot (${Math.round(probe.celsius)}°C/${Math.round(limit)}°C), sessions ${probedSessions}, ${trials}`);
      continue;
    }
    if (used >= capacity) {
      note(`${host.target} slots (${used}/${capacity} used)`);
      addReason(`${name}: sessions ${used} of ${capacity}, ${trials}`);
      continue;
    }
    if (probe.share) {
      const room = Math.min(probe.share.sessionsTotal, Math.max(probe.share.sessions, Math.max(0, probe.share.sessionsTotal - probe.share.sessionsOthers)));
      const shareLimit = Math.min(capacity, room);
      if (probe.share.sessionsTotal <= 0 || mine >= shareLimit) {
        note(`${host.target} slots (${mine}/${Math.max(0, shareLimit)} share)`);
        addReason(`${name}: sessions ${mine} of ${Math.max(0, shareLimit)} share, ${trials}`);
        continue;
      }
    }
    if (options?.account || options?.launchCheck || probe.launchChecks?.[kind]) {
      const readiness = await checkHostAccountReadiness(host.target, { account: options?.account ?? kind, kind, homes: options?.homes, hasLoginHome: options?.hasLoginHome }, { run, file, probeLaunchChecks: probe.launchChecks, launchCheck: options?.launchCheck, loginFiles, readinessTtlMs: options?.readinessTtlMs });
      if (!readiness.ok) {
        note(`${host.target} unready (${options?.account ?? kind})`);
        const detail = cleanHostReason(readiness.reason, host.target);
        addReason(`${name}: unready (${options?.account ?? kind}${detail ? `: ${detail}` : ''}), sessions ${probedSessions}, ${trials}`);
        continue;
      }
    }
    return host.target;
  }
  return null;
}

/** GY-4004, GY-5749: builders on the lead host and its cap for builders and reviews, and each compute host open to sessions with its builders and room (null: as many as its cores allow). */
export function builderSessionCounts(running: readonly (string | null)[], lead: { running: number; limit: number }, hosts: readonly (Pick<HostRecord, 'target' | 'sessions'> & { sessionCooldown?: SessionCooldown | null; takesNone?: string })[]) {
  return {
    coordinator: running.filter(host => !host).length,
    lead,
    hosts: hosts.filter(host => host.sessions !== 0).map(host => ({ host: host.target, running: running.filter(entry => entry === host.target).length, room: host.sessions ?? null, ...(host.takesNone ? { takesNone: host.takesNone } : {}), ...(host.sessionCooldown ? { sessionCooldown: host.sessionCooldown } : {}) })),
  };
}

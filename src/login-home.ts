// Concern: GY-4086 — one machine as the login home. Factories on other Lead machines ask it over
// the tailnet for an account's login for one session, through the same file handover remote sessions
// use; refreshed tokens go back only to the login home, under one refresh lease per account.
// GY-5114 — the lease holder hands each refresh back while it runs and a session without the lease
// borrows again for it, so a login lent to a remote session never goes stale because a session on the
// login home refreshed it.
// GY-5296 — while a person's own session reads a login home directly, every lent copy carries the access
// token alone and borrows again for each new one, so only that session refreshes; GY-5485 — a session
// on another host borrows the same way, so the owner's open session keeps no build machine idle.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { legacyName } from '../bin/legacy-names.mjs';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { loginFiles, remoteRuntimes } from './remote-session.js';
import { expandLoginHome, runtimeDefaultHome } from './model/login-homes.js';
import { runtimeAdapter } from './master/runtimes.js';
import { setting } from './setting.js';
import { isLoginUnavailableMessage } from './master/runtime-prompt.js';
import { stableCliPath } from './install/cli-release.js';

// Only resumable runtime state travels with a work item; login files stay under the account lease.
export const conversationPaths = ['projects', 'sessions', 'archived_sessions', 'session_index.jsonl', 'opencode/storage', 'opencode/opencode.db', 'opencode/opencode.db-wal', 'opencode/opencode.db-shm'];
// GY-5114: the login files that hold a sign-in's tokens. While a session runs they alone travel between the login home and
// its sessions, so a session without the lease gets the holder's refresh and keeps its own runtime state.
export const tokenFiles = ['.credentials.json', 'auth.json', 'opencode/auth.json', 'cursor/auth.json'];
// '.local/share' is OpenCode's default login home (XDG_DATA_HOME), lent like any other runtime's (GY-5004).
const standardLoginDirs = ['.coding_agents', '.claude', '.codex', '.config/opencode', '.local/share', '.cursor', '.pi', '.agy', '.gemini/antigravity-cli', '.muse'];
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const trimSlash = (url: string) => url.replace(/\/+$/, '');
const conversationPath = (name: string) => !name.split('/').some(part => part === '..' || part === '.' || !part)
  && conversationPaths.some(root => name === root || name.startsWith(`${root}/`));
export const conversationHome = (home: string, conversation: string) => join(home, '.mainworks-conversations', createHash('sha256').update(conversation).digest('hex'));

function conversationSizes(home: string): Record<string, number> {
  const sizes: Record<string, number> = {};
  const visit = (name: string) => {
    const path = join(home, name), stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory()) for (const child of readdirSync(path)) visit(`${name}/${child}`);
    else if (stat?.isFile()) sizes[name] = stat.size;
  };
  for (const name of conversationPaths) visit(name);
  return sizes;
}
const readConversationFiles = (home: string): Record<string, string> =>
  Object.fromEntries(Object.keys(conversationSizes(home)).map(name => [name, readFileSync(join(home, name)).toString('base64')]));

/** GY-5122: conversation files are lent only up to this many bytes in all; a larger history stays on the login home. */
export const conversationLendLimitBytes = 256 * 1024 * 1024;
const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
export const sha256Hex = (data: Buffer) => createHash('sha256').update(data).digest('hex');
/** The conversation part of a lend: whole files with each one's size and hash, or why none were lent. */
export function lendConversation(dir: string): Pick<LendResponse, 'conversationFiles' | 'conversationDigests' | 'conversationSkipped'> {
  const total = Object.values(conversationSizes(dir)).reduce((sum, size) => sum + size, 0);
  if (total > conversationLendLimitBytes) return { conversationFiles: {}, conversationSkipped: `its conversation files are ${megabytes(total)}, over the ${megabytes(conversationLendLimitBytes)} lending limit` };
  const conversationFiles = readConversationFiles(dir);
  const conversationDigests = Object.fromEntries(Object.entries(conversationFiles).map(([name, data]) => {
    const bytes = Buffer.from(data, 'base64');
    return [name, { size: bytes.length, sha256: sha256Hex(bytes) }];
  }));
  return { conversationFiles, conversationDigests };
}
/** The lent conversation files whose bytes differ from the size and hash the login home sent; empty when all arrived whole. */
export const incompleteConversationFiles = (lent: Pick<LendResponse, 'conversationFiles' | 'conversationDigests'>): string[] =>
  Object.entries(lent.conversationDigests ?? {}).filter(([name, digest]) => {
    const data = lent.conversationFiles?.[name], bytes = typeof data === 'string' ? Buffer.from(data, 'base64') : null;
    return !bytes || bytes.length !== digest.size || sha256Hex(bytes) !== digest.sha256;
  }).map(([name]) => name);

/** Lend a login, lending again once when a conversation file arrived incomplete; the second miss is an unavailable login, never a strike. */
export async function lendWhole(client: LoginHomeClient, request: LendRequest): Promise<LendResponse> {
  for (let attempt = 1; ; attempt++) {
    const lent = await client.lend(request), broken = incompleteConversationFiles(lent);
    if (!broken.length) return lent;
    if (lent.canRefresh && lent.leaseId) await client.release({ account: request.account, leaseId: lent.leaseId }).catch(() => {});
    if (attempt >= 2) throw new LoginUnavailableError(`no usable login for ${request.account}: ${broken.join(', ')} arrived incomplete from login home ${client.host}`);
  }
}
/** The session-log line for a lend whose conversation stayed home. */
export const conversationSkippedLine = (account: string, reason: string) => `${account}: ${reason}, so they stay home and this session starts a fresh conversation store.\n`;

export function writePrivateFile(path: string, base64: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const staged = `${path}.mainworks-${randomUUID()}`;
  writeFileSync(staged, Buffer.from(base64, 'base64'), { mode: 0o600 });
  renameSync(staged, path);
}

export function readLoginFiles(dir: string, keyDir = dir, map?: (data: Buffer, name: string) => Buffer, names: readonly string[] = loginFiles): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of names) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    const raw = readFileSync(path);
    files[join(keyDir, name)] = (map ? map(raw, name) : raw).toString('base64');
  }
  return files;
}

export function writeConversationFiles(dir: string, files: Record<string, unknown>, prune = false) {
  if (prune) for (const name of Object.keys(readConversationFiles(dir))) if (!(name in files)) rmSync(join(dir, name));
  for (const [name, data] of Object.entries(files)) if (conversationPath(name) && typeof data === 'string') writePrivateFile(join(dir, name), data);
}

/** Default 0600 bearer token file shared between the login home and linked Lead machines. */
export const defaultLoginHomeTokenFile = (home = homedir()) => {
  const preferred = join(home, '.config', 'mainworks', 'login-home.token'), legacy = join(home, '.config', legacyName, 'login-home.token');
  return !existsSync(preferred) && existsSync(legacy) ? legacy : preferred;
};

/** Create a 0600 random bearer token file when absent, or read the existing token. */
export function ensureLoginHomeTokenFile(file = defaultLoginHomeTokenFile()): { path: string; token: string; created: boolean } {
  const created = !existsSync(file);
  if (created) { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 }); }
  return { path: file, token: readFileSync(file, 'utf8').trim(), created };
}

/** Default port, loopback URL, and systemd unit name for every install's local login-home lease service (GY-5056). */
export const defaultLoginHomePort = 4395;
export const defaultLoginHomeUrl = `http://127.0.0.1:${defaultLoginHomePort}`;
export const loginHomeUnitName = 'mainworks-login-home.service';

const refusedHomePattern = /\bhome\s+([^\s'"]+)\s+is outside allowed login homes/i;
export const extractRefusedLoginHome = (text: string): string | null => refusedHomePattern.exec(text)?.[1] ?? null;
/** Raised when a session cannot borrow a usable login; callers wait or try another account without recording a strike (GY-5056). */
export class LoginUnavailableError extends Error {
  readonly loginUnavailable = true;
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'LoginUnavailableError'; }
}
/** Raised when the login-home service refuses a home with HTTP 403 (a host fault, never a worker or account failure; GY-5115). */
export class LoginHomeRefusedError extends LoginUnavailableError {
  readonly hostFault = true;
  readonly home: string;
  constructor(home: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LoginHomeRefusedError';
    this.home = home;
  }
}
export { isLoginUnavailableMessage };
export const isLoginUnavailableError = (error: unknown): boolean =>
  error instanceof LoginUnavailableError
  || (typeof error === 'object' && error !== null && (error as { loginUnavailable?: unknown }).loginUnavailable === true)
  || (error instanceof Error && isLoginUnavailableMessage(error.message));
export const isLoginHomeRefusalError = (error: unknown): error is LoginHomeRefusedError =>
  error instanceof LoginHomeRefusedError
  || (typeof error === 'object' && error !== null
    && (error as { hostFault?: unknown }).hostFault === true
    && (error as { loginUnavailable?: unknown }).loginUnavailable === true);

/** Standard agent login directories on a host. */
export function defaultLoginHomeDirs(home = homedir()): string[] {
  return standardLoginDirs.map(dir => join(home, dir));
}

/** Systemd user unit for a persistent login-home service across reboots. */
export function loginHomeUnitContent(options: { execPath: string; cliPath: string; host: string; tokenFile: string; homes: string[]; bind: string; port: number }): string {
  const quote = (word: string) => /[\s"'\\]/.test(word) ? JSON.stringify(word) : word;
  const cmd = [options.execPath, stableCliPath(options.cliPath), 'host', 'login-home', 'serve', '--host', options.host, '--token-file', options.tokenFile, ...options.homes.flatMap(dir => ['--home', dir]), '--bind', options.bind, '--port', String(options.port)].map(quote).join(' ');
  return `[Unit]\nDescription=Mainworks login-home service (${options.host})\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=${cmd}\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
}

/** GY-5114: `remote` marks a borrow for a session on another host, which keeps its lease while a session on the login home reads the home directly (GY-5296); `tokens` asks for the token files alone. */
type LendRequest = { account: string; home: string; sessionId: string; holder: string; conversation?: string; factory?: string; ttlMs?: number; remote?: boolean; tokens?: boolean };
type ConversationDigest = { size: number; sha256: string };
export type LendResponse = { ok: true; account: string; home: string; files: Record<string, string>; conversationFiles?: Record<string, string>; conversationDigests?: Record<string, ConversationDigest>; conversationSkipped?: string; canRefresh: boolean; leaseId: string | null; expiresAt: string | null };
/** GY-5114: `keep` hands a refreshed login back mid-session and leaves the lease with its holder. */
type ReturnRequest = { account: string; home: string; leaseId: string; files: Record<string, string>; conversation?: string; conversationFiles?: Record<string, string>; keep?: boolean };
export type ReturnResponse = { ok: true; accepted: boolean; written: string[]; reason?: string };

export interface LoginHomeReachability { host: string; reachable: boolean; error: string | null; factories?: string[] }
export interface LoginHomeClient {
  host: string;
  probe(): Promise<LoginHomeReachability>;
  checkHome(home: string, options?: { remote?: boolean; account?: string }): Promise<void>;
  lend(request: LendRequest): Promise<LendResponse>;
  renew(request: { account: string; leaseId: string; ttlMs?: number }): Promise<{ ok: boolean; expiresAt?: string }>;
  returnFiles(request: ReturnRequest): Promise<ReturnResponse>;
  release(request: { account: string; leaseId: string }): Promise<{ ok: true; released: boolean }>;
}

/** GY-5114 / GY-5447: one login-home ask — whether `home` may be lent (as dispatch.ts verifyLoginHomeAllowed does with `remote`). */
export type LoginHomeCheck = (
  loginHome: { url: string; host: string; home: string; tokenFile: string; account?: string },
  ask?: { remote?: boolean; account?: string },
) => Promise<void>;

/** Ask the login home whether the account may be lent to a build machine; a 403 refusal raises LoginHomeRefusedError. */
export async function checkLoginHomeRemote(
  loginHome: { url: string; host: string; home: string; tokenFile: string; account?: string },
): Promise<void> {
  if (!existsSync(loginHome.tokenFile)) throw new LoginUnavailableError(`login home token file ${loginHome.tokenFile} is missing`);
  const client = createLoginHomeClient({ url: loginHome.url, host: loginHome.host, token: readFileSync(loginHome.tokenFile, 'utf8').trim() });
  await client.checkHome(loginHome.home, { remote: true, account: loginHome.account });
}

// GY-5114: the programs a session on a build machine can run, each naming the kind whose login home it reads: the kind, its recipe's program and its one-task form's.
let programs: Map<string, string> | undefined;
const runtimePrograms = () => programs ??= new Map(remoteRuntimes.flatMap(kind => [kind, runtimeAdapter(kind)?.recipe?.program, runtimeAdapter(kind)?.headless?.program]
  .filter((name): name is string => !!name).flatMap(name => [[name, kind], [`${name}.exe`, kind]] as const)));

/**
 * GY-5114: the pids of runtime sessions on this machine that read `home` itself, outside the lease. Such a session
 * refreshes on its own, so while one runs nothing lent from the home carries a refresh token (GY-5296, GY-5485).
 */
export function sessionsOutsideLease(home: string): number[] {
  const own = statSync(home, { throwIfNoEntry: false });
  if (!own || !existsSync('/proc')) return [];
  const pids: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (entry === String(process.pid) || !/^\d+$/.test(entry)) continue;
    try {
      const kind = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').slice(0, 2).map(word => runtimePrograms().get(basename(word))).find(Boolean);
      if (!kind) continue;
      const words = readFileSync(`/proc/${entry}/environ`, 'utf8').split('\0'), value = (name: string) => words.find(word => word.startsWith(`${name}=`))?.slice(name.length + 1);
      const variable = runtimeAdapter(kind)!.home!.variable, named = value(variable);
      // A session borrowing through the lease reads the in-memory copy the login home lent it, never the home itself:
      // that copy is the mkdtemp folder withBorrowedLogin makes, `mainworks-login-` and six characters. GY-5587: a home
      // under a folder that merely starts with the prefix (a test's mainworks-login-lend-*) is a home, not a lent copy.
      if (named && /\/mainworks-login-[A-Za-z0-9]{6}(?:\/|$)/.test(named)) continue;
      // A session names the home it reads, or reads its runtime's default under its own user. GY-5296: that default may
      // be a link to the home (~/.claude linked to a fleet account), so the folder it reads is compared, not its name.
      const fallback = runtimeDefaultHome(kind), userHome = value('HOME');
      const reads = words.some(word => word.slice(word.indexOf('=') + 1) === home) ? home : named ?? (fallback && userHome ? expandLoginHome(fallback, userHome) : null);
      if (!reads) continue;
      // The same folder as this machine sees it: a sandbox's or container's folder of that name is its own copy.
      const seen = statSync(`/proc/${entry}/root${reads}`);
      if (seen.dev === own.dev && seen.ino === own.ino) pids.push(Number(entry));
    } catch { /* gone, or another user's process */ }
  }
  return pids;
}

/** Probe whether a login home's HTTP endpoint answers over the tailnet. */
export async function probeLoginHome(target: string, host: string, options: { token?: string; factory?: string; fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<LoginHomeReachability> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.factory) headers['X-Mainworks-Factory'] = options.factory;
  try {
    const response = await (options.fetch ?? fetch)(`${trimSlash(target)}/health`, {
      headers: Object.keys(headers).length ? headers : undefined,
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    if (!response.ok) return { host, reachable: false, error: `answered HTTP ${response.status}` };
    const parsed = await response.json().catch(() => null) as { factories?: unknown } | null;
    const factories = Array.isArray(parsed?.factories) ? parsed.factories.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0) : [];
    return { host, reachable: true, error: null, ...(factories.length ? { factories } : {}) };
  } catch (error) { return { host, reachable: false, error: errorMessage(error) }; }
}

/** Client for a Lead machine (host B) to borrow logins from the login home (host A) over the tailnet. */
export function createLoginHomeClient(options: { url: string; token: string; host: string; fetch?: typeof fetch; timeoutMs?: number }): LoginHomeClient {
  const base = trimSlash(options.url), fetcher = options.fetch ?? fetch, timeoutMs = options.timeoutMs ?? 10_000;
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const detail = errorMessage(error);
      throw new LoginUnavailableError(`login home unreachable (${options.host})${detail ? `: ${detail}` : ''}`);
    }
    let parsed: any = null;
    try { parsed = JSON.parse(await response.text()); } catch { /* non-json */ }
    if (!response.ok || !parsed) {
      const detail = `login home ${options.host} answered ${response.status}${parsed?.error ? `: ${parsed.error}` : ''}`;
      if (response.status === 403) {
        const refusedHome = extractRefusedLoginHome(String(parsed?.error ?? '')) ?? String((body as { home?: unknown })?.home ?? '');
        throw new LoginHomeRefusedError(refusedHome, detail);
      }
      throw new LoginUnavailableError(detail);
    }
    return parsed as T;
  };
  return {
    host: options.host,
    probe: () => probeLoginHome(base, options.host, { token: options.token, fetch: fetcher, timeoutMs }),
    checkHome: async (home: string, ask: { remote?: boolean; account?: string } = {}) => {
      let response: Response;
      try {
        response = await fetcher(`${base}/check`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ home, ...(ask.remote ? { remote: true } : {}), ...(ask.account ? { account: ask.account } : {}) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const detail = errorMessage(error);
        throw new LoginUnavailableError(`login home unreachable (${options.host})${detail ? `: ${detail}` : ''}`);
      }
      if (response.status === 404) return;
      let parsed: any = null;
      try { parsed = JSON.parse(await response.text()); } catch { /* non-json */ }
      if (!response.ok || !parsed) {
        const detail = `login home ${options.host} answered ${response.status}${parsed?.error ? `: ${parsed.error}` : ''}`;
        if (response.status === 403) throw new LoginHomeRefusedError(extractRefusedLoginHome(String(parsed?.error ?? '')) ?? home, detail);
        throw new LoginUnavailableError(detail);
      }
    },
    lend: request => post<LendResponse>('/lend', request),
    renew: request => post('/renew', request),
    returnFiles: request => post<ReturnResponse>('/return', request),
    release: request => post('/release', request),
  };
}

/**
 * Borrow an account's login into an ephemeral tmpfs directory, return refreshed files to the login home, and clean up.
 * GY-5114: while it runs, the lease holder hands each refresh straight back, and a session without the lease borrows
 * again for it, so neither waits for the other to end and neither refreshes against the other's token.
 */
export async function withBorrowedLogin<T>(
  client: LoginHomeClient,
  request: LendRequest,
  fn: (borrowed: { memoryHome: string; files: Record<string, string>; canRefresh: boolean; leaseId: string | null }) => Promise<T>,
  options: { memoryRoot?: string; log?: (line: string) => void } = {},
): Promise<T> {
  const lent = await lendWhole(client, request);
  if (lent.conversationSkipped) (options.log ?? (line => process.stderr.write(line)))(conversationSkippedLine(request.account, lent.conversationSkipped));
  if (!Object.keys(lent.files).length) {
    if (lent.canRefresh && lent.leaseId) await client.release({ account: request.account, leaseId: lent.leaseId }).catch(() => {});
    throw new LoginUnavailableError(`no usable login files for ${request.account} from login home ${client.host}`);
  }
  const memoryHome = mkdtempSync(join(options.memoryRoot ?? (existsSync('/dev/shm') ? '/dev/shm' : tmpdir()), 'mainworks-login-'));
  let leaseId = lent.canRefresh ? lent.leaseId : null, seen = lent.files, returned = false, prepared = false, ticking = false;
  const changedSince = (files: Record<string, string>, names: readonly string[]) => Object.fromEntries(Object.entries(readLoginFiles(memoryHome, request.home, undefined, names)).filter(([path, data]) => data !== files[path]));
  // A checkpoint may read a token file its runtime is still writing, so one that is not yet whole JSON waits for the next tick.
  const whole = (data: string) => { try { JSON.parse(Buffer.from(data, 'base64').toString('utf8')); return true; } catch { return false; } };
  const refreshedSince = (files: Record<string, string>) => Object.fromEntries(Object.entries(changedSince(files, tokenFiles)).filter(([path, data]) => !path.endsWith('.json') || whole(data)));
  const syncSeconds = Number(setting('SESSION_SYNC_SECONDS'));
  // Every five seconds, as a remote session syncs its work, unless SESSION_SYNC_SECONDS says otherwise, and never
  // further apart than a third of the lease, so the renewal keeps it.
  const tick = async () => {
    if (leaseId) {
      // GY-5296: a refresh goes home before the lease is renewed, so a person's own session that starts reading the home meanwhile finds the newest login there.
      const refreshed = refreshedSince(seen);
      if (Object.keys(refreshed).length) {
        if ((await client.returnFiles({ account: request.account, home: request.home, leaseId, files: refreshed, keep: true })).accepted) seen = { ...seen, ...refreshed };
        else leaseId = null;
      }
      if (leaseId) {
        await client.renew({ account: request.account, leaseId, ttlMs: request.ttlMs }).catch((error: Error) => { if (/refresh lease lost/.test(error.message)) leaseId = null; });
        if (leaseId) return;
      }
    }
    const again = await client.lend({ ...request, conversation: undefined, tokens: true });
    for (const name of tokenFiles) {
      const path = join(request.home, name);
      if (again.files[path] !== undefined && again.files[path] !== seen[path]) writePrivateFile(join(memoryHome, name), again.files[path]!);
    }
    seen = { ...seen, ...again.files };
    if (again.canRefresh && again.leaseId) leaseId = again.leaseId;
  };
  const timer = setInterval(() => {
    if (!prepared || ticking) return;
    ticking = true;
    void tick().catch(() => {}).finally(() => { ticking = false; });
  }, Math.min(Number.isFinite(syncSeconds) && syncSeconds > 0 ? Math.max(50, syncSeconds * 1000) : 5_000, Math.max(50, Math.floor((request.ttlMs ?? 60_000) / 3))));
  timer.unref();
  try {
    writeConversationFiles(memoryHome, lent.conversationFiles ?? {});
    for (const name of loginFiles) if (lent.files[join(request.home, name)] !== undefined) writePrivateFile(join(memoryHome, name), lent.files[join(request.home, name)]!);
    prepared = true;
    return await fn({ memoryHome, files: lent.files, canRefresh: lent.canRefresh, leaseId: lent.leaseId });
  } finally {
    clearInterval(timer);
    while (ticking) await new Promise(resolve => setTimeout(resolve, 10));
    try {
      if (prepared) {
        const refreshed = leaseId ? changedSince(seen, loginFiles) : {};
        const conversationFiles = request.conversation && !lent.conversationSkipped ? readConversationFiles(memoryHome) : undefined;
        if (Object.keys(refreshed).length || conversationFiles) {
          returned = (await client.returnFiles({ account: request.account, home: request.home, leaseId: leaseId ?? '', files: refreshed, conversation: request.conversation, conversationFiles })).accepted;
        }
      }
    } finally {
      if (leaseId && !returned) await client.release({ account: request.account, leaseId }).catch(() => {});
      try { rmSync(memoryHome, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    }
  }
}

/** Bind-mount `memoryHome` writable inside a bubblewrap (`bwrap`) command before `--`, updating `homeVar` if given. */
/** GY-5004: a session environment with every variable naming the borrowed home (as lent, or as this user's absolute path) pointed at the in-memory copy. */
export const borrowedEnvironment = <T extends Record<string, string | undefined>>(env: T, home: string, memoryHome: string): T => {
  const named = new Set([home, expandLoginHome(home, homedir())]);
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value !== undefined && named.has(value) ? memoryHome : value])) as T;
};

export function injectMemoryHomeIntoBwrap(command: string, args: readonly string[], memoryHome: string, homeVar?: string, home?: string): string[] {
  const sep = command === 'bwrap' || command.endsWith('/bwrap') ? args.indexOf('--') : -1;
  if (sep < 0) return [...args];
  // GY-5004: a variable the sandbox pins to the borrowed home (Cursor's XDG_CONFIG_HOME) reads the in-memory copy too.
  const named = home ? new Set([home, expandLoginHome(home, homedir())]) : new Set<string>();
  const pinned = args.slice(0, sep).map((word, index, words) => index >= 2 && words[index - 2] === '--setenv' && named.has(word) ? memoryHome : word);
  return [...pinned, '--bind', memoryHome, memoryHome, ...(homeVar ? ['--setenv', homeVar, memoryHome] : []), ...args.slice(sep)];
}

export interface LoginHomeRunOptions {
  url: string;
  host: string;
  account: string;
  home: string;
  tokenFile: string;
  sessionId: string;
  holder: string;
  cliPath: string;
  factory?: string;
  conversation?: string;
  conversationDir?: string;
  homeVariable?: string | null;
}

/** Command prefix that runs any local session through the login-home refresh lease (GY-4086, GY-5056). */
export function loginHomeRunPrefix(loginHome: LoginHomeRunOptions): string[] {
  return [
    process.execPath, loginHome.cliPath, 'host', 'login-home', 'run',
    '--url', loginHome.url, '--host', loginHome.host, '--account', loginHome.account,
    '--home', loginHome.home, '--token-file', loginHome.tokenFile, '--session-id', loginHome.sessionId, '--holder', loginHome.holder,
    ...(loginHome.factory ? ['--factory', loginHome.factory] : []),
    ...(loginHome.conversation ? ['--conversation', loginHome.conversation] : []),
    ...(loginHome.conversationDir ? ['--conversation-dir', loginHome.conversationDir] : []),
    ...(loginHome.homeVariable ? ['--home-var', loginHome.homeVariable] : []),
    '--',
  ];
}

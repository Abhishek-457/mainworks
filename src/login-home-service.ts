// GY-5255: the login-home service, split from src/login-home.ts: the HTTP server that lends logins under one refresh
// lease per account, and the registry read that widens the homes it serves (GY-5115). The borrow client stays in login-home.ts.
// GY-5296: while a person's own session on this machine reads a login home directly, nothing lent from it carries a refresh
// token and no local session holds the lease, so only that session refreshes.
// GY-5485: such an account is lent to another host the same way, as the access token alone, so the owner's open Claude
// session no longer idles every remote Builder (GY-5114's 409): a copy without a refresh token never rotates the owner's.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { installedMasterUnit, legacyName } from '../bin/legacy-names.mjs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { ChildRun } from './child-runner.js';
import { readHosts, shareHostKeySigned, sshEd25519PublicKeyPattern, type ClusterJoinResult } from './hosts.js';
import { loginFiles } from './remote-session.js';
import { expandLoginHome, runtimeDefaultHome } from './model/login-homes.js';
import { installConfigHomes } from './install/paths.js';
import { unitCheckout } from './install/units.js';
import { conversationHome, defaultLoginHomeDirs, lendConversation, readLoginFiles, sessionsOutsideLease, tokenFiles, writeConversationFiles, writePrivateFile, type LendResponse, type ReturnResponse } from './login-home.js';

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const field = (value: unknown) => String(value ?? '').trim();
const trimSlash = (url: string) => url.replace(/\/+$/, '');
/** GY-5296: `remote` marks a lease a session on another host holds; it keeps it while a person's own session reads the home, since that home lends it nothing more. */
type RefreshLease = { leaseId: string; account: string; home: string; remote: boolean; holder: string; sessionId: string; expiresAt: number };
type LoginHomeServerOptions = { host: string; token: string; allowedHomes: string[]; bind?: string; port?: number; leaseTtlMs?: number; hostsFile?: string; knownHosts?: string; configHome?: string; home?: string; fetch?: typeof fetch; registryHomes?: () => Promise<string[]>; run?: ChildRun };
type RouteResult = [number, unknown];

const sendJson = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const isAllowedHome = (home: string, roots: readonly string[]) => { const p = resolve(home); return roots.some(r => p === r || p.startsWith(`${r}/`)); };
const bearerMatches = (header: string | undefined, expected: string): boolean => {
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7)), target = Buffer.from(expected);
  return given.length === target.length && timingSafeEqual(given, target);
};

async function readJsonBody(req: IncomingMessage, limit = 64 * 1024 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    if ((total += (chunk as Buffer).length) > limit) throw new Error('Request body too large');
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

// Strip refresh tokens from JSON login files handed to sessions without the account's refresh lease.
function stripRefreshTokens(data: Buffer, fileName: string): Buffer {
  if (!fileName.endsWith('.json')) return data;
  let parsed: unknown;
  try { parsed = JSON.parse(data.toString('utf8')); } catch { return data; }
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const hasAccess = ['access', 'accessToken', 'access_token', 'token'].some(key => key in record);
    // GY-5817: Codex cannot parse its auth.json without tokens.refresh_token, so its copy keeps the field, empty: it parses and can never rotate the real one.
    const codex = 'id_token' in record && 'access_token' in record;
    return Object.fromEntries(Object.entries(record)
      .filter(([key, entry]) => (codex && key === 'refresh_token') || !(/^refresh_?token$/i.test(key) || (key === 'refresh' && typeof entry === 'string' && hasAccess)))
      .map(([key, entry]) => [key, codex && key === 'refresh_token' ? '' : strip(entry)]));
  };
  return Buffer.from(JSON.stringify(strip(parsed)));
}

/** Discover control-plane registry endpoints from this machine's installs and read every registered account's login home (GY-5115). */
export async function readRegisteredLoginHomes(options: { configHome?: string; home?: string; fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<string[]> {
  const userHome = options.home ?? homedir();
  const sources = new Map<string, string>();
  const addSource = (url: unknown, tokenPath: unknown) => {
    if (typeof url !== 'string' || !url.trim() || typeof tokenPath !== 'string' || !tokenPath.trim()) return;
    const normalized = trimSlash(url.trim());
    if (sources.has(normalized)) return;
    try {
      const token = readFileSync(tokenPath, 'utf8').trim();
      if (token) sources.set(normalized, token);
    } catch { /* unreadable token */ }
  };
  for (const base of installConfigHomes({ configHome: options.configHome, home: options.home })) {
    let entries: string[] = [];
    try { entries = readdirSync(base); } catch { continue; }
    for (const name of entries) {
      if (name === 'machine' || name === 'masters') continue;
      const dir = join(base, name);
      try { if (!statSync(dir).isDirectory()) continue; } catch { continue; }
      try {
        const record = JSON.parse(readFileSync(join(dir, 'install.json'), 'utf8')) as { url?: unknown; principals?: { id?: unknown; role?: unknown }[] };
        const principal = Array.isArray(record.principals)
          ? record.principals.find(entry => (entry?.role === 'coordinator' || entry?.role === 'admin') && typeof entry?.id === 'string')
          : undefined;
        if (principal && typeof principal.id === 'string') addSource(record.url, join(dir, 'tokens', `${principal.id}.token`));
      } catch { /* no readable install.json */ }
    }
  }
  // When no explicit configHome was given, also discover installs from local master systemd units (master init without install.json).
  if (!options.configHome) {
    const unitDir = join(userHome, '.config', 'systemd', 'user');
    let units: string[] = [];
    try { units = readdirSync(unitDir); } catch { /* no unit dir */ }
    for (const name of units) {
      if (!installedMasterUnit.test(name)) continue;
      try {
        const working = unitCheckout(readFileSync(join(unitDir, name), 'utf8'), userHome).workingDirectory;
        if (!working) continue;
        for (const stateDir of ['.mainworks', `.${legacyName}`]) {
          const masterFile = join(working, stateDir, 'master.json');
          if (!existsSync(masterFile)) continue;
          const master = JSON.parse(readFileSync(masterFile, 'utf8')) as { url?: unknown; credentialFile?: unknown };
          addSource(master.url, master.credentialFile);
        }
      } catch { /* skip unreadable unit */ }
    }
  }
  if (!sources.size) return [];
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const homes = new Set<string>();
  await Promise.all([...sources.entries()].map(async ([url, token]) => {
    try {
      const response = await fetcher(`${url}/api/agent-registry/document`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return;
      const doc = await response.json() as { runtimes?: { name?: string; launch?: { kind?: string } }[]; accounts?: { runtime?: string; credential?: { home?: string | null } }[] };
      const runtimes = Array.isArray(doc.runtimes) ? doc.runtimes : [];
      for (const account of Array.isArray(doc.accounts) ? doc.accounts : []) {
        const kind = runtimes.find(r => r.name === account.runtime)?.launch?.kind ?? account.runtime ?? '';
        const raw = account.credential?.home ?? runtimeDefaultHome(kind);
        if (raw) homes.add(resolve(expandLoginHome(raw, userHome)));
      }
    } catch { /* unreachable registry: fall back to --home roots */ }
  }));
  return [...homes];
}

/** Start the login-home HTTP service: lends logins in memory per session with one refresh lease per account. */
export async function startLoginHomeServer(options: LoginHomeServerOptions) {
  // GY-5232: every runtime's standard login folder is served too, so a unit written before a runtime's folder joined
  // the list (agy's ~/.gemini/antigravity-cli) does not refuse it: 112 of 173 code-1 endings on 12-06 were that 403.
  const allowedRoots = [...options.allowedHomes, ...defaultLoginHomeDirs(options.home ?? homedir())].map(entry => resolve(entry));
  const defaultTtlMs = options.leaseTtlMs ?? 60_000;
  const clampTtl = (value: unknown) => typeof value === 'number' && value > 0 ? Math.min(value, 3_600_000) : defaultTtlMs;
  const leases = new Map<string, RefreshLease>();
  const linkedFactories = new Set<string>();
  const noteFactory = (value: unknown) => {
    const raw = Array.isArray(value) ? value[0] : value, name = typeof raw === 'string' ? raw.trim().slice(0, 120) : '';
    if (name && !/[\u0000-\u001f\u007f]/.test(name)) linkedFactories.add(name);
  };
  const activeLease = (account: string, now = Date.now()): RefreshLease | null => {
    const current = leases.get(account);
    if (!current || current.expiresAt <= now) { if (current) leases.delete(account); return null; }
    return current;
  };
  const matchingLease = (account: string, leaseId: string, now: number) => {
    const current = activeLease(account, now);
    return current && current.leaseId === leaseId ? current : null;
  };
  // GY-5004: a `~/` home is the runtime's default login home on this machine.
  const userHome = options.home ?? homedir();
  const onDisk = (home: string) => expandLoginHome(home, userHome);
  const forbiddenHome = async (home: string): Promise<RouteResult | null> => {
    const target = onDisk(home);
    if (isAllowedHome(target, allowedRoots)) return null;
    const registered = await (options.registryHomes
      ? options.registryHomes()
      : readRegisteredLoginHomes({ configHome: options.configHome, home: options.home, fetch: options.fetch })).catch(() => []);
    return isAllowedHome(target, registered) ? null : [403, { error: `home ${home} is outside allowed login homes` }];
  };

  const postRoutes: Record<string, (body: any, req: IncomingMessage, now: number) => Promise<RouteResult> | RouteResult> = {
    '/hosts/join': async (body, req) => {
      const publicKey = field(body.publicKey);
      if (!sshEd25519PublicKeyPattern.test(publicKey)) return [400, { error: 'publicKey must be one ssh-ed25519 public key line' }];
      noteFactory(body.factory ?? req.headers['x-mainworks-factory']);
      const hosts = await readHosts(options.hostsFile);
      const requested = Array.isArray(body.targets) ? new Set(body.targets.filter((t: unknown): t is string => typeof t === 'string')) : null;
      const knownHosts = options.knownHosts ?? (options.hostsFile ? join(dirname(options.hostsFile), 'known_hosts') : undefined);
      const results: ClusterJoinResult[] = [];
      for (const entry of requested ? hosts.filter(host => requested.has(host.target)) : hosts) {
        try {
          await shareHostKeySigned(entry.target, publicKey, { run: options.run, knownHosts, configHome: options.configHome });
          results.push({ target: entry.target, added: true });
        } catch (error) { results.push({ target: entry.target, added: false, error: errorMessage(error) }); }
      }
      return [200, { ok: true, host: options.host, hosts, results }];
    },
    '/check': async (body) => {
      const home = field(body.home);
      if (!home) return [400, { error: 'home is required' }];
      // GY-5114: a launch on another host asks before it claims an attempt, so a refusal there costs none.
      return (await forbiddenHome(home)) ?? [200, { ok: true, home }];
    },
    '/lend': async (body, req, now) => {
      const account = field(body.account), home = field(body.home), sessionId = field(body.sessionId), holder = field(body.holder);
      if (!account || !home || !sessionId || !holder) return [400, { error: 'account, home, sessionId and holder are required' }];
      const denied = await forbiddenHome(home);
      if (denied) return denied;
      noteFactory(body.factory ?? req.headers['x-mainworks-factory']);
      // GY-5296: while a person's own session reads the home directly, only it refreshes: every lent copy carries the
      // access token without its refresh token, and each borrower borrows again as that session keeps the home fresh.
      // GY-5485: that is the lend a session on another host gets too, so no borrow here needs the home's refresh token.
      const readers = sessionsOutsideLease(onDisk(home));
      const existing = activeLease(account, now);
      const grant = readers.length ? null : !existing || existing.sessionId === sessionId
        ? { leaseId: existing?.leaseId ?? randomUUID(), account, home, remote: body.remote === true, holder, sessionId, expiresAt: now + clampTtl(body.ttlMs) }
        : null;
      if (grant) leases.set(account, grant);
      const files = readLoginFiles(onDisk(home), home, grant ? undefined : stripRefreshTokens, body.tokens === true ? tokenFiles : loginFiles);
      const conversation = typeof body.conversation === 'string' ? lendConversation(conversationHome(onDisk(home), body.conversation)) : {};
      return [200, { ok: true, account, home, files, ...conversation, canRefresh: Boolean(grant), leaseId: grant?.leaseId ?? null, expiresAt: grant ? new Date(grant.expiresAt).toISOString() : null } satisfies LendResponse];
    },
    '/renew': (body, _req, now) => {
      const existing = matchingLease(field(body.account), field(body.leaseId), now);
      // GY-5296: a local holder's lease ends once a person's own session reads its home, so it borrows the access token alone from then on.
      if (existing && !existing.remote && sessionsOutsideLease(onDisk(existing.home)).length) { leases.delete(existing.account); return [409, { ok: false, error: 'refresh lease lost or expired' }]; }
      if (!existing) return [409, { ok: false, error: 'refresh lease lost or expired' }];
      existing.expiresAt = now + clampTtl(body.ttlMs);
      return [200, { ok: true, expiresAt: new Date(existing.expiresAt).toISOString() }];
    },
    '/return': async (body, _req, now) => {
      const account = field(body.account), home = field(body.home);
      if (!account || !home) return [400, { error: 'account and home are required' }];
      const denied = await forbiddenHome(home);
      if (denied) return denied;
      // Conversations are per work item, independent of which session can rotate the account login.
      if (typeof body.conversation === 'string' && body.conversationFiles && typeof body.conversationFiles === 'object') {
        writeConversationFiles(conversationHome(onDisk(home), body.conversation), body.conversationFiles, true);
      }
      if (!matchingLease(account, field(body.leaseId), now)) return [200, { ok: true, accepted: false, written: [], reason: 'another session holds the refresh lease' } satisfies ReturnResponse];
      const allowedPaths = new Set(loginFiles.map(name => join(home, name))), written: string[] = [];
      for (const [path, base64] of Object.entries((body.files && typeof body.files === 'object' ? body.files : {}) as Record<string, string>)) {
        if (allowedPaths.has(path) && typeof base64 === 'string') { writePrivateFile(join(onDisk(home), path.slice(home.length)), base64); written.push(path); }
      }
      // GY-5114: a checkpoint hands a refreshed login back mid-session, for sessions without the lease; the lease stays with its holder.
      if (body.keep !== true) leases.delete(account);
      return [200, { ok: true, accepted: true, written } satisfies ReturnResponse];
    },
    '/release': (body, _req, now) => {
      const account = field(body.account), released = Boolean(matchingLease(account, field(body.leaseId), now));
      if (released) leases.delete(account);
      return [200, { ok: true, released }];
    },
  };

  const srv = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      if (options.token && req.headers.authorization && !bearerMatches(req.headers.authorization, options.token)) return sendJson(res, 401, { error: 'Unauthorized' });
      noteFactory(req.headers['x-mainworks-factory']);
      return sendJson(res, 200, { ok: true, host: options.host, factories: [...linkedFactories].sort() });
    }
    if (!bearerMatches(req.headers.authorization, options.token)) return sendJson(res, 401, { error: 'Unauthorized' });
    try {
      if (req.method === 'GET' && req.url === '/hosts') {
        noteFactory(req.headers['x-mainworks-factory']);
        return sendJson(res, 200, { ok: true, host: options.host, hosts: await readHosts(options.hostsFile) });
      }
      const route = req.method === 'POST' && req.url && Object.hasOwn(postRoutes, req.url) ? postRoutes[req.url] : undefined;
      if (!route) return sendJson(res, 404, { error: 'Not found' });
      const [status, payload] = await route(await readJsonBody(req), req, Date.now());
      return sendJson(res, status, payload);
    } catch (error) { return sendJson(res, 400, { error: errorMessage(error) }); }
  });

  const address = await new Promise<{ port: number; address: string }>((ok, fail) => {
    srv.once('error', fail);
    srv.listen(options.port ?? 0, options.bind ?? '127.0.0.1', () => ok(srv.address() as { port: number; address: string }));
  });
  const hostAddr = address.address === '::' || address.address === '0.0.0.0' ? '127.0.0.1' : address.address;
  return {
    url: `http://${hostAddr}:${address.port}`,
    activeLease: (account: string) => activeLease(account),
    close: () => new Promise<void>(done => { srv.closeAllConnections?.(); srv.close(() => done()); }),
  };
}

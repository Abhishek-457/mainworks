// GY-5296: the owner shares their own Claude login with the builders on purpose. On the owner's machine ~/.claude is a
// link to a fleet account's login home, and the owner's own Claude Code reads it there, outside the login-home lease.
// Over a simulated day with builders borrowing the account and access tokens expiring every hour, only the owner's
// session refreshes: no lent copy carries a refresh token, so the owner's session is never signed out by a spent one,
// and each builder borrows again as the owner's session keeps the home fresh. A builder that held the lease gives it
// up, a refresh it made before still goes home, a holder on another host keeps its lease, and the lease returns once
// the owner's session ends. Settings › Agents shows the account once, as shared with your own sign-in.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createLoginHomeClient, ensureLoginHomeTokenFile, sessionsOutsideLease } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { discoverHostLogins, fleetRoleHealth, proposeFleet } from '../src/fleet.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import type { FleetView } from '../src/model/registry.js';
import { FleetOverview } from '../web/pages/fleet.js';
import { api } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

const proof = 'e2e:login-home-personal-shared';
const MACHINE = 'lead-a', ACCOUNT = 'claude-a';
const realCli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const minute = 60_000, hour = 60 * minute, day = 24 * hour, start = Date.parse('2026-12-07T00:00:00Z');
const adminToken = `owner-${'t'.repeat(40)}`, loopToken = `loop-${'t'.repeat(40)}`;
let url = '', dir: string, bin: string, personHome: string, accountHome: string;
useTestStore('gy-5296-login-home-personal-shared', { credentials: [
  { id: 'owner', role: 'admin', token: adminToken }, { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: loopToken },
] }, ctx => { url = ctx.url; });

/**
 * A Claude Code stand-in reading its login where Claude Code does ($CLAUDE_CONFIG_DIR, else ~/.claude). The person's
 * session keeps its login in memory, refreshes it 20 minutes before it expires and writes the home; a builder rereads
 * its borrowed copy and, holding a refresh token, refreshes it 25 minutes before it expires. Every step each calls the API.
 */
const claudeRuntime = `#!/usr/bin/env node
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// A session that only holds its login open, as an idle Claude Code does.
if (process.env.TAG === 'hold') await new Promise(() => setInterval(() => {}, 1000));
const server = process.env.TOKEN_SERVER_URL, name = process.env.SESSION_NAME, person = process.env.TAG === 'person';
const credPath = join(process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME, '.claude'), '.credentials.json');
const post = async (path, body = {}, headers = {}) => {
  const res = await fetch(server + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ name, ...body }) });
  return { status: res.status, body: await res.json() };
};
const read = () => { try { return JSON.parse(readFileSync(credPath, 'utf8')).claudeAiOauth; } catch { return null; } };
const write = login => { const staged = credPath + '.' + process.pid; writeFileSync(staged, JSON.stringify({ claudeAiOauth: login }), { mode: 0o600 }); renameSync(staged, credPath); };
let held = person ? read() : null, until = null;
for (;;) {
  const { body: clock } = await post('/clock');
  until ??= clock.now + Number(process.env.DURATION_MS ?? Infinity);
  if (clock.stop || clock.now >= until) break;
  const login = person ? held : read();
  if (login) {
    if (!person && login.refreshToken) await post('/report', { event: 'refresh-token' });
    if (login.refreshToken && login.expiresAt - clock.now < (person ? 20 : 25) * 60000) {
      const answer = await post('/refresh', { refreshToken: login.refreshToken });
      if (answer.status === 200) { write(answer.body); if (person) held = answer.body; }
    }
    const current = person ? held : read() ?? login;
    await post('/api', { at: clock.now }, { Authorization: 'Bearer ' + current.accessToken });
  }
  await post('/seen', { now: clock.now });
  await new Promise(resolve => setTimeout(resolve, 10));
}
await post('/bye');
`;

/** OAuth stand-in on a simulated clock: access tokens last an hour, and each refresh token is single use (a reused one answers invalid_grant). */
async function startTokenServer(initial: { accessToken: string; refreshToken: string; expiresAt: number }) {
  let now = start, stop = false, version = 1, current = initial.refreshToken;
  const expires = new Map([[initial.accessToken, initial.expiresAt]]), live = new Set<string>(), seen = new Map<string, number>();
  const sessions = new Map<string, { apiOk: number; apiFailed: string[]; invalidGrant: number; refreshes: number; refreshToken: boolean; refreshTokenAt: number | null }>();
  const of = (name: string) => sessions.get(name) ?? sessions.set(name, { apiOk: 0, apiFailed: [], invalidGrant: 0, refreshes: 0, refreshToken: false, refreshTokenAt: null }).get(name)!;
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'), session = of(String(body.name));
    const send = (status: number, payload: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
    if (req.url === '/clock') { live.add(body.name); return send(200, { now, stop }); }
    if (req.url === '/seen') { seen.set(body.name, body.now); return send(200, {}); }
    if (req.url === '/bye') { live.delete(body.name); return send(200, {}); }
    // When a session last read a copy holding a refresh token, on the clock the day runs on.
    if (req.url === '/report') { session.refreshToken = true; session.refreshTokenAt = now; return send(200, {}); }
    if (req.url === '/api') {
      const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '', expiresAt = expires.get(token);
      if (expiresAt !== undefined && expiresAt > body.at) { session.apiOk++; return send(200, {}); }
      session.apiFailed.push(`${new Date(body.at).toISOString()} ${token} ${expiresAt === undefined ? 'unknown' : 'expired'}`);
      return send(401, { error: 'invalid access token' });
    }
    if (body.refreshToken !== current) { session.invalidGrant++; return send(400, { error: 'invalid_grant' }); }
    version++; current = `refresh-${version}`; session.refreshes++;
    const next = { accessToken: `access-${version}`, refreshToken: current, expiresAt: now + hour };
    expires.set(next.accessToken, next.expiresAt);
    return send(200, next);
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return {
    url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, sessions, current: () => current,
    /** Move the clock on once every running session has acted at the current time. */
    advance: async (by: number) => {
      const end = Date.now() + 30_000;
      while ([...live].some(name => seen.get(name) !== now)) { if (Date.now() > end) throw new Error(`sessions stalled at ${new Date(now).toISOString()}`); await new Promise(resolve => setTimeout(resolve, 5)); }
      now += by;
    },
    now: () => now, end: () => { stop = true; }, forget: (name: string) => { live.delete(name); },
    close: () => new Promise<void>(done => { srv.closeAllConnections?.(); srv.close(() => done()); }),
  };
}

before(async () => {
  process.env[hostAccountsVariable] ??= await temporaryDirectory('gy-5296-host-accounts');
  dir = await temporaryDirectory('gy-5296-login-home-personal-shared');
  bin = join(dir, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(join(bin, 'claude'), claudeRuntime);
  await chmod(join(bin, 'claude'), 0o755);
  // The person's own home: ~/.claude is a link to the fleet account's login home.
  personHome = join(dir, 'home');
  accountHome = join(personHome, '.coding_agents', ACCOUNT);
  await mkdir(accountHome, { recursive: true, mode: 0o700 });
  await symlink(accountHome, join(personHome, '.claude'));
});

/** The environment a session on this machine starts with: the person's home, naming no Claude login of its own. */
const sessionEnv = (extra: Record<string, string>) => {
  const env: Record<string, string | undefined> = { ...process.env, HOME: personHome, XDG_DATA_HOME: join(personHome, '.local', 'share'), ...extra };
  delete env.CLAUDE_CONFIG_DIR;
  return env as NodeJS.ProcessEnv;
};
const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve(child.exitCode) : once(child, 'exit').then(([code]) => code as number | null);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition: () => unknown, what: string, output: () => string = () => '', ms = 60_000) => {
  const end = Date.now() + ms;
  while (!condition()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${output().slice(-1500)}`); await sleep(10); }
};

test(`${proof} — over a simulated day of builders borrowing the account the person's own Claude Code reads through ~/.claude, only it refreshes, it never gets invalid_grant, no lent copy holds a refresh token and every builder keeps a valid access token`, { timeout: 300_000 }, async () => {
  const initial = { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: start + hour };
  await writeFile(join(accountHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: initial }), { mode: 0o600 });
  const tokens = await startTokenServer(initial);
  const tokenFile = join(dir, 'login-home.token'), { token } = ensureLoginHomeTokenFile(tokenFile);
  const loginHome = await startLoginHomeServer({ host: MACHINE, token, allowedHomes: [accountHome], home: personHome, leaseTtlMs: 60_000 });
  const children: ChildProcess[] = [];
  const output = new Map<string, string>();
  const collect = (name: string, child: ChildProcess) => {
    output.set(name, '');
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => output.set(name, output.get(name)! + String(chunk)));
    children.push(child);
    return child;
  };
  try {
    // The person's own Claude Code, reading ~/.claude directly.
    const person = collect('person', spawn(process.execPath, [join(bin, 'claude')], { env: sessionEnv({ TAG: 'person', SESSION_NAME: 'person', TOKEN_SERVER_URL: tokens.url }), stdio: ['ignore', 'pipe', 'pipe'] }));
    // Three builders at a time, each borrowing the account for six hours through the real `host login-home run`, staggered two hours apart.
    const schedule = [0, 1, 2].flatMap(slot => [0, 1, 2, 3].map(round => ({ name: `builder-${slot}-${round}`, at: start + slot * 2 * hour + round * 6 * hour }))).filter(entry => entry.at < start + day).sort((a, b) => a.at - b.at);
    const builders: { name: string; exit: Promise<number | null> }[] = [];
    const launch = (name: string) => {
      const child = collect(name, spawn(process.execPath, [realCli, 'host', 'login-home', 'run', '--url', loginHome.url, '--host', MACHINE, '--account', ACCOUNT, '--home', accountHome,
        '--token-file', tokenFile, '--session-id', name, '--holder', MACHINE, '--home-var', 'CLAUDE_CONFIG_DIR', '--', process.execPath, join(bin, 'claude')],
      { cwd: dir, env: sessionEnv({ TAG: 'builder', SESSION_NAME: name, TOKEN_SERVER_URL: tokens.url, DURATION_MS: String(6 * hour), MAINWORKS_SESSION_SYNC_SECONDS: '0.05' }), stdio: ['ignore', 'pipe', 'pipe'] }));
      builders.push({ name, exit: ended(child) });
    };
    await tokens.advance(0);
    while (tokens.now() < start + day) {
      while (schedule[0] && schedule[0].at <= tokens.now()) launch(schedule.shift()!.name);
      await tokens.advance(2 * minute);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    tokens.end();
    const codes = await Promise.all(builders.map(async builder => [builder.name, await builder.exit] as const));
    await ended(person);

    const personRun = tokens.sessions.get('person')!;
    assert.equal(personRun.invalidGrant, 0, `the person's session never receives invalid_grant: ${JSON.stringify(personRun)}`);
    assert.deepEqual(personRun.apiFailed, [], 'the person\'s session stays signed in all day');
    assert.ok(personRun.refreshes >= 23, `the person's session refreshed each hour: ${personRun.refreshes}`);
    assert.equal(builders.length, 12, 'twelve builder sessions borrowed the account over the day');
    for (const [name, code] of codes) {
      const run = tokens.sessions.get(name);
      assert.equal(code, 0, `${name} ended cleanly: ${output.get(name)?.slice(-1500)}`);
      assert.ok(run && run.apiOk > 0, `${name} used the account: ${output.get(name)?.slice(-1500)}`);
      assert.equal(run.refreshToken, false, `no copy lent to ${name} contains a refresh token`);
      assert.equal(run.refreshes + run.invalidGrant, 0, `${name} never refreshed the account`);
      assert.deepEqual(run.apiFailed, [], `${name} kept a valid access token`);
    }
    const home = JSON.parse(await readFile(join(accountHome, '.credentials.json'), 'utf8')).claudeAiOauth;
    assert.equal(home.refreshToken, tokens.current(), 'the login home holds the newest login, written by the person\'s session');
    assert.equal(loginHome.activeLease(ACCOUNT), null, 'no builder held the refresh lease');
  } finally {
    tokens.end();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(children.map(ended));
    await loginHome.close(); await tokens.close();
  }
});

test(`${proof} — Settings › Agents shows the account once, as shared with your own sign-in, while the person's own Claude Code reads it through ~/.claude`, { timeout: 120_000 }, async t => {
  await writeFile(join(accountHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'access-ui', refreshToken: 'refresh-ui', expiresAt: Date.now() + hour } }), { mode: 0o600 });
  patchEnv({ HOME: personHome, XDG_DATA_HOME: join(personHome, '.local', 'share') }, t);
  const credentialFile = join(dir, 'loop.token');
  await writeFile(credentialFile, `${loopToken}\n`, { mode: 0o600 });
  const executor = { url, credentialFile, hostId: MACHINE, repository: 'owner/project' };
  const logins = () => discoverHostLogins({ directory: join(personHome, '.coding_agents'), home: personHome, executables: () => false });
  const view = async () => (await api(url, adminToken, 'agent-registry')).body as FleetView;
  const person = spawn(process.execPath, [join(bin, 'claude')], { env: sessionEnv({ TAG: 'hold' }), stdio: 'ignore' });
  try {
    // The machine's executor reports what it holds, the way the loop reports its host, and the owner registers the login.
    await fleetRoleHealth(executor, 'worker', { logins, cacheMs: 0 });
    const setup = await api(url, adminToken, 'agent-registry/apply', { body: { ...proposeFleet((await logins()).filter(entry => entry.name === ACCOUNT), MACHINE), reason: 'Setup proposal' } });
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const current = await view();
    assert.deepEqual(current.accounts.map(account => [account.name, account.home, account.ownSignIn]), [[ACCOUNT, accountHome, true]], 'the account is shared with the person\'s own sign-in');
    assert.equal(current.available, undefined, 'the login is not offered again');
    const page = renderToStaticMarkup(createElement(FleetOverview, { fleet: current }));
    assert.equal(page.split(`data-account-row="${ACCOUNT}"`).length - 1, 1, 'the account appears once');
    assert.equal(page.split('Shared with your own sign-in').length - 1, 1, 'the page says once that it is shared with your own sign-in');
    // The person's own session ends: the machine's next report drops the mark, and the page stops saying it.
    person.kill('SIGTERM');
    await ended(person);
    await fleetRoleHealth(executor, 'no-such-role' as never, { logins, cacheMs: 0 });
    const after = await view();
    assert.deepEqual(after.accounts.map(account => [account.name, account.ownSignIn]), [[ACCOUNT, undefined]], 'the account is no longer marked shared');
    assert.equal(renderToStaticMarkup(createElement(FleetOverview, { fleet: after })).includes('Shared with your own sign-in'), false, 'the page no longer says it is shared');
  } finally {
    if (person.exitCode === null && person.signalCode === null) person.kill('SIGTERM');
    await ended(person);
  }
});

test(`${proof} — a builder holding the refresh lease gives it up once the person's own session starts reading the home, and the lease returns when that session ends`, { timeout: 180_000 }, async () => {
  const initial = { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: start + hour };
  await writeFile(join(accountHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: initial }), { mode: 0o600 });
  const tokens = await startTokenServer(initial);
  const tokenFile = join(dir, 'login-home.token'), { token } = ensureLoginHomeTokenFile(tokenFile);
  const loginHome = await startLoginHomeServer({ host: MACHINE, token, allowedHomes: [accountHome], home: personHome, leaseTtlMs: 60_000 });
  const children: ChildProcess[] = [], output = new Map<string, string>();
  const launch = (name: string, env: Record<string, string>) => {
    const child = spawn(process.execPath, name === 'person' ? [join(bin, 'claude')] : [realCli, 'host', 'login-home', 'run', '--url', loginHome.url, '--host', MACHINE, '--account', ACCOUNT, '--home', accountHome,
      '--token-file', tokenFile, '--session-id', name, '--holder', MACHINE, '--home-var', 'CLAUDE_CONFIG_DIR', '--', process.execPath, join(bin, 'claude')],
    { cwd: dir, env: sessionEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    output.set(name, '');
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => output.set(name, output.get(name)! + String(chunk)));
    children.push(child);
    return { child, exit: ended(child) };
  };
  const run = (name: string) => tokens.sessions.get(name)!;
  const home = async () => JSON.parse(await readFile(join(accountHome, '.credentials.json'), 'utf8')).claudeAiOauth as { accessToken: string; refreshToken: string; expiresAt: number };
  try {
    // The builder runs first, as builders do overnight: it borrows the account through the lease, refresh token and all.
    const builder = launch('builder', { TAG: 'builder', SESSION_NAME: 'builder', TOKEN_SERVER_URL: tokens.url, DURATION_MS: String(5 * hour), MAINWORKS_SESSION_SYNC_SECONDS: '0.05' });
    await until(() => loginHome.activeLease(ACCOUNT) && tokens.sessions.get('builder')?.refreshToken, 'the builder to borrow the account through the lease', () => output.get('builder')!);
    // The person's own Claude Code starts reading ~/.claude while the builder holds the lease.
    const person = launch('person', { TAG: 'person', SESSION_NAME: 'person', TOKEN_SERVER_URL: tokens.url });
    await until(() => loginHome.activeLease(ACCOUNT) === null, 'the builder to give up the lease', () => output.get('builder')!);
    // Every session has acted once with the person's session reading the home.
    await tokens.advance(2 * minute);
    const sharedSince = tokens.now();
    while (tokens.now() < start + 4 * hour) { await tokens.advance(2 * minute); await sleep(40); }
    assert.equal(run('person').invalidGrant, 0, `the person's session never receives invalid_grant: ${JSON.stringify(run('person'))}`);
    assert.ok(run('person').refreshes >= 3, `the person's session refreshed each hour: ${run('person').refreshes}`);
    assert.deepEqual(run('person').apiFailed, [], 'the person\'s session stays signed in');
    assert.equal(run('builder').refreshes, 0, 'the builder holding the lease never refreshed the account once the person\'s session read the home');
    assert.ok(run('builder').refreshTokenAt! < sharedSince, 'the builder\'s copy has held no refresh token since the person\'s session started');
    assert.deepEqual(run('builder').apiFailed, [], 'the builder kept a valid access token');
    assert.equal((await home()).refreshToken, tokens.current(), 'the login home holds the newest login, written by the person\'s session');
    // The person's own session ends: the builder borrows through the lease again and keeps the login fresh itself.
    person.child.kill('SIGTERM');
    await person.exit;
    tokens.forget('person');
    const ownEndedAt = tokens.now();
    await until(() => loginHome.activeLease(ACCOUNT) && run('builder').refreshTokenAt! >= ownEndedAt, 'the builder to borrow through the lease again', () => output.get('builder')!);
    while (tokens.now() < start + 5 * hour) { await tokens.advance(2 * minute); await sleep(40); }
    tokens.end();
    assert.equal(await builder.exit, 0, `the builder ended cleanly: ${output.get('builder')?.slice(-1500)}`);
    assert.ok(run('builder').refreshes >= 1, 'the builder refreshed the account itself once it held the lease again');
    assert.equal((await home()).refreshToken, tokens.current(), 'the builder handed its refresh back to the login home');
    assert.equal(loginHome.activeLease(ACCOUNT), null, 'the ended builder released the lease');
  } finally {
    tokens.end();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(children.map(ended));
    await loginHome.close(); await tokens.close();
  }
});

test(`${proof} — a session on another host that already holds the refresh lease keeps it, and still hands each refresh back, while the person's own session reads the home`, { timeout: 60_000 }, async () => {
  const initial = { accessToken: 'access-r1', refreshToken: 'refresh-r1', expiresAt: start + hour }, rotated = { accessToken: 'access-r2', refreshToken: 'refresh-r2', expiresAt: start + 2 * hour };
  const file = join(accountHome, '.credentials.json');
  await writeFile(file, JSON.stringify({ claudeAiOauth: initial }), { mode: 0o600 });
  const tokenFile = join(dir, 'login-home.token'), { token } = ensureLoginHomeTokenFile(tokenFile);
  const loginHome = await startLoginHomeServer({ host: MACHINE, token, allowedHomes: [accountHome], home: personHome, leaseTtlMs: 60_000 });
  const client = createLoginHomeClient({ url: loginHome.url, host: MACHINE, token });
  // A factory on another host borrowed the account before the person's own session started, and holds its refresh lease.
  const lent = await client.lend({ account: ACCOUNT, home: accountHome, sessionId: 'factory-1', holder: 'factory-a', remote: true });
  assert.equal(lent.canRefresh, true, 'the session on another host holds the refresh lease');
  const person = spawn(process.execPath, [join(bin, 'claude')], { env: sessionEnv({ TAG: 'hold' }), stdio: 'ignore' });
  try {
    await until(() => sessionsOutsideLease(accountHome).length, 'the person\'s session to read the home');
    // GY-5485: a session on another host is lent the access token alone meanwhile, as a builder on this machine is.
    const other = await client.lend({ account: ACCOUNT, home: accountHome, sessionId: 'factory-2', holder: 'factory-b', remote: true });
    assert.equal(other.canRefresh, false, 'a session on another host borrows the access token alone while the person\'s session reads the home');
    assert.equal(other.leaseId, null, 'it is granted no lease');
    assert.equal(JSON.parse(Buffer.from(other.files[join(accountHome, '.credentials.json')]!, 'base64').toString('utf8')).claudeAiOauth.refreshToken, undefined, 'its copy carries no refresh token');
    const local = await client.lend({ account: ACCOUNT, home: accountHome, sessionId: 'builder', holder: MACHINE });
    assert.equal(local.canRefresh, false, 'a builder on this machine borrows the access token alone');
    assert.equal((await client.renew({ account: ACCOUNT, leaseId: lent.leaseId!, ttlMs: 60_000 })).ok, true, 'the lease holder on the other host keeps its lease');
    const back = await client.returnFiles({ account: ACCOUNT, home: accountHome, leaseId: lent.leaseId!, files: { [file]: Buffer.from(JSON.stringify({ claudeAiOauth: rotated })).toString('base64') }, keep: true });
    assert.equal(back.accepted, true, 'a refresh that already happened goes home, so the home never stays on a spent token');
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).claudeAiOauth, rotated);
    assert.equal(loginHome.activeLease(ACCOUNT)?.sessionId, 'factory-1');
  } finally {
    person.kill('SIGTERM');
    await ended(person);
    await loginHome.close();
  }
});

test(`${proof} — a refresh a builder made just before the person's own session started reading the home still goes home when it gives up its lease`, { timeout: 120_000 }, async () => {
  const initial = { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: start + hour };
  const file = join(accountHome, '.credentials.json');
  const home = async () => (JSON.parse(await readFile(file, 'utf8')).claudeAiOauth as { refreshToken: string }).refreshToken;
  await writeFile(file, JSON.stringify({ claudeAiOauth: initial }), { mode: 0o600 });
  const tokens = await startTokenServer(initial);
  const tokenFile = join(dir, 'login-home.token'), { token } = ensureLoginHomeTokenFile(tokenFile);
  const loginHome = await startLoginHomeServer({ host: MACHINE, token, allowedHomes: [accountHome], home: personHome, leaseTtlMs: 60_000 });
  // The builder hands back on a slow tick, so the person's session starts between its refresh and its next hand-back.
  const builder = spawn(process.execPath, [realCli, 'host', 'login-home', 'run', '--url', loginHome.url, '--host', MACHINE, '--account', ACCOUNT, '--home', accountHome,
    '--token-file', tokenFile, '--session-id', 'builder', '--holder', MACHINE, '--home-var', 'CLAUDE_CONFIG_DIR', '--', process.execPath, join(bin, 'claude')],
  { cwd: dir, env: sessionEnv({ TAG: 'builder', SESSION_NAME: 'builder', TOKEN_SERVER_URL: tokens.url, MAINWORKS_SESSION_SYNC_SECONDS: '3' }), stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  for (const stream of [builder.stdout, builder.stderr]) stream?.on('data', chunk => { said += String(chunk); });
  const builderExit = ended(builder), run = () => tokens.sessions.get('builder')!;
  const started: ChildProcess[] = [];
  try {
    await until(() => loginHome.activeLease(ACCOUNT) && run()?.refreshToken, 'the builder to borrow the account through the lease', () => said);
    // The builder's runtime refreshes the account 25 minutes before its access token expires.
    while (!run().refreshes) { await tokens.advance(2 * minute); await sleep(20); }
    const refreshedAt = tokens.now();
    // The person's own Claude Code starts reading ~/.claude before the builder's next hand-back.
    const person = spawn(process.execPath, [join(bin, 'claude')], { env: sessionEnv({ TAG: 'hold' }), stdio: 'ignore' });
    started.push(person);
    await until(() => sessionsOutsideLease(accountHome).length, 'the person\'s session to read the home');
    await until(() => loginHome.activeLease(ACCOUNT) === null, 'the builder to give up the lease', () => said);
    assert.equal(await home(), tokens.current(), 'the refresh the builder made before the person\'s session started is in the login home, not lost with its lease');
    await tokens.advance(2 * minute);
    assert.ok(run().refreshTokenAt! <= refreshedAt, 'the builder\'s copy has held no refresh token since');
    tokens.end();
    assert.equal(await builderExit, 0, `the builder ended cleanly: ${said.slice(-1500)}`);
  } finally {
    tokens.end();
    for (const child of [builder, ...started]) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all([builderExit, ...started.map(ended)]);
    await loginHome.close(); await tokens.close();
  }
});

// GY-5485: while the owner has a Claude session open, the login home refused every remote Builder (GY-5114's 409), so
// on 12-08 worker-west sat 24/24 cores idle for hours. A remote borrow now gets the access token alone, as Builders on the
// Lead machine already borrow it (GY-5296), and borrows again as the owner's session refreshes it. The build machine is
// the shim's container stand-in: `ssh` runs the session boot exactly as the container does (login-lend-local-refresh).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createLoginHomeClient, ensureLoginHomeTokenFile, sessionsOutsideLease, type LoginHomeClient } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { runRemoteSession } from '../src/remote-session.js';
import { patchEnv, withEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const proof = 'unit:shared-login-lends-access-token-remotely';
const MACHINE = 'lead-a', ACCOUNT = 'claude-a', target = 'gy-compute@buildhost';
/** The account's login as the registry names it (`~/`, the runtime's default home), which the login home and the build machine each read under their own user, as a container's tmpfs copy is its own. */
const lentHome = '~/.claude';
let dir: string, bin: string, cli: string, ownerHome: string, credentials: string, worktree: string, restore: () => void;
const executable = async (path: string, text: string) => { await writeFile(path, text); await chmod(path, 0o755); };

/** OAuth stand-in with single-use refresh tokens: a reused refresh token signs the whole account out. Each refresh names who made it. */
async function startTokenServer() {
  let version = 1, current = 'refresh-1', revoked = false;
  const valid = new Set(['access-1']), signals: Record<string, string> = {}, refreshers: string[] = [];
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const send = (status: number, payload: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
    if (req.url === '/signal') { signals[body.name] = body.value; return send(200, { ok: true }); }
    if (req.url === '/signals') return send(200, signals);
    if (req.url === '/api') {
      const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
      return revoked || !valid.has(token) ? send(401, { error: revoked ? 'OAuth session expired and could not be refreshed' : 'invalid access token' }) : send(200, { ok: true });
    }
    if (body.refreshToken !== current || revoked) { revoked = true; valid.clear(); return send(401, { error: 'refresh token reused: account signed out' }); }
    refreshers.push(body.name); version++; current = `refresh-${version}`; valid.add(`access-${version}`);
    return send(200, { accessToken: `access-${version}`, refreshToken: current });
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, signals, stats: () => ({ revoked, refreshers: [...refreshers] }), close: () => new Promise<void>(done => { srv.closeAllConnections?.(); srv.close(() => done()); }) };
}

/** A Claude Code stand-in where Claude Code reads its login ($CLAUDE_CONFIG_DIR/.credentials.json), talking to the token server. */
const claudeRuntime = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const server = process.env.TOKEN_SERVER_URL, tag = process.env.TAG;
const credPath = join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json');
const read = () => JSON.parse(readFileSync(credPath, 'utf8')).claudeAiOauth;
const post = async (path, body, headers = {}) => {
  const res = await fetch(server + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) });
  if (!res.ok) throw new Error(tag + ' ' + path + ' answered ' + res.status + ': ' + await res.text());
  return res;
};
const api = async token => { await post('/api', {}, { Authorization: 'Bearer ' + token }); };
const signal = (name, value = '1') => post('/signal', { name, value });
const signalled = async name => (await (await post('/signals')).json())[name];
const waitFor = async (check, what) => { const end = Date.now() + 30000; while (!await check()) { if (Date.now() > end) throw new Error(tag + ' timed out waiting for ' + what); await new Promise(resolve => setTimeout(resolve, 50)); } };
// The owner's own Claude Code, reading its login home where it is: once the build machine's session has borrowed, it
// refreshes the login, which rotates the refresh token, and writes it home, as Claude Code does.
const owner = async () => {
  await waitFor(() => signalled('remote-started'), 'the build machine to borrow the login');
  await api(read().accessToken);
  const next = await (await post('/refresh', { refreshToken: read().refreshToken, name: 'owner' })).json();
  writeFileSync(credPath, JSON.stringify({ claudeAiOauth: next }), { mode: 0o600 });
  await waitFor(() => signalled('remote-done'), 'the build machine to read the refreshed access token');
  await api(next.accessToken);
  await signal('owner-done', next.accessToken);
};
// A session on the build machine, reading the copy it borrowed: it calls the API, rereads its copy until the access token
// changes, as the runtime rereads its credentials, and calls the API again.
const remote = async () => {
  const start = read();
  await api(start.accessToken);
  await signal('remote-started', JSON.stringify({ accessToken: start.accessToken, refreshToken: start.refreshToken ?? null }));
  await waitFor(() => read().accessToken !== start.accessToken, 'a fresh access token in its borrowed copy');
  await api(read().accessToken);
  await signal('remote-done', read().accessToken);
};
if (tag === 'owner') await owner();
else if (tag === 'remote') await remote();
else if (tag === 'hold') { console.log('ready'); setInterval(() => {}, 1000); }
else throw new Error('unknown TAG ' + tag);
`;

/** The shim's container, without isolation: the session boot runs with the handover's argv, environment and working directory. */
const sshStandIn = `#!/usr/bin/python3
import json, os, sys, tempfile
args = sys.argv[1:]
verb = args[-1] if args else ''
if not verb.startswith('run-session'):
    if verb.startswith('prepare-run'): print('run trial-shared-login')
    elif '-G' in args: print('hostname stand-in')
    sys.exit(0)
line = b''
while not line.endswith(b'\\n'):
    byte = os.read(0, 1)
    if not byte: break
    line += byte
request = json.loads(line)
# As the image does, the session's PATH holds its runtimes; the Lead forwards none.
request['env'].setdefault('PATH', os.environ.get('PATH', '/usr/bin:/bin'))
# Each container has its own /tmp: the boot's session folder is this run's, never a live session's.
session = tempfile.mkdtemp(prefix='shared-login-session-')
request['argv'] = [word.replace('/tmp/mainworks-session', session) for word in request['argv']]
os.chdir(request['cwd'])
os.execvpe(request['argv'][0], request['argv'], request['env'])
`;
const dockerStandIn = `#!/bin/sh
case "$1" in
  images) echo 'mainworks-warm:abababababab-none' ;;
  image) echo 'sha256:${'ab'.repeat(32)}' ;;
esac
exit 0
`;

before(async () => {
  dir = await temporaryDirectory('shared-login-remote');
  bin = join(dir, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'package.json'), JSON.stringify({ type: 'module' }));
  await executable(join(bin, 'claude'), claudeRuntime);
  await executable(join(bin, 'ssh'), sshStandIn);
  await executable(join(bin, 'docker'), dockerStandIn);
  ownerHome = join(dir, 'login-user', '.claude');
  await mkdir(ownerHome, { recursive: true, mode: 0o700 });
  credentials = join(ownerHome, '.credentials.json');
  cli = join(dir, 'cli', 'mainworks.mjs');
  await mkdir(dirname(cli));
  await writeFile(cli, '');
  const repository = await gitRepo({ label: 'shared-login-repo', root: join(dir, 'coordinator'), files: { 'README.md': 'fixture\n' } });
  worktree = join(dir, 'GY-5485-1');
  repository.git('worktree', 'add', '-q', '-b', 'mainworks/gy-5485-1', worktree);
  repository.git('update-ref', 'refs/remotes/origin/main', repository.head);
  // The build machine's user: the container stand-in reads the lent copy under its own home, never the owner's.
  restore = patchEnv({ HOME: join(dir, 'build-user'), PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, MAINWORKS_SESSION_SYNC_SECONDS: '0.2' });
});
after(() => restore?.());

type Login = { accessToken: string; refreshToken?: string };
const writeLogin = async (login: Login) => writeFile(credentials, JSON.stringify({ claudeAiOauth: login }), { mode: 0o600 });
const storedLogin = async () => (JSON.parse(await readFile(credentials, 'utf8')).claudeAiOauth as Login);
const lentLogin = (answer: Awaited<ReturnType<LoginHomeClient['lend']>>) => JSON.parse(Buffer.from(answer.files[join(lentHome, '.credentials.json')]!, 'base64').toString('utf8')).claudeAiOauth as Login;
const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'exit').then(() => {});
/** The owner's own Claude Code, reading the account's login home directly, outside the lease. */
async function ownerSession(tag: 'owner' | 'hold', tokenServer = '') {
  const child = spawn(join(bin, 'claude'), [], { env: { ...process.env, TAG: tag, CLAUDE_CONFIG_DIR: ownerHome, TOKEN_SERVER_URL: tokenServer }, stdio: ['ignore', 'pipe', 'ignore'] });
  await until(() => sessionsOutsideLease(ownerHome).length, "the owner's session to read the home");
  return async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await ended(child); };
}
/** A session on the build machine through the real remote-session handover and login-home lend. */
async function remoteSession(client: LoginHomeClient, env: Record<string, string>) {
  const output: string[] = [];
  const sink = { write: (text: string) => { output.push(String(text)); return true; } } as unknown as NodeJS.WritableStream;
  const code = await runRemoteSession({ target, worktree, homes: [], cli, syncSeconds: 0.2, loginHome: { client, account: ACCOUNT, home: lentHome, sessionId: 'remote-session', holder: MACHINE, homeVariable: 'CLAUDE_CONFIG_DIR' },
    argv: [join(bin, 'claude')], env: { PATH: process.env.PATH!, CLAUDE_CONFIG_DIR: lentHome, TOKEN_SERVER_URL: process.env.TOKEN_SERVER_URL ?? '', ...env }, output: sink, errors: sink })
    .catch((error: Error) => { output.push(`mainworks: ${error.message}\n`); return -1; });
  return { code, output: output.join('') };
}
const loginHome = async () => {
  const { token } = ensureLoginHomeTokenFile(join(dir, 'login-home.token'));
  const server = await startLoginHomeServer({ host: MACHINE, token, allowedHomes: [ownerHome], home: join(dir, 'login-user'), leaseTtlMs: 60_000 });
  return { server, client: createLoginHomeClient({ url: server.url, host: MACHINE, token }) };
};

test(`${proof} — AC-1: with the owner's own Claude Code reading the login home outside the lease, a session on another host is lent the access token alone, starts, and borrows the new access token when the owner's session refreshes the login`, { timeout: 120_000 }, async () => {
  await writeLogin({ accessToken: 'access-1', refreshToken: 'refresh-1' });
  const tokens = await startTokenServer();
  const { server, client } = await loginHome();
  const stopOwner = await ownerSession('owner', tokens.url);
  try {
    await withEnv({ TOKEN_SERVER_URL: tokens.url }, async () => {
      // The ask dispatch makes before it claims an attempt for a build machine: the login is lent.
      await client.checkHome(lentHome, { remote: true, account: ACCOUNT });
      const running = remoteSession(client, { TAG: 'remote' });
      await until(() => tokens.signals['remote-started'], "the build machine's session to borrow the login");
      assert.equal(server.activeLease(ACCOUNT), null, "the build machine's session holds no refresh lease while the owner's session reads the home");
      const remote = await running;
      assert.equal(remote.code, 0, `the build machine's session started and kept working: ${remote.output.slice(-1500)}`);
      assert.deepEqual(JSON.parse(tokens.signals['remote-started']!), { accessToken: 'access-1', refreshToken: null }, 'the copy lent to the build machine holds the access token and no refresh token');
      assert.equal(tokens.signals['remote-done'], 'access-2', "the build machine's session read the access token the owner's session refreshed");
      assert.equal(tokens.signals['owner-done'], 'access-2', "the owner's session stayed signed in after it refreshed the login");
      assert.deepEqual(tokens.stats(), { revoked: false, refreshers: ['owner'] }, "only the owner's session refreshed: no refresh token was ever reused");
      assert.deepEqual(await storedLogin(), { accessToken: 'access-2', refreshToken: 'refresh-2' }, "the login home holds the newest login, written by the owner's session");
      assert.equal(server.activeLease(ACCOUNT), null, 'the ended session left no lease');
    });
  } finally { await stopOwner(); await server.close(); await tokens.close(); }
});

test(`${proof} — AC-2: no borrow answered while the owner's session reads the home carries a refresh token or a lease, from either host, first or again, and the refresh token returns once that session ends`, { timeout: 60_000 }, async () => {
  await writeLogin({ accessToken: 'access-1', refreshToken: 'refresh-1' });
  const { server, client } = await loginHome();
  // A session on another host borrowed the account before the owner's own started, and holds its refresh lease.
  const holder = await client.lend({ account: ACCOUNT, home: lentHome, sessionId: 'holder', holder: 'factory-a', remote: true });
  assert.equal(holder.canRefresh, true, 'the session on another host holds the refresh lease');
  const stopOwner = await ownerSession('hold');
  try {
    type Borrow = Parameters<LoginHomeClient['lend']>[0];
    const borrows: [string, Borrow][] = [
      ['from another host', { account: ACCOUNT, home: lentHome, sessionId: 'remote', holder: 'factory-b', remote: true }],
      ['from this machine', { account: ACCOUNT, home: lentHome, sessionId: 'local', holder: MACHINE }],
      ['again, as tokens alone', { account: ACCOUNT, home: lentHome, sessionId: 'remote', holder: 'factory-b', remote: true, tokens: true }],
      ["the lease holder's again", { account: ACCOUNT, home: lentHome, sessionId: 'holder', holder: 'factory-a', remote: true, tokens: true }],
    ];
    for (const [borrow, request] of borrows) {
      const answer = await client.lend(request), login = lentLogin(answer);
      assert.equal(answer.canRefresh, false, `a borrow ${borrow} is granted no lease`);
      assert.equal(answer.leaseId, null, `a borrow ${borrow} names no lease`);
      assert.equal(login.accessToken, 'access-1', `a borrow ${borrow} carries the access token`);
      assert.equal(login.refreshToken, undefined, `a borrow ${borrow} carries no refresh token`);
      if (request.tokens) assert.deepEqual(Object.keys(answer.files), [join(lentHome, '.credentials.json')], `a borrow ${borrow} carries the token files alone: ${JSON.stringify(Object.keys(answer.files))}`);
    }
    assert.equal(server.activeLease(ACCOUNT)?.sessionId, 'holder', 'the lease stays with its holder');
    assert.deepEqual(await storedLogin(), { accessToken: 'access-1', refreshToken: 'refresh-1' }, 'the login home is as it was');
    // The owner's session ends: the holder's borrow carries the refresh token under its lease again.
    await stopOwner();
    const again = await client.lend({ account: ACCOUNT, home: lentHome, sessionId: 'holder', holder: 'factory-a', remote: true, tokens: true });
    assert.equal(again.canRefresh, true, 'the lease is the holder\'s again');
    assert.equal(lentLogin(again).refreshToken, 'refresh-1', 'its borrow carries the refresh token again');
  } finally { await stopOwner(); await server.close(); }
});

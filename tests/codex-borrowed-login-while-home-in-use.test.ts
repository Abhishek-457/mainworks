// GY-5817: Codex ran one Mainworks session at a time. While one codex session held the account's refresh lease, or a
// codex process (the owner's terminal, a codex app-server daemon) read the login home directly, a further session was
// lent an auth.json without tokens.refresh_token, which Codex cannot parse, so it exited "Not logged in". Each further
// session now borrows through the real `host login-home run`, starts, does its work, and never rotates the home's token.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureLoginHomeTokenFile, sessionsOutsideLease } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'e2e:codex-borrowed-login-while-home-in-use';
const MACHINE = 'lead-a', ACCOUNT = 'codex-a';
const realCli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const idToken = `${b64({ alg: 'none' })}.${b64({ email: 'owner@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'pro', chatgpt_account_id: 'acct-1' } })}.sig`;
const codexOnPath = spawnSync('codex', ['--version'], { encoding: 'utf8' }).status === 0;
let dir: string, bin: string, accountHome: string;

/**
 * A Codex stand-in reading $CODEX_HOME/auth.json as Codex does: a file without tokens.refresh_token fails to
 * deserialize and the session exits Not logged in; a non-empty refresh token is refreshed (rotating it), as Codex
 * refreshes a stale login; then it calls the API with its access token. TAG=hold only holds its login open.
 */
const codexRuntime = `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.env.TAG === 'hold') await new Promise(() => setInterval(() => {}, 1000));
const server = process.env.TOKEN_SERVER_URL, name = process.env.SESSION_NAME;
const post = async (path, body = {}, headers = {}) => (await fetch(server + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ name, ...body }) })).status;
const auth = JSON.parse(readFileSync(join(process.env.CODEX_HOME, 'auth.json'), 'utf8'));
if (typeof auth.tokens?.refresh_token !== 'string') {
  console.error('Error: failed to deserialize CLI auth: invalid credential JSON (missing field \`refresh_token\`)');
  console.error('Not logged in');
  process.exit(1);
}
if (auth.tokens.refresh_token) await post('/refresh', { refreshToken: auth.tokens.refresh_token });
if (await post('/api', {}, { Authorization: 'Bearer ' + auth.tokens.access_token }) !== 200) { console.error('401 Unauthorized'); process.exit(1); }
console.log('work done');
`;

/** OpenAI stand-in: single-use refresh tokens, and the API answers the access tokens it issued. Each refresh names who made it. */
async function startTokenServer() {
  let version = 1, current = 'refresh-real-1';
  const valid = new Set(['access-1']), refreshers: string[] = [], served: string[] = [];
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const send = (status: number) => { res.writeHead(status); res.end(); };
    if (req.url === '/api') { const ok = valid.has(req.headers.authorization?.replace(/^Bearer /, '') ?? ''); if (ok) served.push(body.name); return send(ok ? 200 : 401); }
    refreshers.push(body.name);
    if (body.refreshToken !== current) return send(400);
    version++; current = `refresh-real-${version}`; valid.add(`access-${version}`);
    return send(200);
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, refreshers, served, close: () => new Promise<void>(done => { srv.closeAllConnections?.(); srv.close(() => done()); }) };
}

before(async () => {
  process.env[hostAccountsVariable] ??= await temporaryDirectory('gy-5817-host-accounts');
  dir = await temporaryDirectory('gy-5817-codex-borrowed-login');
  bin = join(dir, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(join(bin, 'codex'), codexRuntime);
  await chmod(join(bin, 'codex'), 0o755);
  accountHome = join(dir, 'homes', ACCOUNT);
  await mkdir(accountHome, { recursive: true, mode: 0o700 });
});

const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve(child.exitCode) : once(child, 'exit').then(([code]) => code as number | null);
const until = async (condition: () => unknown, what: string) => {
  const end = Date.now() + 30_000;
  while (!condition()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(resolve => setTimeout(resolve, 20)); }
};

for (const inUse of ['a codex session holds the refresh lease', 'a codex process reads the login home directly'] as const) {
  test(`${proof} — while ${inUse}, further codex sessions borrowing the account start and run their work, and never rotate the home's refresh token`, { timeout: 120_000 }, async () => {
    const auth = { OPENAI_API_KEY: null, tokens: { id_token: idToken, access_token: 'access-1', refresh_token: 'refresh-real-1', account_id: 'acct-1' }, last_refresh: new Date().toISOString() };
    await writeFile(join(accountHome, 'auth.json'), JSON.stringify(auth), { mode: 0o600 });
    const tokens = await startTokenServer();
    const tokenFile = join(dir, 'login-home.token'), { token } = ensureLoginHomeTokenFile(tokenFile);
    const loginHome = await startLoginHomeServer({ host: MACHINE, token, allowedHomes: [accountHome], home: dir, leaseTtlMs: 60_000 });
    const env = (extra: Record<string, string>) => { const next: NodeJS.ProcessEnv = { ...process.env, TOKEN_SERVER_URL: tokens.url }; delete next.CODEX_HOME; return { ...next, ...extra }; };
    const borrow = (name: string, command: string[], tag: string) => spawn(process.execPath, [realCli, 'host', 'login-home', 'run', '--url', loginHome.url, '--host', MACHINE, '--account', ACCOUNT, '--home', accountHome,
      '--token-file', tokenFile, '--session-id', name, '--holder', MACHINE, '--home-var', 'CODEX_HOME', '--', ...command], { cwd: dir, env: env({ TAG: tag, SESSION_NAME: name }), stdio: ['ignore', 'pipe', 'pipe'] });
    const run = async (name: string, command = [process.execPath, join(bin, 'codex')]) => {
      const child = borrow(name, command, 'work');
      let said = '';
      for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => { said += String(chunk); });
      return { code: await ended(child), said };
    };
    let first: ChildProcess | null = null;
    try {
      if (inUse === 'a codex session holds the refresh lease') {
        first = borrow('first', [process.execPath, join(bin, 'codex')], 'hold');
        await until(() => loginHome.activeLease(ACCOUNT)?.sessionId === 'first', 'the first session to hold the refresh lease');
      } else {
        first = spawn(process.execPath, [join(bin, 'codex')], { env: env({ TAG: 'hold', CODEX_HOME: accountHome }), stdio: 'ignore' });
        await until(() => sessionsOutsideLease(accountHome).length, 'the codex process to read the home');
      }
      for (const name of ['second', 'third']) {
        const { code, said } = await run(name);
        assert.equal(code, 0, `${name} started and ran its work: ${said.slice(-1500)}`);
        assert.doesNotMatch(said, /Not logged in/, `${name} was not refused as signed out`);
        assert.ok(tokens.served.includes(name), `${name} used the account`);
      }
      if (codexOnPath) {
        // The real Codex parses the copy it is lent through the same run.
        const { code, said } = await run('real-codex', ['codex', 'login', 'status']);
        assert.equal(code, 0, `the real codex reads the lent login: ${said.slice(-1500)}`);
        assert.match(said, /Logged in/);
      }
      assert.deepEqual(tokens.refreshers, [], 'no borrowing session refreshed the account');
      assert.equal(JSON.parse(await readFile(join(accountHome, 'auth.json'), 'utf8')).tokens.refresh_token, 'refresh-real-1', 'the home keeps its real refresh token');
      if (inUse === 'a codex session holds the refresh lease') assert.equal(loginHome.activeLease(ACCOUNT)?.sessionId, 'first', 'the lease stays with its holder');
    } finally {
      if (first && first.exitCode === null && first.signalCode === null) first.kill('SIGTERM');
      if (first) await ended(first);
      await loginHome.close(); await tokens.close();
    }
  });
}

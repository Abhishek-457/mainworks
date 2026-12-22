import { legacyPrefix } from '../bin/legacy-names.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { createConnection, createServer, type Socket } from 'node:net';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Principal } from '../src/model.js';
import { loopPanesRegistry } from '../src/model/loop-presence.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { bridgeTerminals } from '../src/master/terminal-bridge.js';
import type { SessionReader } from '../src/master/terminal-session.js';
import { pointServeAtSocket, type ServeStatus } from '../src/tailnet.js';
import { serveXterm } from '../browser-tests/xterm.js';
import { saveMasterState } from '../browser-tests/master-state.js';
import { signInDatabase } from './helpers/sign-in-database.js';
import { localRequest } from './helpers/local-request.js';
import { listen } from './helpers/http-server.js';
import { patchEnv } from './helpers/env.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { createInProcessHerdrStream } from './helpers/master-ux-harness.js';

// GY-5349: a human browser needs no token. On the serve socket only tailscaled reaches, its
// Tailscale-User-Login names the person (the owner is admin, anyone else on the tailnet reads); a
// browser on this machine is the owner. requireBrowserToken in settings turns both off.
// Agent clients send no browser headers, so they still need their own scoped tokens.
// The first test asks the real server over both sockets, the terminal's WebSocket included; the
// last drives a real browser through a stand-in for `tailscale serve`, the built dashboard and a
// real control plane whose Lead pane answers.
const ownerLogin = 'owner@example.com', guestLogin = 'friend@example.com';
const adminToken = `owner-${'x'.repeat(32)}`, loopToken = `loop-${'x'.repeat(32)}`;
const owner: Principal = { id: 'owner-admin', role: 'admin', sessionKind: 'human', displayName: 'Owner' };
const unset = { [`${legacyPrefix}_LOCAL_VIEW_PORT`]: undefined, MAINWORKS_LOCAL_VIEW_PORT: undefined, [`${legacyPrefix}_REQUIRE_BROWSER_TOKEN`]: undefined, MAINWORKS_REQUIRE_BROWSER_TOKEN: undefined };

function socketRequest(socketPath: string, path: string, headers: Record<string, string> = {}, method = 'GET', body?: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const sent = request({ socketPath, path, method, headers: { Host: 'mainworks.tailnet.ts.net', 'Content-Type': 'application/json', ...headers } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }));
    });
    sent.on('error', reject);
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** The status a terminal upgrade gets, which a browser conceals: 101 when the server accepts it. */
const upgradeStatus = (target: { socketPath: string } | { port: number }, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
  const req = request({ ...target, path: '/api/terminal?cols=80&rows=24', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'), 'Sec-WebSocket-Protocol': 'mainworks', ...headers } });
  req.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); });
  req.on('response', res => { res.resume(); resolve(res.statusCode ?? 0); });
  req.on('error', reject);
  req.end();
});

/**
 * One real control plane with its serve socket and the loop's host bridge over an in-process Lead pane
 * (`w1:master`): a terminal the server opens reaches that pane through the bridge, never a herdr on this machine.
 */
async function terminalPlane(label: string) {
  const database = await signInDatabase();
  const engine = new Engine(database.store, 120, 'owner/project');
  engine.gitRunner = null;
  loopPanesRegistry(engine).observe({ configHome: null, session: null, host: 'host-1', running: true, master: 'w1:master' });
  const http = server(engine, [{ ...owner, token: adminToken }, { id: 'loop', role: 'coordinator', token: loopToken }]);
  const upgraded = new Set<Duplex>();
  http.on('upgrade', (_req, socket) => { upgraded.add(socket); socket.on('close', () => upgraded.delete(socket)); });
  const { port, url, close } = await listen(http);
  // Shard TMPDIR can exceed the Unix socket path limit, so the socket sits under /tmp.
  const directory = await temporaryDirectory(label, '/tmp');
  const socketPath = join(directory, 'serve.sock');
  const socket = await http.serveSocket(socketPath);
  const stateFile = join(directory, 'master.json'), logFile = join(directory, 'pane.log');
  await saveMasterState(stateFile, { master: { agentName: 'master', pane: 'w1:master', account: 'lead-account', runtime: 'codex' }, status: 'idle', gap: '' });
  const readSession: SessionReader = async () => {
    const state = JSON.parse(await readFile(stateFile, 'utf8')), master = state.master ?? {};
    return { account: master.account ?? null, runtime: master.runtime ?? null, pane: master.pane ?? null, state: master.pane ? master.status ?? 'idle' : 'absent', since: master.startedAt ?? null };
  };
  const streams = createInProcessHerdrStream(stateFile, () => logFile);
  const stopping = new AbortController();
  await new Promise<void>(done => bridgeTerminals(url, loopToken, stopping.signal, done, readSession, undefined, 20, streams.open));
  assert.equal((await localRequest(url, '/api/owner', { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` }, body: { name: 'Owner', email: ownerLogin } })).status, 200, 'the owner is named');
  return {
    url, port, socketPath, adminToken,
    /** What reached the Lead pane's terminal, as its stream logged it. */
    typed: async () => (await readFile(logFile, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(entry => entry.command?.type === 'terminal.input').map(entry => entry.command.text).join(''),
    close: async () => {
      stopping.abort(); await streams.endAll();
      for (const open of upgraded) open.destroy();
      socket.closeAllConnections(); await new Promise<void>(resolve => socket.close(() => resolve()));
      await close(); await database.close(); await rm(directory, { recursive: true, force: true });
    },
  };
}

/**
 * A stand-in for `tailscale serve` before the real serve socket: one loopback port whose bytes reach the
 * socket, with Tailscale's identity header added to the head of each request a browser makes. Each request
 * closes its connection, so every next request is a head of its own.
 */
async function tailnetFront(socketPath: string, login: string) {
  const live = new Set<Socket>();
  const front = createServer(client => {
    const upstream = createConnection(socketPath);
    live.add(client); live.add(upstream);
    const drop = () => { client.destroy(); upstream.destroy(); };
    client.on('close', drop); upstream.on('close', drop); client.on('error', drop); upstream.on('error', drop);
    let head = Buffer.alloc(0), sent = false;
    client.on('data', chunk => {
      if (sent) return void upstream.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      sent = true;
      const lines = head.subarray(0, end).toString('latin1').split('\r\n').map(line => /^connection: keep-alive/i.test(line) ? 'Connection: close' : line).join('\r\n');
      upstream.write(Buffer.concat([Buffer.from(lines, 'latin1'), Buffer.from(`\r\nTailscale-User-Login: ${login}`), head.subarray(end)]));
    });
    upstream.pipe(client);
  });
  const { url, close } = await listen(front);
  return { url, close: async () => { for (const socket of live) socket.destroy(); await close(); } };
}

test('e2e:tailscale-tokenless-login — tailnet and loopback browsers sign in without a token unless requireBrowserToken is on; agents keep their tokens', async () => {
  const plane = await terminalPlane('tokenless-api');
  const restoreEnv = patchEnv(unset);
  try {
    const browser = { Host: `127.0.0.1:${plane.port}`, Origin: plane.url, 'Sec-Fetch-Site': 'same-origin', Authorization: 'Bearer' };

    // The owner on the tailnet is the owner admin; an invited tailnet user reads.
    const ownerTailnet = await socketRequest(plane.socketPath, '/api/status', { 'Tailscale-User-Login': ownerLogin, 'Sec-Fetch-Site': 'none' });
    assert.equal(ownerTailnet.status, 200, JSON.stringify(ownerTailnet.body));
    assert.deepEqual([ownerTailnet.body.actor.id, ownerTailnet.body.actor.role, ownerTailnet.body.actor.sessionKind], ['owner-admin', 'admin', 'human']);
    const invited = await socketRequest(plane.socketPath, '/api/status', { 'Tailscale-User-Login': guestLogin });
    assert.equal(invited.status, 200, JSON.stringify(invited.body));
    assert.deepEqual([invited.body.actor.id, invited.body.actor.role, invited.body.actor.sessionKind], [guestLogin, 'reader', 'human']);
    // Tailscale's header is trusted on the serve socket alone, and never from a cross-site page.
    assert.equal((await socketRequest(plane.socketPath, '/api/status')).status, 401, 'no login on the serve socket');
    assert.equal((await socketRequest(plane.socketPath, '/api/status', { 'Tailscale-User-Login': ownerLogin, Origin: 'http://evil.example', 'Sec-Fetch-Site': 'cross-site' })).status, 401);
    assert.equal((await localRequest(plane.url, '/api/status', { headers: { Host: 'mainworks.tailnet.ts.net', 'Tailscale-User-Login': ownerLogin } })).status, 401, 'TCP port ignores the header');
    // The owner on the tailnet acts as the owner: a write goes through.
    const ownerWrite = await socketRequest(plane.socketPath, '/api/owner', { 'Tailscale-User-Login': ownerLogin, Origin: 'http://mainworks.tailnet.ts.net', 'Sec-Fetch-Site': 'same-origin' }, 'POST', { name: 'Owner', email: ownerLogin });
    assert.equal(ownerWrite.status, 200, JSON.stringify(ownerWrite.body));
    assert.equal((await socketRequest(plane.socketPath, '/api/owner', { 'Tailscale-User-Login': guestLogin, 'Sec-Fetch-Site': 'same-origin' }, 'POST', { name: 'Friend', email: guestLogin })).status, 403);

    // The Lead's terminal (it shows credentials) opens by the same rule, before any token is asked for. A browser's
    // WebSocket handshake carries Origin and no Sec-Fetch-Site, as Chromium sends it.
    const handshake = { Host: browser.Host, Origin: plane.url }, tailnet = { Host: 'mainworks.tailnet.ts.net', Origin: 'http://mainworks.tailnet.ts.net' };
    assert.equal(await upgradeStatus({ socketPath: plane.socketPath }, { ...tailnet, 'Tailscale-User-Login': ownerLogin }), 101, 'the owner on the tailnet opens the terminal');
    assert.equal(await upgradeStatus({ socketPath: plane.socketPath }, { ...tailnet, 'Tailscale-User-Login': guestLogin }), 403, 'a guest on the tailnet never opens it');
    assert.equal(await upgradeStatus({ port: plane.port }, handshake), 101, 'a browser on this machine opens the terminal');
    assert.equal(await upgradeStatus({ port: plane.port }, { Host: browser.Host }), 403, 'a local client that is no browser never opens it');
    assert.equal(await upgradeStatus({ port: plane.port }, { ...handshake, Origin: 'http://evil.example' }), 401, 'nor does a page from another site');

    // A browser on this machine is the owner admin by default, for reads and writes alike.
    const localStatus = await localRequest(plane.url, '/api/status', { headers: browser });
    assert.equal(localStatus.status, 200, JSON.stringify(localStatus.body));
    assert.deepEqual([localStatus.body.actor.id, localStatus.body.actor.role, localStatus.body.actor.sessionKind], ['owner-admin', 'admin', 'human']);
    assert.equal((await localRequest(plane.url, '/api/owner', { method: 'POST', headers: browser, body: { name: 'Owner', email: ownerLogin } })).status, 200);
    // A cross-site page on this machine gets nothing.
    assert.equal((await localRequest(plane.url, '/api/status', { headers: { ...browser, Origin: 'http://evil.example', 'Sec-Fetch-Site': 'cross-site' } })).status, 401);

    // Agent clients send no browser headers: tokenless they stay at most the local reader and cannot act.
    const agentRead = await localRequest(plane.url, '/api/status');
    assert.deepEqual([agentRead.status, agentRead.body.actor?.role], [200, 'reader']);
    assert.equal((await localRequest(plane.url, '/api/caretaker/reports', { method: 'POST', body: { report: {} } })).status, 401);
    assert.equal((await localRequest(plane.url, '/api/owner', { method: 'POST', body: { name: 'Agent', email: 'agent@example.com' } })).status, 401);
    // Their scoped tokens still work and still name the agent, not the owner.
    const minted = await localRequest(plane.url, '/api/caretaker-identity', { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(minted.status, 200, JSON.stringify(minted.body));
    const caretaker = await localRequest(plane.url, '/api/status', { headers: { ...browser, Authorization: `Bearer ${minted.body.token}` } });
    assert.deepEqual([caretaker.status, caretaker.body.actor.id, caretaker.body.actor.role], [200, 'caretaker', 'caretaker']);
    assert.equal((await localRequest(plane.url, '/api/status', { headers: { ...browser, Authorization: 'Bearer not-a-token' } })).status, 401, 'a wrong token is refused, never the owner');

    // GY-5350: persisted browser-access settings — default off, reader cannot write, owner toggles tokenless auth and invited tailnet logins.
    const defaultAccess = await localRequest(plane.url, '/api/browser-access', { headers: browser });
    assert.deepEqual([defaultAccess.status, defaultAccess.body.requireBrowserToken, defaultAccess.body.invitedTailnetUsers], [200, false, []]);
    assert.equal((await socketRequest(plane.socketPath, '/api/browser-access', { 'Tailscale-User-Login': guestLogin, 'Sec-Fetch-Site': 'same-origin' }, 'POST', { requireBrowserToken: true })).status, 403, 'reader cannot change browser access');
    const invitedOnly = await localRequest(plane.url, '/api/browser-access', { method: 'POST', headers: browser, body: { invitedTailnetUsers: [guestLogin] } });
    assert.deepEqual([invitedOnly.status, invitedOnly.body.invitedTailnetUsers], [200, [guestLogin]]);
    assert.equal((await socketRequest(plane.socketPath, '/api/status', { 'Tailscale-User-Login': guestLogin })).status, 200, 'invited tailnet user still reads');
    assert.equal((await socketRequest(plane.socketPath, '/api/status', { 'Tailscale-User-Login': 'stranger@example.com' })).status, 401, 'uninvited tailnet user is refused');
    assert.equal((await socketRequest(plane.socketPath, '/api/status', { 'Tailscale-User-Login': ownerLogin })).status, 200, 'owner is always allowed');
    const cleared = await localRequest(plane.url, '/api/browser-access', { method: 'POST', headers: browser, body: { invitedTailnetUsers: [] } });
    assert.deepEqual([cleared.status, cleared.body.invitedTailnetUsers], [200, []]);
    assert.equal((await socketRequest(plane.socketPath, '/api/status', { 'Tailscale-User-Login': 'stranger@example.com' })).status, 200, 'clearing invited list restores default tailnet reader');

    const persistedOn = await localRequest(plane.url, '/api/browser-access', { method: 'POST', headers: browser, body: { requireBrowserToken: true } });
    assert.deepEqual([persistedOn.status, persistedOn.body.requireBrowserToken], [200, true]);
    assert.equal((await localRequest(plane.url, '/api/status', { headers: browser })).status, 401, 'persisted requireBrowserToken refuses localhost browser');
    assert.equal((await socketRequest(plane.socketPath, '/api/status', { 'Tailscale-User-Login': ownerLogin })).status, 401, 'persisted requireBrowserToken refuses tailnet owner');
    const persistedOff = await localRequest(plane.url, '/api/browser-access', { method: 'POST', headers: { ...browser, Authorization: `Bearer ${adminToken}` }, body: { requireBrowserToken: false } });
    assert.deepEqual([persistedOff.status, persistedOff.body.requireBrowserToken], [200, false]);
    assert.equal((await localRequest(plane.url, '/api/status', { headers: browser })).status, 200, 'turning requireBrowserToken back off restores tokenless localhost');

    // requireBrowserToken in settings (env override): every tokenless browser request is refused, the terminal's too.
    process.env.MAINWORKS_REQUIRE_BROWSER_TOKEN = 'true';
    assert.equal((await localRequest(plane.url, '/api/status', { headers: browser })).status, 401);
    assert.equal((await socketRequest(plane.socketPath, '/api/status', { 'Tailscale-User-Login': ownerLogin })).status, 401);
    assert.equal((await socketRequest(plane.socketPath, '/api/status', { 'Tailscale-User-Login': guestLogin })).status, 401);
    assert.equal((await localRequest(plane.url, '/api/status', { headers: { ...browser, 'Sec-Fetch-Site': 'none' } })).status, 401, 'a typed address too');
    assert.equal(await upgradeStatus({ port: plane.port }, handshake), 401, 'the tokenless terminal too');
    assert.equal(await upgradeStatus({ socketPath: plane.socketPath }, { ...tailnet, 'Tailscale-User-Login': ownerLogin }), 401, 'on the tailnet too');
    const headerless = await localRequest(plane.url, '/api/status');
    assert.deepEqual([headerless.status, headerless.body.actor?.role], [200, 'reader'], 'a local agent read is unchanged');
    const withToken = await localRequest(plane.url, '/api/status', { headers: { ...browser, Authorization: `Bearer ${adminToken}` } });
    assert.deepEqual([withToken.status, withToken.body.actor.role], [200, 'admin']);
    assert.equal(await upgradeStatus({ port: plane.port }, { ...handshake, 'Sec-WebSocket-Protocol': `mainworks, ${adminToken}` }), 101, 'a token still opens the terminal');
  } finally {
    restoreEnv();
    await plane.close();
  }
});

test('e2e:tailscale-tokenless-login — upgrade points the tailnet mapping at the serve socket, once, and leaves other ports alone', async () => {
  const socket = '/install/compose/serve/serve.sock';
  const status: ServeStatus = { TCP: { '4310': {}, '8080': {} }, Web: {
    'host.tailnet.ts.net:4310': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4310' } } },
    'host.tailnet.ts.net:8080': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } },
  } };
  const calls: string[][] = [];
  // A stand-in tailscale CLI that applies serve commands to its status, as tailscaled does.
  const tailscale = async (args: string[]) => {
    calls.push(args);
    if (args[1] === 'status') return JSON.stringify(status);
    const port = args[2].replace(/^--https?=/, '');
    status.Web![`host.tailnet.ts.net:${port}`] = { Handlers: { '/': { Proxy: args[3] } } };
    return '';
  };
  assert.match(await pointServeAtSocket('4310', socket, tailscale) ?? '', /serve socket \(port 4310\)/);
  assert.deepEqual(calls[1], ['serve', '--bg', '--http=4310', `unix:${socket}`]);
  assert.equal(status.Web!['host.tailnet.ts.net:8080'].Handlers!['/'].Proxy, 'http://127.0.0.1:8080', 'another app keeps its mapping');
  // A second upgrade finds it already on the socket and changes nothing.
  assert.equal(await pointServeAtSocket('4310', socket, tailscale), null);
  assert.equal(calls.length, 3);
  // A refused serve says what to run.
  status.Web!['host.tailnet.ts.net:4310'] = { Handlers: { '/': { Proxy: 'http://127.0.0.1:4310' } } };
  const refused = await pointServeAtSocket('4310', socket, async args => { if (args[1] === 'status') return JSON.stringify(status); throw Object.assign(new Error('x'), { stderr: 'Access denied: serve config denied' }); });
  assert.match(refused ?? '', /did not finish \(Access denied: serve config denied\)/);
});

test('e2e:tailscale-tokenless-login — in a real browser with no token the owner opens the dashboard and types into the Lead terminal at 1280 and 390 px, on this machine and on the tailnet, with nothing to sign in to or out of; a tailnet guest reads and is offered Sign in; requireBrowserToken shows the sign-in form', async () => {
  await ensureDashboardBuilt(process.cwd());
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const plane = await terminalPlane('tokenless-browser');
  const ownerFront = await tailnetFront(plane.socketPath, ownerLogin), guestFront = await tailnetFront(plane.socketPath, guestLogin), strangerFront = await tailnetFront(plane.socketPath, 'stranger@example.com');
  const restoreEnv = patchEnv(unset);
  const browser = await chromium.launch();
  try {
    /** A browser with no stored token, WIDTH px wide, opens ADDRESS, xterm.js served from the pinned package. */
    const open = async (address: string, hash = '#master/live', width = 1280) => {
      const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 } });
      await serveXterm(context);
      const page = await context.newPage();
      // GY-5350: watch the DOM from before first paint so any flash of the token login splash is caught.
      await page.addInitScript(() => {
        const seen: string[] = [];
        (window as any).__sawLoginSplash = seen;
        const check = () => {
          const text = document.body?.textContent ?? '';
          for (const phrase of ['Keep the work', 'Use another token']) {
            if (text.includes(phrase) && !seen.includes(phrase)) seen.push(phrase);
          }
        };
        const observer = new MutationObserver(check);
        observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      });
      await page.goto(`${address}/${hash}`);
      return { context, page };
    };
    const lead = (page: Page) => page.getByRole('heading', { name: 'Lead', exact: true }).waitFor({ state: 'visible', timeout: 20_000 });
    const type = async (page: Page, text: string) => {
      await page.locator('.terminal-host').click({ timeout: 10_000 });
      await page.keyboard.type(text);
      for (let wait = 0; wait < 100 && !(await plane.typed()).includes(text); wait++) await new Promise(done => setTimeout(done, 50));
      assert.ok((await plane.typed()).includes(text), `"${text}" reaches the Lead pane: ${await plane.typed()}`);
    };
    const panel = (page: Page) => page.locator('.account-menu-panel');
    /** Opens the account menu and reads who it says this browser is. */
    const account = async (page: Page) => {
      const menu = page.locator('details.account-menu');
      if (await menu.getAttribute('open') === null) await menu.locator('summary').click();
      await panel(page).locator('.signed-in').waitFor();
      return (await panel(page).locator('.signed-in').textContent())!;
    };
    const sessionButtons = (page: Page, scope = panel(page)) => scope.getByRole('button', { name: /^Sign (in|out)$/ });
    const themeRow = (page: Page) => page.locator('details.settings-row[data-setting="look"]');

    // On this machine the browser is the owner, at 1280 px and on a phone: the Lead page's terminal takes its
    // typing, nothing overflows, and nothing asks for a sign-in or offers a sign-out.
    const locals: { context: BrowserContext; page: Page }[] = [];
    for (const width of [1280, 390]) {
      const { context, page } = await open(plane.url, '#master/live', width);
      await lead(page);
      assert.deepEqual(await page.evaluate(() => (window as any).__sawLoginSplash), [], `no login splash ever rendered on localhost at ${width} px`);
      await page.locator('.live-terminal[data-terminal="control"]').waitFor({ timeout: 20_000 });
      assert.equal(await page.getByText('Sign in to see the terminal.').count(), 0, 'no false refusal on the Lead page');
      await type(page, `typed on this machine at ${width} px with no token`);
      assert.match(await account(page), /Owner$/, 'the account menu names the owner');
      assert.equal(await sessionButtons(page).count(), 0, 'and offers nothing to sign in to or out of');
      await page.evaluate(() => { location.hash = '#look'; });
      await themeRow(page).locator('.settings-body').waitFor({ timeout: 10_000 });
      assert.equal(await themeRow(page).getByRole('button', { name: /^Switch theme/ }).count(), 1, 'Settings keeps the theme switch');
      assert.equal(await sessionButtons(page, themeRow(page)).count(), 0, 'and offers nothing to sign in to or out of');
      assert.ok(await page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth), `no horizontal scroll at ${width} px, the account menu open`);
      locals.push({ context, page });
    }
    // A fault the wide tab's browser sees still reaches the Caretaker (GY-5269).
    const wide = locals[0]!.page;
    const reported = wide.waitForResponse(response => new URL(response.url()).pathname === '/api/caretaker/faults' && response.request().method() === 'POST', { timeout: 10_000 });
    await wide.evaluate(() => { setTimeout(() => { throw new Error('tokenless crash'); }, 0); });
    assert.equal((await reported).status(), 200, 'a tokenless owner\'s fault report is taken');

    // On the tailnet, behind `tailscale serve`: the owner's Tailscale login is the owner.
    const away = await open(ownerFront.url);
    await lead(away.page);
    assert.deepEqual(await away.page.evaluate(() => (window as any).__sawLoginSplash), [], 'no login splash ever rendered on tailnet');
    await away.page.locator('.live-terminal[data-terminal="control"]').waitFor({ timeout: 20_000 });
    assert.equal(await away.page.getByText('Sign in to see the terminal.').count(), 0, 'no false refusal on the tailnet');
    await type(away.page, 'typed on the tailnet with no token');
    assert.match(await account(away.page), /Owner$/);
    assert.equal(await sessionButtons(away.page).count(), 0);
    await away.context.close();

    // A guest on the tailnet reads: no terminal, nothing to steer, and Sign in for a token.
    const guest = await open(guestFront.url);
    await lead(guest.page);
    await guest.page.locator('.live-terminal[data-terminal="refused"]').waitFor({ timeout: 20_000 });
    assert.match((await guest.page.locator('.live-terminal .terminal-info').textContent())!, /Not available: sign in/, 'the terminal says a guest signs in for it');
    assert.equal(await guest.page.locator('button.delegate-goal').isDisabled(), true, 'a guest delegates nothing');
    assert.match(await account(guest.page), /Viewer$/, 'the account menu names the viewer');
    assert.equal(await sessionButtons(guest.page).count(), 1);
    assert.equal(await sessionButtons(guest.page).innerText(), 'Sign in');
    await guest.page.evaluate(() => { location.hash = '#look'; });
    await themeRow(guest.page).locator('.settings-body').waitFor({ timeout: 10_000 });
    assert.equal(await sessionButtons(guest.page, themeRow(guest.page)).innerText(), 'Sign in', 'Settings offers it too');
    // Signing in with a token gives a session, and that session signs out. (The page stays on Settings.)
    await sessionButtons(guest.page, themeRow(guest.page)).click();
    await guest.page.getByLabel('Access token').fill(plane.adminToken);
    await guest.page.getByRole('button', { name: 'Open control plane' }).click();
    await guest.page.locator('header.main-top-bar').waitFor({ state: 'visible', timeout: 20_000 });
    assert.match(await account(guest.page), /Owner$/);
    assert.equal(await sessionButtons(guest.page).innerText(), 'Sign out');
    await sessionButtons(guest.page).click();
    await guest.page.getByLabel('Access token').waitFor({ state: 'visible', timeout: 10_000 });
    await guest.context.close();

    // requireBrowserToken in settings (env override): each of the owner's open tabs is asked to sign in at its next read, and a
    // browser with no token gets the sign-in form at once, here and on the tailnet.
    process.env.MAINWORKS_REQUIRE_BROWSER_TOKEN = 'true';
    for (const { context, page } of locals) {
      await page.getByLabel('Access token').waitFor({ state: 'visible', timeout: 20_000 });
      await page.getByRole('alert').filter({ hasText: 'Sign in to do that.' }).waitFor({ timeout: 10_000 });
      assert.equal(await page.locator('header.main-top-bar').count(), 0, 'the open tab leaves the dashboard');
      await context.close();
    }
    for (const address of [plane.url, ownerFront.url]) {
      const { context, page } = await open(address, '');
      await page.getByLabel('Access token').waitFor({ state: 'visible', timeout: 20_000 });
      assert.equal(await page.locator('.main-top-bar').count(), 0, `no dashboard without a token at ${address}`);
      await context.close();
    }
    delete process.env.MAINWORKS_REQUIRE_BROWSER_TOKEN;

    // GY-5350: in Settings › More › Access for people, inviting a tailnet user restricts uninvited logins to the token form; removing them restores default access.
    const settingsOwner = await open(plane.url, '#access');
    const accessRow = settingsOwner.page.locator('details.settings-row[data-setting="access"]');
    const requireToggle = accessRow.getByLabel('Require browser token');
    await requireToggle.waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await requireToggle.isChecked(), false, 'Require browser token defaults to off');
    await accessRow.getByLabel('Tailnet login').fill(guestLogin);
    await accessRow.getByRole('button', { name: 'Add' }).click();
    await accessRow.locator('[data-invited-tailnet-users] li', { hasText: guestLogin }).waitFor({ state: 'visible', timeout: 10_000 });
    const uninvited = await open(strangerFront.url, '');
    await uninvited.page.getByLabel('Access token').waitFor({ state: 'visible', timeout: 20_000 });
    await uninvited.context.close();
    await accessRow.locator('[data-invited-tailnet-users] li', { hasText: guestLogin }).getByRole('button', { name: 'Remove' }).click();
    await accessRow.getByText('Anyone on your tailnet can view.').waitFor({ state: 'visible', timeout: 10_000 });

    // GY-5350: turning on 'Require browser token' in Settings causes a fresh browser session to see the token sign-in form and sign in with a token; turning it back off restores tokenless opening.
    await requireToggle.check();
    await accessRow.getByText('Every browser must sign in with a token.').waitFor({ state: 'visible', timeout: 10_000 });
    const fresh = await open(plane.url, '#access');
    await fresh.page.getByLabel('Access token').waitFor({ state: 'visible', timeout: 20_000 });
    await fresh.page.getByLabel('Access token').fill(plane.adminToken);
    await fresh.page.getByRole('button', { name: 'Open control plane' }).click();
    await fresh.page.locator('header.main-top-bar').waitFor({ state: 'visible', timeout: 20_000 });
    const freshToggle = fresh.page.locator('details.settings-row[data-setting="access"]').getByLabel('Require browser token');
    await freshToggle.waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await freshToggle.isChecked(), true, 'Require browser token stays on');
    await freshToggle.uncheck();
    await fresh.page.locator('details.settings-row[data-setting="access"]').getByText('Off by default.').waitFor({ state: 'visible', timeout: 10_000 });
    await fresh.context.close();
    await settingsOwner.context.close();

    const restored = await open(plane.url, '#master/live');
    await lead(restored.page);
    assert.deepEqual(await restored.page.evaluate(() => (window as any).__sawLoginSplash), [], 'no login splash after turning Require browser token back off');
    await restored.context.close();
  } finally {
    await browser.close();
    await ownerFront.close(); await guestFront.close(); await strangerFront.close();
    restoreEnv();
    await plane.close();
  }
});

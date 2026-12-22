import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Store } from '../src/store.js';
import { peerCommand, peerRetry } from '../src/cli/master/peers.js';
import type { MasterSession } from '../src/cli/master/session.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import type { Principal } from '../src/model.js';

// GY-5164: a Lead's message to a peer install survives the peer's server restarting mid-request.
// Two real control planes on their own temporary Postgres databases. The peer's server is served
// through a front that can drop a request's connection after the peer has handled it (the response
// is lost: UND_ERR_SOCKET), stop listening, and listen again on the same port.
const cli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const token = (principal: Principal) => `${principal.id}-token-${'x'.repeat(32)}`;
const closers: (() => Promise<void>)[] = [];
after(async () => { for (const close of closers.reverse()) await close(); });

async function controlPlane(name: string, peer: string) {
  const coordinator: Principal = { id: `${name}-master`, role: 'coordinator' };
  const reporter: Principal = { id: peer, role: 'reporter' };
  const store: Store = await withDatabase(`peer_restart_${name.replace(/\W/g, '_')}`); await store.init();
  const app = server(new Engine(store, 120, `owner/${name}`), [coordinator, reporter].map(principal => ({ ...principal, token: token(principal) })));
  const handle = app.listeners('request')[0] as (req: IncomingMessage, res: ServerResponse) => void;
  // Requests the front saw, and a hook that may drop one after the control plane answered it.
  const seen: string[] = [];
  let drop: ((req: IncomingMessage) => boolean) | undefined;
  const front = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (drop?.(req)) {
      drop = undefined;
      // The control plane stores it; the server goes down before the response leaves.
      res.writeHead = (() => res) as never;
      res.end = (() => { req.socket.destroy(); return res; }) as never;
    }
    handle(req, res);
  });
  let { port, url, close } = await listen(front);
  let down = false;
  const stop = async () => { if (down) return; down = true; await close(); };
  const start = async () => { if (!down) return; down = false; ({ close } = await listen(front, port)); };
  closers.push(async () => { await stop(); await store.close(); });
  const stored = async () => Number((await store.pool.query(`SELECT count(*) FROM events WHERE kind LIKE 'master.%'`)).rows[0].count);
  const messages = async () => (await apiOk(url, token(coordinator), 'master/messages')).messages as { from: string; text: string }[];
  return { name, url, coordinator, peerToken: token(reporter), seen, stored, messages, stop, start, dropNext: (match: (req: IncomingMessage) => boolean) => { drop = match; } };
}

/** Install A's coordinator checkout, its Master driving the real `master peer` and `master send` commands against its own control plane. */
async function master(plane: Awaited<ReturnType<typeof controlPlane>>) {
  await mkdir(join(process.cwd(), '.mainworks'), { recursive: true });
  const scratch = await temporaryDirectory(`peer-restart-${plane.name}`, join(process.cwd(), '.mainworks'));
  const root = await temporaryDirectory('coordinator', scratch);
  (await gitRepo({ root, files: { 'README.md': 'Fixture.\n' } })).git('remote', 'add', 'origin', `https://github.com/owner/${plane.name}.git`);
  await setupMaster(root, { url: plane.url, token: token(plane.coordinator), cliPath: cli, credentialDirectory: await temporaryDirectory('credentials', scratch), run: { worktreeRoot: await temporaryDirectory('checkouts', scratch) } });
  const api = (path: string, body?: unknown, key?: string) => apiOk(plane.url, token(plane.coordinator), path, { body, key });
  const run = async (id: 'peer' | 'send', ...args: string[]) => {
    const printed: any[] = [];
    await peerCommand({ id, args, print: (value: unknown) => printed.push(value), root, master: await loadMasterConfig(root), masterApi: (path: string) => api(path), masterMutation: (path: string, data: unknown, key?: string) => api(path, data, key) } as unknown as MasterSession);
    return printed[0];
  };
  return { run, scratch };
}

test('e2e:peer-send-survives-restart — a send whose peer restarts mid-request stores one message; a peer down past the retry window fails naming it and the last error; a refusal fails at once', async () => {
  const a = await controlPlane('install-a', 'install-b'), b = await controlPlane('install-b', 'install-a');
  const lead = await master(a);
  const tokenFile = join(lead.scratch, 'install-b.token');
  await writeFile(tokenFile, b.peerToken, { mode: 0o600 });
  await lead.run('peer', 'add', 'install-b', b.url, '--token-file', tokenFile);

  // B handles the send, its server drops the connection before answering and is back 5 s later.
  b.dropNext(req => req.method === 'POST' && req.url === '/api/master/messages');
  const tries = b.seen.length;
  let restarted: Promise<void> | undefined;
  const watcher = setInterval(() => {
    if (restarted || b.seen.length === tries) return;
    restarted = (async () => { await new Promise(resolve => setTimeout(resolve, 50)); await b.stop(); await new Promise(resolve => setTimeout(resolve, 5_000)); await b.start(); })();
  }, 10);
  const text = 'Fault on install-a: the trial image lacks Go 1.23.';
  try {
    const sent = await lead.run('send', 'install-b', ...text.split(' '));
    assert.equal(sent.sent, 'install-b');
  } finally { clearInterval(watcher); await restarted; }
  assert.ok(b.seen.filter(line => line === 'POST /api/master/messages').length >= 2, `the send was retried: ${JSON.stringify(b.seen)}`);
  assert.deepEqual((await b.messages()).filter(message => message.text === text).map(message => message.from), ['install-a'], 'exactly one copy is stored on the peer');
  assert.equal((await a.messages()).filter(message => message.text === text).length, 1, 'and one record of it on the sender');

  // B down for longer than the retry window: the send fails with one line naming B and the last error.
  peerRetry.windowMs = 3_000; peerRetry.pauseMs = 500;
  await b.stop();
  const before = { a: await a.stored(), b: await b.stored() };
  let started = Date.now();
  await assert.rejects(lead.run('send', 'install-b', 'Are', 'you', 'there?'), (error: Error) => {
    assert.match(error.message, /^Peer install-b at http:\/\/127\.0\.0\.1:\d+ is unreachable after \d+ tries over 3 s \(last error ECONNREFUSED\)/);
    assert.doesNotMatch(error.message, /\n/);
    return true;
  });
  assert.ok(Date.now() - started >= 2_500, `it kept trying through the window: failed in ${Date.now() - started} ms`);
  assert.deepEqual({ a: await a.stored(), b: await b.stored() }, before);

  // A 4xx refusal fails at once, on its one request.
  peerRetry.windowMs = 60_000; peerRetry.pauseMs = 2_000;
  await b.start();
  await writeFile(tokenFile, `wrong-token-${'y'.repeat(32)}`, { mode: 0o600 });
  const asked = b.seen.length;
  started = Date.now();
  await assert.rejects(lead.run('send', 'install-b', 'Hello?'), /Peer install-b refused it \(401\)/);
  assert.ok(Date.now() - started < 2_000, `the refusal failed in ${Date.now() - started} ms`);
  assert.equal(b.seen.length - asked, 1, JSON.stringify(b.seen.slice(asked)));
});

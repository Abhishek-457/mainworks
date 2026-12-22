import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { request, type Server } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { servedInstall } from './helpers/served-install.js';
import { startPostgres } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { api } from './helpers/api.js';
import { tailnetShare } from '../src/up.js';

// GY-4551: an install is reached only locally or on its owner's tailnet. No public link (Tailscale
// Funnel), no invites and no teammate roster: their routes, commands and dashboard controls are
// gone, while the owner's sign-in and every agent principal work as before.

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'mainworks.mjs');
const reader = 'test-reader-reached-on-tailnet-0123456789';
/** GY-4733: each CLI check exits within this (0.3 s on an idle machine) or fails as that check. */
const cliExitBoundMs = 60_000;

/** Every source file under DIR, recursively. */
async function sources(dir: string): Promise<string[]> {
  const entries = await readdir(join(root, dir), { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? sources(join(dir, entry.name)) : [join(dir, entry.name)]))).flat();
}

/** One GET over the install's serve socket, as `tailscale serve` proxies the tailnet to it: its status and JSON body. */
const overSocket = (socketPath: string, path: string, headers: Record<string, string>) => new Promise<{ status: number; body: any }>((resolve, reject) => {
  const req = request({ socketPath, path, headers: { Host: 'yard.tail-test.ts.net:4310', ...headers } }, res => {
    const chunks: Buffer[] = [];
    res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }));
  });
  req.on('error', reject);
  req.end();
});

test('e2e:install-reached-only-on-its-tailnet — no public link, invite or teammate route, command or control remains; up serves tailnet-only; the owner and agent principals sign in as before', async () => {
  const started = Date.now();
  const phase = (name: string) => process.stderr.write(`[tailnet-phase +${Date.now() - started}ms ${new Date().toISOString()}] ${name}\n`);
  phase('served-install:start');
  // Own the database lifetime: sibling teardown must not terminate this step's connections (GY-4744).
  // GY-4733: this step's own Postgres, started and stopped by the test itself, so no shared cluster's teardown can end it.
  // The server's own lines join the step's output: a trial then shows what the server did, not only what the store saw.
  const cluster = await startPostgres(undefined, undefined, undefined, line => process.stderr.write(`[postgres] ${line}`));
  const closing: { install?: Awaited<ReturnType<typeof servedInstall>>; socket?: Server } = {};
  try {
    const install = await servedInstall('reached_on_tailnet', { cluster: cluster.url, principals: [{ id: 'viewer', role: 'reader', sessionKind: 'human', token: reader }] });
    closing.install = install;
    phase('served-install:ready');
    phase('fixture:start');
    // Shard TMPDIR can exceed Unix socket path limits; keep this socket fixture's path short.
    const directory = await temporaryDirectory('reached-on-tailnet', '/tmp');
    const socket = await install.http.serveSocket(join(directory, 'serve.sock'));
    closing.socket = socket;
    phase('fixture:ready');

    const as = (token: string, path: string, body?: unknown) => api(install.base, token, path, { body });

    // AC-1, AC-2: the public link, invite and teammate routes are gone, for the owner too.
    phase('routes-and-socket:start');
    for (const [path, body] of [['team-access', undefined], ['team-access/public-link', undefined], ['team-access/public-link', { on: true }], ['team-access/host', undefined],
      ['invites', { name: 'ana@example.com', role: 'viewer', days: 7 }], ['invites/ana%40example.com/revoke', {}]] as const)
      assert.equal((await as(install.operator, path, body)).status, 404, `${path} is not served`);
    // Status carries no public-link line, and Home's incidents none of that kind.
    const status = (await as(install.operator, 'status')).body;
    assert.equal('publicLink' in status, false, 'status has no public link');

    // GY-5349: the tailnet reaches the install through Tailscale's own login, so nobody needs a token there:
    // anyone else on the tailnet reads, a request with no login is nobody, and the owner's token still works.
    const guest = await overSocket(join(directory, 'serve.sock'), '/api/status', { 'Tailscale-User-Login': 'ana@example.com' });
    assert.deepEqual([guest.status, guest.body.actor?.role], [200, 'reader'], 'a Tailscale login reads over the tailnet with no token');
    assert.equal((await overSocket(join(directory, 'serve.sock'), '/api/status', {})).status, 401, 'a request with no Tailscale login admits no one');
    assert.equal((await overSocket(join(directory, 'serve.sock'), '/api/status', { Authorization: `Bearer ${install.operator}` })).status, 200, 'the owner reaches the install over the tailnet');
    phase('routes-and-socket:done');

    // AC-1: up shares the install with tailscale serve on its own port, never Funnel, and no source runs Funnel.
    assert.deepEqual(tailnetShare('http://127.0.0.1:4310', { dnsName: 'yard.tail-test.ts.net.', ip: '100.64.0.7' })?.command, ['tailscale', 'serve', '--bg', '--http=4310', 'http://127.0.0.1:4310']);
    // GY-4733: the 713 files are read at once, not one awaited read at a time (a thread-pool round trip each).
    phase('source-scan:start');
    const files = [...await sources('src'), ...await sources('web')];
    const texts = await Promise.all(files.map(file => readFile(join(root, file), 'utf8')));
    for (const [file, text] of files.map((file, index) => [file, texts[index]!] as const)) {
      assert.doesNotMatch(text, /'funnel'|tailscale funnel|AllowFunnel/, `${file} never runs Tailscale Funnel`);
      assert.doesNotMatch(text, /team-access|team_members|team_invites|\/api\/invites|'invites'|public-link/, `${file} references no team access, invite or public link`);
    }
    assert.equal((await readdir(join(root, 'web', 'components'))).some(name => /invite|public-link/.test(name)), false, 'no invite or public-link component');
    phase('source-scan:done');

    // AC-1, AC-2: the CLI has no invite, team-access or public-link command.
    // Run the 4 CLI checks concurrently on the in-process compile-cache path, with handover retry off (GY-4733).
    // A check that has not exited by cliExitBoundMs fails as that check, naming itself: never a step that times out with no output.
    const env = { ...process.env, NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? join(directory, 'compile-cache'), MAINWORKS_RELEASE_HANDOVER_MS: '0', MAINWORKS_URL: install.base, MAINWORKS_TOKEN: install.operator };
    const run = async (args: string[]) => {
      const label = `cli:${args.join(' ')}`;
      phase(`${label}:start`);
      try { return await promisify(execFile)(process.execPath, [cli, ...args], { cwd: directory, env, timeout: cliExitBoundMs, killSignal: 'SIGKILL' }); }
      finally { phase(`${label}:done`); }
    };
    const [failedChecks, help] = await Promise.all([
      Promise.all(([['invite', 'ana@example.com', '--role', 'viewer'], ['team-access', 'status'], ['lead', 'public-link', 'off']] as const).map(async args => ({
        args,
        failed: await run([...args]).then(() => null, (error: { code: number; stderr: string; killed?: boolean }) => error),
      }))),
      run(['--help']).then(result => result.stdout),
    ]);
    for (const { args, failed } of failedChecks) {
      assert.ok(failed && failed.code !== 0 && !failed.killed, `mainworks ${args.join(' ')} is not a command${failed?.killed ? `: it did not exit within ${cliExitBoundMs / 1000} s` : ''}`);
      assert.doesNotMatch(failed.stderr, /public link|invite link|Teammates/i, `mainworks ${args.join(' ')} prints no sharing output`);
    }
    assert.doesNotMatch(help, /\binvite NAME|team-access|public-link/, 'help lists no sharing command');

    // AC-3: the owner's one-time sign-in link opens a human admin session once; a spent link is refused.
    phase('sign-in-and-principals:start');
    const { code } = (await as(install.operator, 'sign-in-links', {})).body;
    const opened = await as('', 'sign-in', { code });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.deepEqual([opened.body.actor.id, opened.body.actor.role, opened.body.actor.sessionKind], ['operator', 'admin', 'human']);
    assert.equal((await as(opened.body.token, 'status')).body.actor.id, 'operator', 'the owner\'s session reads status');
    assert.equal((await as(opened.body.token, 'typed-input')).status, 200, 'the owner reads what was typed into the Lead');
    const spent = await as('', 'sign-in', { code });
    assert.equal(spent.status, 401);
    assert.match(spent.body.error, /already used or has expired/);

    // AC-3: agent principals mint and authenticate as before; a reader reads, files nothing and never sees the Lead's pane.
    const worker = (await as(install.loop, 'worker-identities', { id: 'worker-1' })).body.token as string;
    assert.equal((await as(worker, 'status')).body.actor.role, 'worker');
    const reporter = (await as(install.loop, 'reporter-identities', { id: 'install-b' })).body.token as string;
    assert.equal((await as(reporter, 'status')).body.actor.role, 'reporter');
    assert.equal((await as(install.loop, 'typed-input')).status, 200, 'the loop\'s coordinator reads typed input');
    assert.equal((await as(reader, 'status')).status, 200, 'a reader reads');
    assert.equal((await as(reader, 'typed-input')).status, 403, 'a reader never sees the Lead\'s pane');
    const filed = await as(reader, 'work', { type: 'chore', priority: 3, title: 'Filed by a reader', why: 'w', simplest: 's', criteria: [{ id: 'AC-1', text: 'x', proofs: ['e2e:smoke'] }] });
    assert.equal(filed.status, 403, `a reader files no work: ${JSON.stringify(filed.body)}`);
    phase('sign-in-and-principals:done');
  } finally {
    phase('teardown:start');
    closing.socket?.closeAllConnections();
    closing.socket?.close();
    try { await closing.install?.close(); } finally { await cluster.stop(); }
    phase('teardown:done');
  }
});

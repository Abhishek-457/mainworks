import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChildRun } from '../src/child-runner.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { borrowedSessionHome, remoteSessionHost } from '../src/remote-session.js';
import { createLoginHomeClient, lendWhole, withBorrowedLogin } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5493 AC-1: no runtime is pinned to the Lead. With the Lead over its cores and a ready compute host with
// free slots, pi and agy Builders are placed on the compute host like claude, codex, opencode and cursor, and a
// pi account's login (auth.json and its custom providers in models.json) is borrowed from the login home into the
// session's own copy, never written into the worktree.

const proof = 'unit:pi-builders-run-on-compute-hosts';
const target = 'gy-compute@worker-east';

const probe = [
  `shim ${hostShimDigest}`, `verbs ${hostShimVerbs.join(' ')}`, 'user 1001 gy-compute',
  'cores 32', 'load 1.00', 'temp-median 50', 'cpu 100 0 100 800 0 0 0 0 0 0', 'runs 0',
].join('\n');

async function computeHost() {
  const root = await temporaryDirectory('pi-builders-hosts');
  const file = join(root, 'hosts.json');
  // No session count named: the host takes Builders only while the Lead is over its cores.
  await writeFile(file, JSON.stringify([{ target, addedAt: '2026-12-01T00:00:00.000Z' }]));
  return file;
}

for (const kind of ['pi', 'agy']) {
  test(`${proof} — a ${kind} Builder goes to the ready compute host whatever the lead host's load`, async () => {
    const file = await computeHost(), considered: string[] = [];
    const run: ChildRun = async command => { assert.equal(command, 'ssh'); return probe; };
    assert.equal(await remoteSessionHost(kind, () => [], run, file, { considered, readinessTtlMs: 0 }), target, considered.join('; '));
    assert.ok(!considered.some(line => line.includes('Lead only')), considered.join('; '));
  });
}

test(`${proof} — a pi account's auth.json and models.json are lent from the login home, never copied into the worktree`, async () => {
  const root = await temporaryDirectory('pi-builders-login');
  const home = join(root, 'pi-d'), worktree = join(root, 'GY-9-1');
  await mkdir(home, { recursive: true }); await mkdir(worktree, { recursive: true });
  const auth = JSON.stringify({ zai: { type: 'api_key', key: 'secret-auth' } });
  const models = JSON.stringify({ providers: { deepinfra: { baseUrl: 'https://api.deepinfra.com/v1/openai', api: 'openai-completions', apiKey: 'secret-models', models: [{ id: 'zai-org/GLM-4.6' }] } } });
  await writeFile(join(home, 'auth.json'), auth, { mode: 0o600 });
  await writeFile(join(home, 'models.json'), models, { mode: 0o600 });
  const server = await startLoginHomeServer({ host: 'build-host', token: 'test-token', allowedHomes: [home] });
  try {
    const client = createLoginHomeClient({ url: server.url, host: 'build-host', token: 'test-token' });
    // The compute host's borrow, as runOnHost makes it.
    const lent = await lendWhole(client, { account: 'pi-d', home, sessionId: 'sess-remote', holder: 'build-host', remote: true });
    const session = borrowedSessionHome(home, lent, { PI_CODING_AGENT_DIR: home });
    const sent = Object.fromEntries(session.entries.map(([path, data]) => [path, Buffer.from(data, 'base64').toString('utf8')]));
    assert.equal(sent[join(session.home, 'auth.json')], auth, 'the compute host receives auth.json');
    assert.equal(sent[join(session.home, 'models.json')], models, 'the compute host receives models.json (pi custom providers)');
    assert.equal(session.env.PI_CODING_AGENT_DIR, session.home, 'pi reads the lent home');
    if (lent.canRefresh && lent.leaseId) await client.release({ account: 'pi-d', leaseId: lent.leaseId });
    // The same borrow for a session that starts on this machine: an in-memory copy, outside the worktree.
    await withBorrowedLogin(client, { account: 'pi-d', home, sessionId: 'sess-local', holder: 'build-host' }, async ({ memoryHome }) => {
      assert.ok(!memoryHome.startsWith(worktree));
      assert.equal(await readFile(join(memoryHome, 'auth.json'), 'utf8'), auth);
      assert.equal(await readFile(join(memoryHome, 'models.json'), 'utf8'), models);
    });
    assert.deepEqual(readdirSync(worktree), [], 'no login file lands in the worktree');
    assert.ok(existsSync(join(home, 'models.json')), 'the login home keeps its own models.json');
  } finally { await server.close(); }
});

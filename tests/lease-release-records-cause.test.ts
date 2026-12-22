import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { readFlow } from '../src/server/flow.js';
import { releasedWithoutCause } from '../src/engine/commands/release.js';
import { unclaimedWithoutReason } from '../src/cli/lease.js';

// GY-5028: 51 attempts in 24 h to 03:00Z on 2026-12-06 showed as "released with no recorded reason":
// a workspace failure kept its message only on the ledger, and `unclaim` sent no cause at all.
let store: Store, engine: Engine;
useTestStore('lease-release-records-cause', {}, ctx => { ({ store, engine } = ctx); });

const exec = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const operator = { id: 'operator', role: 'admin', sessionKind: 'human' } as const;
const worker = { id: 'worker-a', role: 'worker', sessionKind: 'ai' } as const;

async function claimed(title: string) {
  const work = await engine.execute(operator, 'create', null, { title, type: 'chore', priority: 2, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:lease-release-records-cause', 'e2e:create-work-item'] }] }, randomUUID());
  await engine.execute(operator, 'ready', work.id, {}, randomUUID());
  const item = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
  return { item, epoch: item.lease!.epoch };
}

/** The release body the real `unclaim` CLI command posts, captured from a control-plane stub. */
async function unclaimBody(key: string, epoch: number, reason: string[]) {
  const bodies: unknown[] = [];
  const { url, close } = await listen(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'POST') { let text = ''; for await (const chunk of request) text += chunk; bodies.push(JSON.parse(text)); return response.end('{}'); }
    response.end(JSON.stringify(request.url === '/api/status' ? { actor: { id: 'worker-a', role: 'worker' }, now: new Date().toISOString() } : { id: key, key }));
  });
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, MAINWORKS_URL: url, MAINWORKS_TOKEN: 'fixture', MAINWORKS_HOST_ID: 'machine-a' };
    delete env.MAINWORKS_TOKEN_FILE; delete env.MAINWORKS_REQUEST_ID;
    await exec(process.execPath, [launcher, 'unclaim', key, String(epoch), ...reason], { cwd: await temporaryDirectory('unclaim'), env });
  } finally { await close(); }
  assert.equal(bodies.length, 1, 'unclaim posts one release');
  return bodies[0] as { epoch: number; cause?: string };
}

test('unit:lease-release-records-cause — every lease release records a cause: the failure, the CLI reason or a named default, and the flow report shows it', { timeout: 120_000 }, async () => {
  const failed = await claimed('Workspace failure');
  await engine.execute(worker, 'release', failed.item.id, { epoch: failed.epoch, failure: { message: 'fatal: a branch named mainworks/gy-1-1 already exists' } }, randomUUID());

  const stated = await claimed('Stated reason');
  const statedBody = await unclaimBody(stated.item.key, stated.epoch, ['Workspace', 'preparation', 'failed:', 'disk', 'full']);
  assert.deepEqual(statedBody, { epoch: stated.epoch, cause: 'Workspace preparation failed: disk full' });
  await engine.execute(worker, 'release', stated.item.id, statedBody, randomUUID());

  const bare = await claimed('Bare unclaim');
  const bareBody = await unclaimBody(bare.item.key, bare.epoch, []);
  assert.deepEqual(bareBody, { epoch: bare.epoch, cause: unclaimedWithoutReason });
  await engine.execute(worker, 'release', bare.item.id, bareBody, randomUUID());

  const silent = await claimed('Release with no cause');
  await engine.execute(worker, 'release', silent.item.id, { epoch: silent.epoch }, randomUUID());

  const works = await Promise.all([failed, stated, bare, silent].map(async ({ item }) => (await store.workItem(item.id))!));
  assert.deepEqual(works.map(work => work.pipeline!.attempts.at(-1)!.cause), [
    'fatal: a branch named mainworks/gy-1-1 already exists', 'Workspace preparation failed: disk full', unclaimedWithoutReason, releasedWithoutCause,
  ]);

  const endings = (await readFlow(store.pool, works, Date.now() + 1_000))['6h'].endings!;
  assert.deepEqual(endings.map(ending => ending.reason).sort(), [
    'fatal: a branch named mainworks/gy-1-1 already exists', 'Workspace preparation failed: disk full', unclaimedWithoutReason, releasedWithoutCause,
  ].sort());
  assert.ok(endings.every(ending => ending.reason !== 'released with no recorded reason'));
});

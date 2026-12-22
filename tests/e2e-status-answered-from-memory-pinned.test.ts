import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { refreshed } from '../src/server/status-refresh.js';
import type { Store } from '../src/store.js';
import type { Principal } from '../src/model.js';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * GY-5716: e2e:status-answered-from-memory failed on main with 'round 0 tab 4: 123 ms' and 'round 0 tab 2: 113 ms'
 * against 'every status answer takes under 100 ms'. A status answer still read the database twice per request: the
 * merger (reportedLoopMerger) and authentication's configured-principal collision check, each queued on the pool
 * behind the board and work-snapshot reads polled beside it.
 */
const operator: Principal = { id: 'operator', role: 'admin' };
const token = `operator-${'t'.repeat(32)}`;
let store: Store, url: string;
patchEnv({ MAINWORKS_STATUS_REFRESH: undefined }, { after });
useTestStore('status-memory-pinned', { repository: 'owner/game', credentials: [{ ...operator, token }] }, ctx => { ({ store, url } = ctx); });

test('unit:e2e-status-answered-from-memory-pinned — a status answer from memory, made with a configured credential, reads nothing from the database', async () => {
  // The first read waits for the first computation and checks the credential once.
  await apiOk(url, token, 'status');
  const reads: string[] = [];
  const pools = [store.pool, store.leasePool] as any[];
  const real = pools.map(pool => pool.query);
  pools.forEach((pool, index) => { pool.query = (text: any, ...rest: any[]) => { reads.push(String(typeof text === 'string' ? text : text?.text).replace(/\s+/g, ' ').slice(0, 120)); return real[index].call(pool, text, ...rest); }; });
  try {
    for (let read = 0; read < 3; read++) await apiOk(url, token, 'status');
  } finally {
    pools.forEach((pool, index) => { pool.query = real[index]; });
  }
  assert.deepEqual(reads, [], 'three status reads answered from memory queried the database');
});

/**
 * The case still times the whole answer as its client sees it: with the credential check held 150 ms on every read,
 * the case fails its own 100 ms bound.
 */
const slowAuthentication = `
const { OperatorAgents } = await import(${JSON.stringify(pathToFileURL(join(root, 'src/operator-agent.ts')).href)});
const real = OperatorAgents.prototype.assertConfiguredPrincipalSafe;
OperatorAgents.prototype.assertConfiguredPrincipalSafe = async function (...args) {
  await new Promise(resolve => setTimeout(resolve, 150));
  return real.apply(this, args);
};
`;

test('unit:e2e-status-answered-from-memory-pinned — the case fails its 100 ms bound when every status answer waits 150 ms to authenticate', { timeout: 600_000 }, async () => {
  const dir = await temporaryDirectory('status-memory-slow-auth');
  const seam = join(dir, 'seam.mjs');
  await writeFile(seam, slowAuthentication, 'utf8');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT'));
  const result = await new Promise<{ code: number | null; output: string }>(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(seam).href, '--test', 'tests/status-answered-from-memory.test.ts'],
      { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 420_000 });
    const chunks: string[] = [];
    child.stdout.on('data', chunk => chunks.push(String(chunk)));
    child.stderr.on('data', chunk => chunks.push(String(chunk)));
    child.on('close', code => resolve({ code, output: chunks.join('') }));
  });
  assert.notEqual(result.code, 0, 'the case passed while every status answer waited 150 ms on authentication');
  assert.match(result.output, /every status answer takes under 100 ms/, `the case failed for another reason:\n${result.output.slice(-3000)}`);
});

test('unit:e2e-status-answered-from-memory-pinned — a read right after a slow computation answers the result it has instead of waiting for the next one', async () => {
  const realNow = Date.now;
  let now = Date.now();
  Date.now = () => now;
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let computes = 0;
  // The second computation is still running when the next read arrives, as a status read over a loaded host is.
  const compute = async () => { const count = ++computes; if (count === 1) now += 12_000; else await slow; return count; };
  const key = {};
  const read = refreshed(key, compute, now);
  try {
    const first = await read;
    assert.equal(first.value, 1);
    // The refresher's own timer fires at once after a computation that overran its 5 s cadence, starting the next one.
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(computes, 2);
    const second = await Promise.race([refreshed(key, compute, now), new Promise(resolve => setTimeout(() => resolve(null), 100))]);
    assert.ok(second, 'the read answers from memory instead of waiting for the next computation');
    assert.equal((second as { value: number }).value, 1);
    assert.equal((second as { at: number }).at, first.at, 'the answer is as old as when its computation finished');
  } finally {
    Date.now = realNow;
    release();
  }
});

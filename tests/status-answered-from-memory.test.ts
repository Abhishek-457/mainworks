import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { probeFeatures } from '../web/features.js';
import type { Store } from '../src/store.js';
import type { Principal } from '../src/model.js';

// GY-5660: /api/status is computed in the background and answered from memory; the feature probe reads a count.
const operator: Principal = { id: 'operator', role: 'admin' };
const token = `operator-${'t'.repeat(32)}`;
let store: Store, url: string;

// The suite computes status per read (src/cli/test-isolation.ts); this file proves the refresher production runs.
patchEnv({ MAINWORKS_STATUS_REFRESH: undefined }, { after });

useTestStore('status-answered-from-memory', { repository: 'owner/game', credentials: [{ ...operator, token }] }, ctx => { ({ store, url } = ctx); });

/**
 * GY-5716: the tabs are a client of their own, as a browser is: on a thread beside the server's, never on its event
 * loop, so the client's own fetch and JSON work does not delay the server it is timing. Each read is the client's
 * whole round trip, from sending the request to holding the parsed body.
 */
const tabs = new Worker(`
const { parentPort } = require('node:worker_threads');
parentPort.on('message', async ({ id, url, token, path }) => {
  const started = performance.now();
  try {
    const response = await fetch(url + '/api/' + path, { headers: { Authorization: 'Bearer ' + token } });
    const body = await response.json();
    parentPort.postMessage({ id, status: response.status, body, ms: performance.now() - started });
  } catch (error) { parentPort.postMessage({ id, error: String(error) }); }
});`, { eval: true });
tabs.unref();
after(() => tabs.terminate());
const pending = new Map<number, (reply: any) => void>();
tabs.on('message', reply => { pending.get(reply.id)?.(reply); pending.delete(reply.id); });
let nextRead = 0;
const timed = async (path: string) => {
  const id = ++nextRead;
  const reply = await new Promise<any>(resolve => { pending.set(id, resolve); tabs.postMessage({ id, url, token, path }); });
  assert.equal(reply.status, 200, `${path}: ${reply.error ?? JSON.stringify(reply.body)}`);
  return { body: reply.body, ms: reply.ms as number };
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('e2e:status-answered-from-memory — five tabs polling every 5 s cost one status computation and one fleet read per tick, each answer is fast and says its age, an account change shows within 10 s', async () => {
  let computations = 0, fleets = 0;
  const query = store.pool.query.bind(store.pool), fleet = store.fleet.bind(store);
  (store.pool as any).query = (text: any, ...rest: any[]) => { if (/FROM jobs WHERE error IS NOT NULL/.test(typeof text === 'string' ? text : text?.text ?? '')) computations++; return (query as any)(text, ...rest); };
  (store as any).fleet = () => { fleets++; return fleet(); };
  try {
    // The first read after the server starts waits for the first computation; every later one is answered from memory.
    const first = await timed('status');
    assert.equal(typeof first.body.asOf, 'string');
    assert.ok(first.body.ageSeconds <= 10, `age ${first.body.ageSeconds}`);
    const started = Date.now(), countedFrom = { computations, fleets };
    let requests = 0;
    const slow: string[] = [];
    // AC-2: five tabs, each polling status, the board and the work snapshot every 5 s.
    for (let round = 0; round < 3; round++) {
      if (round) await sleep(5_000);
      await Promise.all(Array.from({ length: 5 }, async (_, tab) => {
        const [status] = await Promise.all([timed('status'), timed('board'), timed('work-snapshot?view=dashboard')]);
        requests++;
        // AC-1: each answer is the last background result, under 100 ms, at most 10 s old, saying its age.
        if (status.ms >= 100) slow.push(`round ${round} tab ${tab}: ${Math.round(status.ms)} ms`);
        assert.ok(status.body.ageSeconds <= 10 && Date.now() - Date.parse(status.body.asOf) <= 10_000, `round ${round} tab ${tab}: ${status.body.asOf}, ${status.body.ageSeconds} s old`);
      }));
    }
    assert.deepEqual(slow, [], 'every status answer takes under 100 ms');
    const ticks = Math.floor((Date.now() - started) / 5_000) + 1;
    const computed = computations - countedFrom.computations, fleetReads = fleets - countedFrom.fleets;
    assert.equal(requests, 15);
    assert.ok(computed <= ticks, `${computed} status computations for ${requests} status reads over ${ticks} ticks`);
    assert.ok(fleetReads <= ticks, `${fleetReads} fleet reads across status, board and work snapshot over ${ticks} ticks`);

    // AC-1: an account change shows in status within 10 s.
    const changed = Date.now();
    await apiOk(url, token, 'agent-registry/runtimes', { body: { runtime: { name: 'aider', description: 'Added after release', launch: { kind: 'aider', args: ['--yes-always'], homeVariable: 'AIDER_HOME', modelFlag: '--model', login: 'AIDER_HOME={home} aider --login', loginFile: 'session.json' } }, reason: 'An account change status must show' } });
    let shown = false;
    while (!shown && Date.now() - changed <= 10_000) { shown = JSON.stringify((await timed('status')).body.fleet).includes('aider'); if (!shown) await sleep(250); }
    assert.ok(shown, 'the registered runtime shows in status within 10 s');
  } finally {
    (store.pool as any).query = query;
    (store as any).fleet = fleet;
  }
});

test('e2e:status-answered-from-memory — the dashboard\'s feature probe reads the test-case count, under 1 KB, never the full list', async () => {
  for (let index = 0; index < 20; index++) {
    const defined = await api(url, token, 'scenarios', { body: { id: `probe-case-${index}`, title: `Probe case ${index}`, purpose: 'A registry worth listing', steps: ['Open'], expected: ['It shows'], environment: 'staging', runner: 'Playwright', testPath: `tests/e2e/probe-${index}.spec.ts` } });
    assert.equal(defined.status, 200, JSON.stringify(defined.body));
  }
  const reads: { path: string; bytes: number }[] = [];
  const read = async (path: string) => {
    const response = await fetch(`${url}/api/${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const text = await response.text();
    reads.push({ path, bytes: Buffer.byteLength(text) });
    if (!response.ok) throw new Error(text);
    return JSON.parse(text);
  };
  const probe = await probeFeatures(read, true, true);
  assert.equal(probe.features.scenarios, true, 'twenty cases mean the Tests page has something to show');
  assert.ok(!reads.some(entry => entry.path === 'scenarios'), `the probe never reads the full list: ${reads.map(entry => entry.path)}`);
  const count = reads.find(entry => entry.path.startsWith('scenarios'));
  assert.ok(count && count.bytes < 1024, `the probe transfers under 1 KB: ${JSON.stringify(count)}`);
  assert.ok(Buffer.byteLength(JSON.stringify(await apiOk(url, token, 'scenarios'))) > 1024, 'the full list it replaced is larger than the probe');
});

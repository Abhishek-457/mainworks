import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import type { Store } from '../src/store.js';
import { caretakerFaultKind, caretakerFaultWindowMs, type CaretakerFault } from '../src/server/routes/caretaker.js';
import type { Principal } from '../src/model.js';

// GY-5269: the dashboard reports its own faults to the control plane through one authenticated route. Each report is
// stored as a caretaker fault keyed by page and kind, and /api/status lists each key once for a day.

const owner: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const viewer: Principal = { id: 'viewer', role: 'reader', sessionKind: 'human' };
const loop: Principal = { id: 'loop', role: 'coordinator', sessionKind: 'ai' };
const credentials = [owner, viewer, loop].map(principal => ({ ...principal, token: `${principal.id}-${'x'.repeat(32)}` }));
const token = (actor: Principal) => credentials.find(entry => entry.id === actor.id)!.token;
let url = '', store: Store;
useTestStore('client-faults', { leaseSeconds: 7200, repository: 'owner/project', credentials, storeOptions: { migrated: true } }, ctx => { url = ctx.url; store = ctx.store; });

const stuck = { route: 'home', kind: 'stuck_loading', detail: 'Loading work…', version: 'c'.repeat(40) };
const faults = async () => ((await apiOk(url, token(owner), 'status')).dashboardFaults) as CaretakerFault[];

test('integration:client-faults — each report is stored as a caretaker fault keyed by page and kind, listed once by status for a day, and refused without a session, by the caretaker, or malformed', async () => {
  // Nothing is listed before a report.
  assert.deepEqual(await faults(), []);

  // A viewer's session reports a stuck line; the owner's session reports the same line a minute later.
  const first = await apiOk(url, token(viewer), 'caretaker/faults', { body: stuck });
  assert.equal(first.faultKey, 'home:stuck_loading');
  assert.deepEqual(await faults(), [{ faultKey: 'home:stuck_loading', route: 'home', kind: 'stuck_loading', detail: 'Loading work…', version: 'c'.repeat(40), count: 1,
    summary: 'Dashboard stuck on “Loading work…” for over 10 s', view: 'home', at: first.at }]);
  await apiOk(url, token(owner), 'caretaker/faults', { body: { ...stuck, detail: 'Loading tests…', version: null } });
  // Another kind on another page.
  await apiOk(url, token(owner), 'caretaker/faults', { body: { route: 'work', kind: 'failed_request', detail: 'GET /api/flow answered 503', version: null } });
  await apiOk(url, token(owner), 'caretaker/faults', { body: { route: 'item', kind: 'error', detail: 'TypeError: x is undefined', version: 'c'.repeat(40) } });
  const listed = await faults();
  assert.deepEqual(listed.map(fault => [fault.faultKey, fault.count, fault.detail, fault.version]), [
    ['item:error', 1, 'TypeError: x is undefined', 'c'.repeat(40)],
    ['work:failed_request', 1, 'GET /api/flow answered 503', null],
    // One entry per page and kind: the newest report's words, and how many sessions reported it.
    ['home:stuck_loading', 2, 'Loading tests…', null],
  ], 'newest first, each page and kind once');
  assert.deepEqual(listed.map(fault => fault.summary), ['Dashboard error: TypeError: x is undefined', 'Dashboard read failed: GET /api/flow answered 503', 'Dashboard stuck on “Loading tests…” for over 10 s']);
  assert.deepEqual(listed.map(fault => fault.view), ['item', 'work', 'home'], 'each fault opens the page that saw it');
  assert.ok(listed.every(fault => Number.isFinite(Date.parse(fault.at))), 'each fault says when it was last seen');

  // The ledger holds every report, each naming who made it.
  const rows = (await store.pool.query(`SELECT actor, payload FROM events WHERE kind = $1 ORDER BY seq`, [caretakerFaultKind])).rows;
  assert.deepEqual(rows.map(row => [row.actor, row.payload.faultKey, row.payload.version]), [
    ['viewer', 'home:stuck_loading', 'c'.repeat(40)], ['owner', 'home:stuck_loading', null], ['owner', 'work:failed_request', null], ['owner', 'item:error', 'c'.repeat(40)],
  ]);

  // A fault no session has seen for a day leaves the list; the ones just reported stay.
  await store.pool.query(`INSERT INTO events(work_id,actor,kind,payload,created_at) VALUES(NULL,'owner',$1,$2, now() - $3::interval)`, [caretakerFaultKind,
    JSON.stringify({ faultKey: 'goals:error', route: 'goals', kind: 'error', detail: 'old crash', version: null }), `${caretakerFaultWindowMs + 60_000} milliseconds`]);
  assert.deepEqual((await faults()).map(fault => fault.faultKey), ['item:error', 'work:failed_request', 'home:stuck_loading'], 'a fault last seen over a day ago is not listed');

  // Without a session the route refuses; the caretaker's identity may not report; a malformed report is refused and stores nothing.
  const anonymous = await fetch(`${url}/api/caretaker/faults`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(stuck) });
  assert.equal(anonymous.status, 401);
  const caretakerToken = (await apiOk(url, token(loop), 'caretaker-identity', { body: {} })).token as string;
  assert.ok(caretakerToken);
  const refused = await api(url, caretakerToken, 'caretaker/faults', { body: stuck });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  for (const body of [{ ...stuck, kind: 'hung' }, { ...stuck, route: '' }, { ...stuck, route: '#GY-1' }, { ...stuck, detail: '' }, { ...stuck, version: 'v1' }, { ...stuck, page: 'home' }]) {
    const malformed = await api(url, token(owner), 'caretaker/faults', { body });
    assert.equal(malformed.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(malformed.body)}`);
  }
  const after = (await store.pool.query(`SELECT count(*)::int AS count FROM events WHERE kind = $1`, [caretakerFaultKind])).rows[0].count;
  assert.equal(after, 5, 'a refused report stores nothing: the four reports and the backdated row are all');
});

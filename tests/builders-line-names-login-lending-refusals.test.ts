import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadWaitDetailOf, loadWaitPhrase } from '../src/remote-session.js';
import { daemonActionFixture } from './helpers/loop-fixture.js';
import { useTestStore } from './helpers/test-store.js';
import { api as callApi } from './helpers/api.js';
import { encodeLoopCheckoutTrust, loopBuildersWaitHeader, loopPresenceHeader } from '../src/model/loop-presence.js';
import { latestLoadWait } from '../src/daemon/cycle-dispatch.js';

// GY-5434: the loop's poll carries the newest Builder load wait's refusals to /api/status over a live control plane, for
// the Overview, and clears it once no launch waits. GY-5572: the Lead's own load no longer refuses a Builder, so the
// dispatch-side refusal lines are gone; this keeps the poll's own contract over recorded waits.

const proof = 'unit:builders-line-names-login-lending-refusals';
const lead = 'build-host';

// A live control plane, as the loop's coordination poll and the owner's status read reach it.
let planeUrl = '';
useTestStore('builders-line-refusals', { credentials: [{ id: 'admin-1', role: 'admin', token: 'admin-1-token' }, { id: 'loop', role: 'coordinator', token: 'loop-token' }] }, ctx => { planeUrl = ctx.url; });

test(`${proof} — the loop's poll carries the newest load wait to /api/status for the Overview, and it clears once no launch waits`, async () => {
  const detail = `claude-a, claude-b: login in use on ${lead}, not lent to build machines; muse-a (muse runs on Lead only); ${lead} load 24 on 24 cores`;
  // The loop's own records: the newest dispatch waiting for load headroom is the one its poll names, never a slot wait or a newer failure.
  const actions = {
    older: daemonActionFixture({ kind: 'dispatch', work: 'GY-7', state: 'waiting', detail: `Dispatch of GY-7 ${loadWaitPhrase}: busy load 8 on 8 cores; ${lead} load 24 on 24 cores`, at: '2030-01-01T11:00:00.000Z' }),
    newer: daemonActionFixture({ kind: 'dispatch', work: 'GY-1', state: 'waiting', detail: `Dispatch of GY-1 ${loadWaitPhrase}: ${detail}`, at: '2030-01-01T12:00:00.000Z' }),
    slot: daemonActionFixture({ kind: 'dispatch', work: 'GY-2', state: 'waiting', detail: 'Dispatch of GY-2 waits for a worker slot (claude-c at its session limit), retried on the first cycle one frees: claude-c is at its session limit (2 of 2 live)', at: '2030-01-01T13:00:00.000Z' }),
    failed: daemonActionFixture({ kind: 'dispatch', work: 'GY-3', state: 'failed', detail: `Dispatch of GY-3 ${loadWaitPhrase}: ${lead} load 24 on 24 cores`, at: '2030-01-01T14:00:00.000Z' }),
  };
  assert.equal(loadWaitDetailOf(latestLoadWait(actions)!.detail), detail);
  assert.equal(latestLoadWait({ slot: actions.slot, failed: actions.failed }), undefined, 'a slot wait or a failed launch is no Builders line');
  // The loop's poll, with the header loop.ts sends, then the owner's status read.
  const poll = async (buildersWait: string) => {
    const response = await fetch(`${planeUrl}/api/work-snapshot?view=coordination`, { headers: { Authorization: 'Bearer loop-token', [loopPresenceHeader]: '20', [loopBuildersWaitHeader]: buildersWait } });
    assert.equal(response.status, 200, `the loop's poll answered ${response.status}`);
  };
  await poll(encodeLoopCheckoutTrust(detail));
  assert.equal((await callApi(planeUrl, 'admin-1-token', 'status')).body.buildersWait, detail, '/api/status serves the Builders line\'s refusals from the loop\'s poll');
  await poll('off');
  assert.equal((await callApi(planeUrl, 'admin-1-token', 'status')).body.buildersWait, null, 'once no launch waits, the Overview has no Builders wait to show');
});

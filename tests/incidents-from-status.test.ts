import { test } from 'node:test';
import assert from 'node:assert/strict';
import { incidentsFromStatus, releaseCheckSince, statusLine, type StatusSnapshot } from '../src/model/incidents.js';
import { dashboardCounts } from '../src/model/dashboard-snapshot.js';
import type { Work } from '../src/model.js';

// GY-3601: this week's faults — a release check wedged 28 hours, accounts wrongly held, both test
// machines offline, finished work not pushed — were invisible on Home. Each timer fires on its own.

const minute = 60_000, hour = 60 * minute, now = Date.parse('2026-11-22T15:00:00.000Z');
const ago = (ms: number) => new Date(now - ms).toISOString();
const item = (n: number, extra: Partial<Work> = {}) => ({ id: `id-${n}`, key: `GY-${n}`, title: `Item ${n}`, stage: 'build', stageEnteredAt: ago(10 * minute), lease: null, dependencies: [], ...extra }) as unknown as Work;
const building = (n: number, ms = 10 * minute) => item(n, { stageEnteredAt: ago(ms), lastAssignment: { owner: 'mainworks-claude-1', epoch: 1, claimedAt: ago(ms) }, lease: { owner: 'mainworks-claude-1', epoch: 1, expiresAt: ago(-hour) } as Work['lease'] });
const mergedAgo = (n: number, ms: number) => item(n, { stage: 'done', delivery: { mergedAt: ago(ms) } as Work['delivery'] });
const account = (name: string, extra: Partial<NonNullable<NonNullable<StatusSnapshot['fleet']>['accounts']>[number]> = {}) =>
  ({ name, enabled: true, eligible: true, quota: 'available' as const, loggedIn: true, smoke: null, held: [], resetsAt: null, roles: [{ role: 'worker' }], ...extra });
const kinds = (status: StatusSnapshot, work: Work[] = []) => incidentsFromStatus(status, work, now).map(incident => incident.kind);

test('unit:incidents-from-status — the release check fires after 30 minutes of trying, not before', () => {
  assert.deepEqual(kinds({ releaseCheck: { since: ago(29 * minute) } }), []);
  const [card] = incidentsFromStatus({ releaseCheck: { since: ago(28 * hour) }, live: { commit: 'a', waiting: ['GY-1', 'GY-2', 'GY-3'] } }, [], now);
  assert.equal(card.kind, 'release-check');
  assert.equal(card.broke, 'The release check has not passed in 28 h.');
  assert.equal(card.impact, '3 finished changes wait to go live.');
  assert.equal(card.action?.label, 'Ask the Lead');
});

test('unit:incidents-from-status — the release check counts from the first merge past the last pass, across runs and holds', () => {
  const gate = (extra: Partial<Parameters<typeof releaseCheckSince>[0] & object>) => ({ verifiedAt: ago(30 * hour), inFlight: null, held: null, ...extra });
  // Nothing running or held: nothing is trying.
  assert.equal(releaseCheckSince(gate({}), [mergedAgo(1, 28 * hour)]), null);
  // The current run started 10 minutes ago, but main has failed to verify since the merge 28 hours ago.
  const since = releaseCheckSince(gate({ inFlight: { startedAt: ago(10 * minute) } }), [mergedAgo(1, 31 * hour), mergedAgo(2, 28 * hour), mergedAgo(3, hour)]);
  assert.equal(since, ago(28 * hour));
  assert.deepEqual(kinds({ releaseCheck: { since } }), ['release-check']);
  // Held on a failure with no run going still counts.
  assert.equal(releaseCheckSince(gate({ held: { at: ago(hour) } }), [mergedAgo(2, 28 * hour)]), ago(28 * hour));
  // A merge that landed during the passing run is bounded by the pass, not by each new run's start.
  assert.equal(releaseCheckSince(gate({ inFlight: { startedAt: ago(5 * minute) } }), [mergedAgo(1, 31 * hour)]), ago(30 * hour));
  // A fresh merge after a pass: the timer starts at that merge, not at the old pass.
  const fresh = releaseCheckSince(gate({ inFlight: { startedAt: ago(5 * minute) } }), [mergedAgo(1, 31 * hour), mergedAgo(2, 10 * minute)]);
  assert.equal(fresh, ago(10 * minute));
  assert.deepEqual(kinds({ releaseCheck: { since: fresh } }), []);
});

test('unit:incidents-from-status — a finished, approved head fires when not pushed in 30 minutes', () => {
  assert.deepEqual(kinds({}, [item(1, { stage: 'merge', stageEnteredAt: ago(20 * minute) })]), []);
  const [card] = incidentsFromStatus({}, [item(1, { stage: 'merge', stageEnteredAt: ago(45 * minute) })], now);
  assert.equal(card.kind, 'not-pushed');
  assert.deepEqual(card.action, { label: 'Open the change', open: 'item', item: 'id-1' });
});

test('unit:incidents-from-status — held accounts fire above a quarter; busy or disabled accounts do not; known resets heal themselves', () => {
  // A fully busy, healthy fleet (at session limit -> eligible: false) and disabled accounts never fire.
  assert.deepEqual(kinds({ fleet: { accounts: [
    account('a', { eligible: false }),
    account('b', { eligible: false }),
    account('c', { enabled: false, eligible: false }),
  ] } }), []);
  // Exactly a quarter held (1 of 4 enabled) does not fire; disabled accounts do not dilute or inflate the denominator.
  assert.deepEqual(kinds({ fleet: { accounts: [account('a', { quota: 'broken' }), account('b'), account('c'), account('d'), account('e', { enabled: false, quota: 'broken' })] } }), []);
  // Above a quarter held (broken, logged out, failed smoke, or held from worker) fires with Open accounts.
  const [broken] = incidentsFromStatus({ fleet: { accounts: [account('a', { quota: 'broken' }), account('b', { loggedIn: false }), account('c'), account('d')] } }, [], now);
  assert.equal(broken.kind, 'accounts');
  assert.equal(broken.broke, '2 of 4 Builder accounts are unavailable (1 failing, 1 signed out), so the team runs slower.');
  assert.equal(broken.action?.label, 'Open accounts');
  assert.deepEqual(kinds({ fleet: { accounts: [account('a', { smoke: { result: 'fail' } }), account('b', { held: [{ role: 'worker' }] }), account('c')] } }), ['accounts']);
  // Exhausted with a known future reset heals itself; an unknown reset window still asks for Open accounts.
  const [healing] = incidentsFromStatus({ fleet: { accounts: [account('a', { quota: 'exhausted', resetsAt: ago(-hour) }), account('b', { quota: 'exhausted', resetsAt: ago(-hour) }), account('c')] } }, [], now);
  assert.equal(healing.action, null);
  assert.match(healing.doing, /Nothing needed/);
  const [unknownReset] = incidentsFromStatus({ fleet: { accounts: [account('a', { quota: 'exhausted', resetsAt: ago(-hour), resetUnknown: true }), account('b', { quota: 'exhausted', resetsAt: ago(-hour) }), account('c')] } }, [], now);
  assert.equal(unknownReset.action?.label, 'Open accounts');
});

test('unit:incidents-from-status — a test machine fires when away over 5 minutes, not when answering, briefly away, or waiting on prepare', () => {
  assert.deepEqual(kinds({ hosts: [
    { host: 'a', away: false, at: ago(0) },
    { host: 'b', away: true, since: ago(4 * minute) },
    { host: 'c', away: true, update: true, since: ago(hour), at: ago(minute) },
  ] }), []);
  const cards = incidentsFromStatus({ hosts: [{ host: 'a', away: true, since: ago(6 * minute) }, { host: 'b', away: true, since: ago(hour) }] }, [], now);
  assert.deepEqual(cards.map(card => card.kind), ['machine-away', 'machine-away']);
  assert.equal(cards[1].broke, 'Test machine b has not answered for 1 h.');
});

test('unit:incidents-from-status — no merge in 2 hours fires only while tasks are in flight, and stops the line', () => {
  assert.deepEqual(kinds({}, [mergedAgo(1, 3 * hour)]), []);
  assert.deepEqual(kinds({}, [mergedAgo(1, 90 * minute), building(2, 3 * hour)]), []);
  // After an idle gap over 2 hours, a freshly claimed task must not fire no-merge.
  assert.deepEqual(kinds({}, [mergedAgo(1, 3 * hour), building(2, 10 * minute)]), []);
  assert.equal(statusLine({}, [mergedAgo(1, 3 * hour), building(2, 10 * minute)], [], now).state, 'Moving');
  // Fires when the last merge is over 2 hours ago and a task has been in flight at least 2 hours.
  const work = [mergedAgo(1, 3 * hour), building(2, 2 * hour)];
  const incidents = incidentsFromStatus({}, work, now);
  assert.deepEqual(incidents.map(incident => incident.kind), ['no-merge']);
  assert.equal(incidents[0].broke, 'Nothing has merged for 2 h.');
  assert.equal(statusLine({}, work, incidents, now).state, 'Stopped');
});

test('unit:incidents-from-status — an install with no merges counts the 2 hours from when tasks went in flight', () => {
  // Freshly claimed task on an install that has never merged must not fire no-merge.
  const fresh = item(1, { stageEnteredAt: ago(10 * minute), lastAssignment: { owner: 'mainworks-claude-1', epoch: 1, claimedAt: ago(10 * minute) }, lease: { owner: 'mainworks-claude-1', epoch: 1, expiresAt: ago(-hour) } as Work['lease'] });
  assert.deepEqual(kinds({}, [fresh]), []);
  assert.equal(statusLine({}, [fresh], [], now).state, 'Moving');
  // Once a task has been in flight 2 hours with no merge, the timer fires and stops the line.
  const stuck = item(2, { stageEnteredAt: ago(2 * hour), lastAssignment: { owner: 'mainworks-claude-1', epoch: 1, claimedAt: ago(2 * hour) }, lease: { owner: 'mainworks-claude-1', epoch: 1, expiresAt: ago(-hour) } as Work['lease'] });
  const incidents = incidentsFromStatus({}, [stuck], now);
  assert.deepEqual(incidents.map(incident => incident.kind), ['no-merge']);
  assert.equal(statusLine({}, [stuck], incidents, now).state, 'Stopped');
});

test('unit:incidents-from-status — the status line: Idle when nothing is in flight, Moving with builders working, Slowed on an incident', () => {
  assert.equal(statusLine({}, [], [], now).state, 'Idle');
  const status: StatusSnapshot = { fleet: { roles: [{ role: 'worker', live: 3, limit: 9 }] }, hosts: [{ host: 'a', away: false }, { host: 'b', away: false }, { host: 'c', away: true, since: ago(minute) }], app: { deployedAt: ago(2 * hour) } };
  const line = statusLine(status, [mergedAgo(1, 10 * minute)], incidentsFromStatus(status, [], now), now);
  assert.equal(line.state, 'Moving');
  assert.deepEqual(line.builders, { working: 3, allowed: 9 });
  assert.deepEqual(line.machines, { ready: 2, configured: 3 });
  assert.equal(line.lastLive, '2 h');
  assert.equal(statusLine({}, [], [{ kind: 'accounts' } as never], now).state, 'Slowed');
  // GY-4787: Home's snapshot holds open items only, so today's merges come from the server's counts; the rows stay the fallback.
  const noon = new Date(now).setHours(12, 0, 0, 0);
  const shipped = [10, 20].map((ms, n) => item(n + 1, { stage: 'done', delivery: { mergedAt: new Date(noon - ms * minute).toISOString() } as Work['delivery'] }));
  assert.equal(statusLine({}, shipped, [], noon).mergesPerHour, 0.2, 'two merges by noon from the rows');
  assert.equal(statusLine({}, [], [], noon).mergesPerHour, 0, 'nothing to count with no rows and no counts');
  assert.equal(statusLine({}, [], [], noon, dashboardCounts(shipped, noon, new Date(noon).setHours(0, 0, 0, 0))).mergesPerHour, 0.2, 'the same from the counts over no rows');
});

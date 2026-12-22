import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { emptyRegistry, fleetView, foldObservation, proposedRuntimes } from '../src/model/registry.js';
import { incidentsFromStatus } from '../src/model/incidents.js';
import { bottleneckLine, overviewBottleneck } from '../src/model/overview-bottleneck.js';

// GY-5378: the Overview banner said "Builder accounts held · Age unknown" while Settings › Agents said the
// same accounts were signed out or out of quota. The banner names their real states and how long they have stood.

const minute = 60_000, now = Date.parse('2026-11-22T15:00:00.000Z');
const iso = (offset: number) => new Date(now + offset).toISOString();

/** A real registry of three Builder accounts, each folded through the probe's own observation, served as `/api/status` serves it. */
function fleet(observations: Record<string, Parameters<typeof foldObservation>[1] & { at: number }>) {
  const names = ['claude-a', 'claude-b', 'claude-c'];
  const document = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'), models: [{ name: 'opus', id: 'claude-opus-5' }],
    accounts: names.map(name => ({ name, runtime: 'claude', model: 'opus', credential: { host: 'build-1', home: `/home/agent/.coding_agents/${name}` } })),
    roles: [{ name: 'worker', accounts: names, concurrency: 2 }], reason: 'GY-5378',
  }, { actor: 'coordinator', at: iso(-3 * 60 * minute) }).registry;
  for (const account of document.accounts) {
    const { at, ...observation } = observations[account.name] ?? { at: -minute, loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null };
    foldObservation(account, observation, { actor: 'coordinator', at: iso(at) });
  }
  return fleetView(document, now);
}
const signedOut = { at: -40 * minute, loggedIn: false, state: 'unknown' as const, usage: [], resetsAt: null, reason: 'Not logged in · Please run /login' };
const spent = { at: -50 * minute, loggedIn: true, state: 'exhausted' as const, usage: [], resetsAt: iso(60 * minute), reason: "You've hit your usage limit", session: 'named' as const, since: iso(-50 * minute) };

test('unit:overview-bottleneck-names-account-states — signed-out and quota-exhausted Builder accounts are named, aged by the oldest', () => {
  const status = { fleet: fleet({ 'claude-b': signedOut, 'claude-c': spent }) as never };
  const [incident] = incidentsFromStatus(status, [], now);
  assert.equal(incident?.kind, 'accounts');
  assert.equal(incident.broke, '2 of 3 Builder accounts are unavailable (1 signed out, 1 quota exhausted), so the team runs slower.');
  const bottleneck = overviewBottleneck(status, [], now)!;
  assert.equal(bottleneck.title, 'Builder accounts unavailable');
  assert.equal(bottleneck.at, iso(-50 * minute));
  assert.equal(bottleneckLine(bottleneck, now), 'Builder accounts unavailable · 50m');
});

test('unit:overview-bottleneck-names-account-states — one state names itself; only an explicit hold reads held', () => {
  const out = overviewBottleneck({ fleet: fleet({ 'claude-b': signedOut, 'claude-c': { ...signedOut, at: -20 * minute } }) as never }, [], now)!;
  assert.equal(bottleneckLine(out, now), 'Builder accounts signed out · 40m');
  const quota = overviewBottleneck({ fleet: fleet({ 'claude-b': spent, 'claude-c': spent }) as never }, [], now)!;
  assert.equal(bottleneckLine(quota, now), 'Builder accounts quota exhausted · 50m');
  const view = fleet({});
  const held = { ...view, accounts: view.accounts.map((account, index) => index ? { ...account, held: [{ role: 'worker', reason: 'held from worker until later' }] } : account) };
  const [incident] = incidentsFromStatus({ fleet: held as never }, [], now);
  assert.equal(incident?.broke, '2 of 3 Builder accounts are held, so the team runs slower.');
  assert.equal(overviewBottleneck({ fleet: held as never }, [], now)?.title, 'Builder accounts held');
});

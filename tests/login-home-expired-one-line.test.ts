import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loggedOutAttention } from '../src/cli/master-status.js';
import { incidentsFromStatus } from '../src/model/incidents.js';
import { fleetView, proposedRuntimes } from '../src/model/registry.js';
import { memoryRegistry } from './helpers/registry-fixture.js';

const now = Date.parse('2026-12-06T04:00:00Z');
const signedOut = (account: string) => ({ account, quota: { state: 'unknown' as const, loggedIn: false, reason: 'Login expired. Please run agent login', resetsAt: null, usage: [] } });
const signedIn = (account: string) => ({ account, quota: { state: 'available' as const, loggedIn: true, reason: null, resetsAt: null, usage: [] } });

test('unit:login-home-expired-one-line — an expired runtime login home shows one status line with its one command and takes no Builder until signed in', async () => {
  const mem = memoryRegistry(undefined, { now: () => now });
  mem.mutate('apply', {
    runtimes: proposedRuntimes.filter(runtime => ['cursor', 'claude'].includes(runtime.name)), models: [{ name: 'composer', id: null }, { name: 'opus', id: null }],
    accounts: [
      { name: 'cursor-a', runtime: 'cursor', model: 'composer', credential: { host: 'build-host', home: null } },
      { name: 'cursor-b', runtime: 'cursor', model: 'opus', credential: { host: 'build-host', home: null } },
      { name: 'claude-c', runtime: 'claude', model: 'opus', credential: { host: 'build-host', home: '/home/owner/.coding_agents/claude-c' } },
    ],
    roles: [{ name: 'worker', accounts: ['cursor-a', 'cursor-b', 'claude-c'], concurrency: 4 }, { name: 'reviewer', accounts: ['claude-c'], concurrency: 1 }], reason: 'fixture',
  });
  const select = () => mem.client.select({ role: 'worker', host: 'build-host', work: 'GY-1', group: null, principal: 'builder', observations: [] });

  // One account's check finds the shared Cursor home expired: its sibling on the same home takes no attempt either.
  await mem.client.observe!({ host: 'build-host', observations: [signedOut('cursor-a'), signedIn('cursor-b'), signedIn('claude-c')] });
  const refused = await select();
  assert.equal(refused.account?.runtime, 'claude', 'the Builder fails over off the signed-out runtime');
  assert.match(refused.skipped.find(entry => entry.account === 'cursor-b')!.reason, /cursor-b is not logged in: its login home is signed out \(cursor-a\)/);
  assert.deepEqual(mem.live().map(session => session.runtime), ['claude'], 'no session, so no attempt, is spent on the signed-out runtime');
  await mem.client.end(refused.session!.id, 'done');

  // Both accounts on that home report it: still one line, naming the one command that signs that home in.
  await mem.client.observe!({ host: 'build-host', observations: [signedOut('cursor-a'), signedOut('cursor-b')] });
  const view = fleetView(mem.current(), now);
  const lines = loggedOutAttention(view);
  assert.deepEqual(lines.map(line => line.text), ['Cursor sign-in expired on build-host (cursor-a, cursor-b): run CURSOR_CONFIG_DIR=~/.cursor XDG_CONFIG_HOME=~/.cursor agent login there']);
  assert.equal(lines[0]!.next, 'run CURSOR_CONFIG_DIR=~/.cursor XDG_CONFIG_HOME=~/.cursor agent login there');
  assert.equal(incidentsFromStatus({ fleet: view } as never, [], now).filter(incident => incident.kind === 'login').length, 1);

  // One sign-in into that home clears the line and Builders start on it again.
  await mem.client.observe!({ host: 'build-host', observations: [signedIn('cursor-a'), signedIn('cursor-b')] });
  assert.deepEqual(loggedOutAttention(fleetView(mem.current(), now)), []);
  const started = await select();
  assert.equal(started.account?.runtime, 'cursor', started.reason);
});

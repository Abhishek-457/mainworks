import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { hostAccountsVariable, recordHostAccountUsage, registerHostAccountSession } from '../src/host-accounts.js';
import { localRegistry } from '../src/v3-account-probe.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

async function fixture(t: TestContext) {
  const root = await temporaryDirectory('v3-accounts');
  const before = process.env[hostAccountsVariable];
  process.env[hostAccountsVariable] = root;
  t.after(() => { if (before === undefined) delete process.env[hostAccountsVariable]; else process.env[hostAccountsVariable] = before; });
  const home = await temporaryDirectory('login', root);
  const roles = ['worker', 'reviewer'].map(role => ({ role, accounts: ['a'], concurrency: 3 }));
  const a = { name: 'a', host: hostname(), home, runtime: 'claude', enabled: true, eligible: true,
    roles, held: [{ role: 'reviewer' }], maxSessions: 2, daily_cents: 400, max_cents: 20, remaining_credits: 3 };
  const policy = { roles, accounts: [a] };
  const save = (percent: number, at = Date.now()) => recordHostAccountUsage(home, {
    key: null, at: new Date(at).toISOString(), health: null,
    quota: { loggedIn: true, state: 'available', resetsAt: null, reason: 'private observation', usage: [{ window: '5h', percent, resetsAt: null }] },
  });
  save(12);
  const dir = join(root, readdirSync(root).find(file => file !== home.slice(root.length + 1))!);
  return { root, home, dir, a, policy, save };
}

test('e2e:v3-account-probe — installed probe preserves only allowed fields and discounts a live host session', async t => {
  const { root, home, dir, policy } = await fixture(t);
  const session = await registerHostAccountSession('busy', home, { install: 'other', at: new Date().toISOString(), role: 'worker', account: 'a', work: null });
  assert.ok(session);
  t.after(session.clear);
  writeFileSync(join(dir, 'session-ended'), 'stale');
  const check = readFileSync(join(dir, 'check.json'));
  const path = join(root, 'policy.json');
  writeFileSync(path, JSON.stringify(policy));
  const started = Date.now();
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/v3-account-probe.ts', path],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, [hostAccountsVariable]: root } });
  assert.equal(result.status, 0, result.stderr);
  const { valid_until, ...row } = JSON.parse(result.stdout).a;
  assert.ok(Date.parse(valid_until) > started && Date.parse(valid_until) <= Date.now() + 120_000);
  assert.deepEqual(row, { host: hostname(), roles: ['worker'], slots: 1, state: 'available', daily_cents: 400, max_cents: 20, remaining_credits: 3 });
  assert.deepEqual(readFileSync(join(dir, 'check.json')), check);
  assert.equal(readFileSync(join(dir, 'session-ended'), 'utf8'), 'stale');
});

test('unit:tests/v3-account-probe.test.ts — foreign, disabled, paused, held, exhausted and stale accounts cannot launch', async t => {
  const { policy, a, save, dir } = await fixture(t);
  for (const change of [{ host: 'another-host', home: '/missing-on-this-host' }, { eligible: false }, { enabled: false }, { held: a.roles }, { remaining_credits: 0 }]) {
    assert.equal((await localRegistry({ ...policy, accounts: [{ ...a, ...change }] })).a.state, 'unavailable');
  }
  policy.roles[0].concurrency = 0;
  assert.equal((await localRegistry(policy)).a.state, 'unavailable');
  a.held = [];
  policy.roles[1].concurrency = 1;
  assert.equal((await localRegistry(policy)).a.slots, 1);
  save(100);
  assert.equal((await localRegistry(policy)).a.state, 'exhausted');
  save(10, Date.now() - 600_000);
  assert.equal((await localRegistry(policy)).a.state, 'unavailable');
  save(10);
  writeFileSync(join(dir, 'exhausted.json'), JSON.stringify({ until: new Date(Date.now() + 60_000) }));
  assert.equal((await localRegistry(policy)).a.slots, 0);
});

test('integration:v3-account-probe — an uncached observation uses only the provider usage endpoint', async t => {
  const { home, policy, save } = await fixture(t);
  save(10, Date.now() - 600_000);
  writeFileSync(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture' } }));
  const calls: string[] = [];
  const result = await localRegistry(policy, async (url, init) => {
    calls.push((init?.method ?? 'GET') + ' ' + url);
    return Response.json({ five_hour: { utilization: 13 } });
  });
  assert.deepEqual(calls, ['GET https://api.anthropic.com/api/oauth/usage']);
  assert.equal(result.a.state, 'available');
  assert.equal((await localRegistry(policy, async () => new Response('', { status: 429 }))).a.state, 'unavailable');
});

test('a reviewer without credit, provider usage or a free slot leaves capacity for the next reviewer', async t => {
  const { a, home, root, policy, save } = await fixture(t);
  const second = await temporaryDirectory('second', root);
  recordHostAccountUsage(second, {
    key: null, at: new Date().toISOString(), health: null,
    quota: { loggedIn: true, state: 'available', resetsAt: null, reason: '', usage: [{ window: '5h', percent: 8, resetsAt: null }] },
  });
  policy.roles[0].concurrency = 0;
  policy.roles[1].concurrency = 1;
  policy.roles[1].accounts.push('b');
  a.held = [];
  a.maxSessions = 1;
  policy.accounts.push({ ...a, name: 'b', home: second });
  const selected = async () => Object.entries(await localRegistry(policy))
    .filter(([, entry]) => entry.state === 'available' && entry.roles.includes('reviewer') && entry.slots > 0)
    .map(([name]) => name);
  assert.deepEqual(await selected(), ['a']);
  a.remaining_credits = 0;
  assert.deepEqual(await selected(), ['b']);
  a.remaining_credits = 1;
  a.daily_cents = 10;
  assert.deepEqual(await selected(), ['b']);
  a.daily_cents = 400;
  save(10, Date.now() - 600_000);
  assert.deepEqual(await selected(), ['b']);
  save(100);
  assert.deepEqual(await selected(), ['b']);
  save(10);
  const busy = await registerHostAccountSession('reviewing', home, { install: 'other', at: new Date().toISOString(), role: 'reviewer', account: 'a', work: null });
  assert.ok(busy);
  t.after(busy.clear);
  assert.deepEqual(await selected(), ['b']);
  busy.clear();
  assert.deepEqual(await selected(), ['a']);
});

test('a session ending between listing and open does not interrupt the registry refresh', async t => {
  const { home, dir, policy } = await fixture(t);
  const sessions = new Map<string, () => void>();
  for (const id of ['one', 'two']) {
    const session = await registerHostAccountSession(id, home, { install: 'other', at: new Date().toISOString(), role: 'worker', account: 'a', work: null });
    assert.ok(session);
    sessions.set('session-' + id, session.clear);
    t.after(session.clear);
  }
  const [, second] = readdirSync(dir).filter(name => sessions.has(name));
  const pending = localRegistry(policy);
  // The scan has listed both records and is awaiting the first lock.
  sessions.get(second)!();
  const registry = await pending;
  assert.equal(registry.a.state, 'available');
  assert.equal(registry.a.slots, 1);
});

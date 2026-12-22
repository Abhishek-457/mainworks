import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { discoverHostLogins, fleetRoleHealth, proposeFleet } from '../src/fleet.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { availableLogins, emptyRegistry, foldObservations, type FleetView } from '../src/model/registry.js';
import { FleetOverview } from '../web/pages/fleet.js';
import { observationRequestSchema } from '../src/model-boundary/registry.js';
import { useTestStore } from './helpers/test-store.js';
import { api } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// e2e:agents-available-on-machine — GY-4785: accounts are kept per install, so a second install on
// a machine where four Claude accounts are logged in starts with one. Its executor reports what
// the machine holds; the Agents page offers the rest under Available on this machine, and Add
// registers one with the login home it found. Nothing is added without the click.

const MACHINE = 'build-host';
const adminToken = `owner-${'t'.repeat(40)}`, loopToken = `loop-${'t'.repeat(40)}`, viewerToken = `viewer-${'t'.repeat(40)}`;
const hour = 3_600_000;
let url = '';
useTestStore('gy-4785-agents-available-on-machine', { credentials: [
  { id: 'owner', role: 'admin', token: adminToken }, { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: loopToken }, { id: 'viewer', role: 'reader', token: viewerToken },
] }, ctx => { url = ctx.url; });

/** A machine four Claude accounts are logged in on, each home as the agent CLI leaves it. */
async function machine(root: string) {
  const directory = join(root, 'coding_agents'), home = join(root, 'home');
  await mkdir(home, { recursive: true });
  for (const name of ['claude-a', 'claude-b', 'claude-c', 'claude-d']) {
    await mkdir(join(directory, name), { recursive: true });
    await writeFile(join(directory, name, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `${name}-oauth-token`, refreshToken: `${name}-refresh`, expiresAt: Date.now() + hour } }), { mode: 0o600 });
  }
  return { directory, home };
}

test('e2e:agents-available-on-machine — a second install on a machine with four Claude logins lists the three it lacks under Available on this machine, Add registers one with its login home, nothing is added by itself, and a refusal names what to do', async t => {
  process.env[hostAccountsVariable] ??= await temporaryDirectory('gy-4785-host-accounts');
  const scratch = await temporaryDirectory('gy-4785-agents-available-on-machine');
  const { directory, home } = await machine(scratch);
  // OpenCode keeps its default login under XDG_DATA_HOME; pin it to the machine's home so discovery sees only the four logins above.
  patchEnv({ XDG_DATA_HOME: join(home, '.local', 'share') }, t);
  const credentialFile = join(scratch, 'loop.token');
  await writeFile(credentialFile, `${loopToken}\n`, { mode: 0o600 });
  // The second install's executor: the real discovery over the machine, reported the way the master loop reports its host.
  const executor = { url, credentialFile, hostId: MACHINE, repository: 'cryptob1/cortex' };
  const logins = () => discoverHostLogins({ directory, home, executables: () => false });
  const report = () => fleetRoleHealth(executor, 'worker', { logins, cacheMs: 0 });
  const view = async () => (await api(url, adminToken, 'agent-registry')).body as FleetView;
  const offered = (current: FleetView) => current.available?.map(entry => [entry.name, entry.runtime, entry.loggedIn, entry.home]);
  const add = (name: string, token = adminToken) => api(url, token, 'agent-registry/logins/add', { body: { host: MACHINE, home: join(directory, name), reason: `Add ${name} from Available on this machine` } });
  const names = ['claude-b', 'claude-c', 'claude-d'];
  const others = names.map(name => [name, 'claude', true, join(directory, name)]);

  // A fresh install with an empty registry still reports its machine, and its Agents page offers all four before any role exists.
  assert.equal(await report(), null, 'an empty registry decides no role');
  assert.deepEqual(offered(await view()), [['claude-a', 'claude', true, join(directory, 'claude-a')], ...others]);
  assert.deepEqual((await view()).accounts, [], 'the fresh report adds nothing by itself');

  // The machine holds four logged-in Claude accounts; this install registered one, as master registry propose --apply does.
  const found = await logins();
  assert.deepEqual(found.map(entry => [entry.name, entry.loggedIn]), [['claude-a', true], ...names.map(name => [name, true])]);
  const setup = await api(url, adminToken, 'agent-registry/apply', { body: { ...proposeFleet(found.filter(entry => entry.name === 'claude-a'), MACHINE), reason: `Setup proposal from the agent CLIs logged in on ${MACHINE}` } });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  assert.deepEqual((await view()).accounts.map(account => account.name), ['claude-a']);

  // The report adds nothing by itself: one account still, and the other three are offered with their runtime, login state and home.
  assert.equal((await report())?.available, true);
  let current = await view();
  assert.deepEqual(current.accounts.map(account => account.name), ['claude-a'], 'no account is added without the click');
  assert.deepEqual(offered(current), others);
  const page = renderToStaticMarkup(createElement(FleetOverview, { fleet: current, onAddLogin: async () => {} }));
  assert.match(page, /Available on this machine/);
  for (const name of names) assert.ok(page.includes(`data-available-login="${name}"`), `${name} is listed`);
  assert.ok(!page.includes('data-available-login="claude-a"'), 'the registered account is not offered');
  assert.equal(page.split('data-add-login=').length - 1, 3, 'each offered login has one Add button');

  // A report that changes nothing writes nothing.
  const revision = current.revision;
  await report();
  current = await view();
  assert.equal(current.revision, revision, 'an unchanged report appends no registry event');

  // Add registers claude-b with the home the machine reported, where a proposal would place it, and it leaves the list.
  const added = await add('claude-b');
  assert.equal(added.status, 200, JSON.stringify(added.body));
  current = await view();
  assert.deepEqual(current.accounts.map(account => account.name), ['claude-a', 'claude-b']);
  assert.deepEqual([current.accounts[1]!.runtime, current.accounts[1]!.host, current.accounts[1]!.home], ['claude', MACHINE, join(directory, 'claude-b')]);
  assert.deepEqual(current.roles.find(role => role.role === 'worker')?.accounts, ['claude-a', 'claude-b']);
  assert.deepEqual(offered(current), others.slice(1));
  const newest = (await api(url, adminToken, 'agent-registry/history')).body[0];
  assert.deepEqual([newest.kind, newest.change?.reason], ['apply', 'Add claude-b from Available on this machine'], 'the registry history names the click');

  // Removing the account offers the login again: the list is what the machine holds minus what the registry holds.
  assert.equal((await api(url, adminToken, 'agent-registry/accounts/claude-b/remove', { body: { reason: 'Subscription moved' } })).status, 200);
  assert.deepEqual(offered(await view()), others);

  // Refusals: a home the machine never reported; a login logged out since; a viewer. Each leaves the registry as it was.
  const unknown = await add('claude-x');
  assert.equal(unknown.status, 409); assert.match(unknown.body.error, /reload the page/);
  await rm(join(directory, 'claude-d', '.credentials.json'));
  await report();
  assert.deepEqual(offered(await view()), others.slice(0, 2), 'a logged-out login is not offered');
  const loggedOut = await add('claude-d');
  assert.equal(loggedOut.status, 409); assert.match(loggedOut.body.error, /reload the page/);
  const viewer = await add('claude-b', viewerToken);
  assert.equal(viewer.status, 403);
  assert.deepEqual((await view()).accounts.map(account => account.name), ['claude-a']);

  // With nothing left to offer, the page shows no Available block.
  assert.equal((await add('claude-b')).status, 200); assert.equal((await add('claude-c')).status, 200);
  const done = await view();
  assert.equal(done.available, undefined);
  assert.ok(!renderToStaticMarkup(createElement(FleetOverview, { fleet: done })).includes('Available on this machine'));

  // A report older than a day offers nothing, and an unchanged report after half a day refreshes the timestamp so a quiet live host never expires.
  const now = Date.now(), stale = { host: MACHINE, at: new Date(now - 2 * 24 * hour).toISOString(), logins: [{ name: 'claude-b', runtime: 'claude', home: join(directory, 'claude-b'), loggedIn: true, quota: 'available' as const, reason: null }] };
  assert.deepEqual(availableLogins({ ...emptyRegistry(), machineLogins: [stale] }, now), []);
  assert.deepEqual(availableLogins({ ...emptyRegistry(), machineLogins: [{ ...stale, at: new Date(now - hour).toISOString() }] }, now).map(entry => entry.name), ['claude-b']);
  const quiet = { ...emptyRegistry(), machineLogins: [{ ...stale, at: new Date(now - 13 * hour).toISOString() }] };
  assert.equal(foldObservations(quiet, { host: MACHINE, observations: [], logins: stale.logins }, { actor: 'loop', at: new Date(now).toISOString() }), true);
  assert.equal(quiet.machineLogins?.[0]?.at, new Date(now).toISOString());

  // A login holding a Z.AI key keeps its provider through the report, so Add gives it the strong Z.AI model, not the runtime default.
  const zai = { ...emptyRegistry() };
  foldObservations(zai, { host: MACHINE, observations: [], logins: [{ name: 'opencode-z', runtime: 'opencode', home: join(directory, 'opencode-z'), loggedIn: true, quota: 'available', reason: null, provider: 'zai' }] }, { actor: 'loop', at: new Date(now).toISOString() });
  const [zaiLogin] = availableLogins(zai, now);
  assert.equal(zaiLogin?.provider, 'zai');
  assert.equal(proposeFleet([zaiLogin!], MACHINE).accounts[0]?.model, 'opencode-glm-5.4');
  assert.equal(observationRequestSchema.parse({ host: MACHINE, observations: [], logins: zai.machineLogins![0]!.logins }).logins?.[0]?.provider, 'zai', 'the observe route accepts the provider');
});

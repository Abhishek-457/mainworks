import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkAccountLive, observeAccount, selectFleetSession } from '../src/fleet.js';
import type { FleetLaunchAccount } from '../src/fleet.js';
import { registryHeadlessLaunch } from '../src/runner/roles.js';
import { accountLoginHome } from '../src/model/login-homes.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { withEnv } from './helpers/env.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('unit:login-home-one-per-runtime — every runtime account resolves to one login home that the Lead launch and a remote borrow both read', async () => {
  const dir = await temporaryDirectory('login-home-one'), leadHome = join(dir, 'host-a-user');
  await mkdir(join(leadHome, '.claude'), { recursive: true });
  const tokenFile = join(dir, 'login-home.token');
  await writeFile(tokenFile, 'token\n', { mode: 0o600 });
  const mem = memoryRegistry(undefined, { fold: false });
  mem.mutate('apply', {
    runtimes: proposedRuntimes.filter(runtime => ['claude', 'codex', 'cursor'].includes(runtime.name)), models: [{ name: 'opus', id: null }, { name: 'sonnet', id: null }],
    accounts: [
      { name: 'claude-opus', runtime: 'claude', model: 'opus', credential: { host: 'host-a', home: null } },
      { name: 'claude-sonnet', runtime: 'claude', model: 'sonnet', credential: { host: 'host-a', home: null } },
      { name: 'cursor-a', runtime: 'cursor', model: 'opus', credential: { host: 'host-a', home: null } },
      { name: 'codex-b', runtime: 'codex', model: 'opus', credential: { host: 'host-a', home: '/srv/logins/codex-b' } },
    ],
    roles: [{ name: 'worker', accounts: ['claude-opus'], concurrency: 4 }], reason: 'fixture',
  });
  const registry = mem.current();
  const homes = Object.fromEntries(registry.accounts.map(account => [account.name, accountLoginHome(registry, account)]));
  // Exactly one home per account; the two Claude accounts on one runtime share the runtime's default home.
  assert.deepEqual(homes, {
    'claude-opus': { host: 'host-a', kind: 'claude', home: '~/.claude' },
    'claude-sonnet': { host: 'host-a', kind: 'claude', home: '~/.claude' },
    'cursor-a': { host: 'host-a', kind: 'cursor', home: '~/.cursor' },
    'codex-b': { host: 'host-a', kind: 'codex', home: '/srv/logins/codex-b' },
  });

  await withEnv({ HOME: leadHome }, async () => {
    // On the Lead that holds the login, the launch reads the default home itself, not a private copy.
    const local = (await selectFleetSession({ credentialFile: tokenFile, hostId: 'host-a' }, 'worker', { name: 'worker-1' }, { registry: mem.client, quota: false, cacheMs: 0 }))!;
    assert.equal(local.account.home, join(leadHome, '.claude'));
    assert.equal(local.account.loginHome, undefined);
    await local.release('done');
    // Another Lead machine borrows that same home from the login home host.
    mem.mutate('login-home.set', { loginHome: { host: 'host-a', target: 'http://127.0.0.1:9' }, reason: 'host-a holds logins' });
    const remote = (await selectFleetSession({ credentialFile: tokenFile, hostId: 'host-b', loginHome: { url: 'http://127.0.0.1:9', tokenFile } }, 'worker', { name: 'worker-1' }, { registry: mem.client, quota: false, cacheMs: 0, loginHomeProbe: async (_url, host) => ({ host, reachable: true, error: null }) }))!;
    assert.equal(remote.account.loginHome?.home, '~/.claude');
    assert.equal(remote.account.loginHome?.host, 'host-a');
    // The borrowing session names that home absolutely, so its runtime variable is set and a build machine can bind it.
    assert.equal(remote.account.home, join(leadHome, '.claude'));
    assert.equal(registryHeadlessLaunch(remote.account).environment.CLAUDE_CONFIG_DIR, join(leadHome, '.claude'));
    await remote.release('done');

    // The live check and the observation of a default-home account read that same home: a Cursor account signed in with
    // the Lead status command (CURSOR_CONFIG_DIR=~/.cursor XDG_CONFIG_HOME=~/.cursor agent login) is checked there.
    const cursor = mem.current().accounts.find(account => account.name === 'cursor-a')!, cursorRuntime = mem.current().runtimes.find(runtime => runtime.name === 'cursor')!;
    const checked: FleetLaunchAccount[] = [];
    const smoke = async (target: FleetLaunchAccount) => { checked.push(target); return { ok: true, error: null }; };
    await observeAccount({ ...cursor, quota: { ...cursor.quota, source: 'operator', observedAt: new Date().toISOString() } }, cursorRuntime, { smoke, quota: false, cacheMs: 0 });
    await checkAccountLive(cursor, cursorRuntime, { smoke });
    assert.equal(checked.length, 2);
    for (const target of checked) {
      assert.equal(target.home, join(leadHome, '.cursor'));
      const { environment } = registryHeadlessLaunch(target);
      assert.equal(environment.CURSOR_CONFIG_DIR, join(leadHome, '.cursor'));
      assert.equal(environment.XDG_CONFIG_HOME, join(leadHome, '.cursor'));
    }
  });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkAccountLive, fleetRoleHealth } from '../src/fleet.js';
import { ensureLoginHomeTokenFile } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { proposedRuntimes, unobservedQuota, type FleetAccount, type FleetRuntime } from '../src/model/registry.js';
import { smokeRegistryAccount } from '../src/runner/roles.js';
import { withEnv } from './helpers/env.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5656: a codex account whose login is valid but whose provider usage limit is spent is held
// until the reset its notice names. The live check must borrow the same login handover a Builder
// launch does; reading an empty default home only produces codex's own '401 Missing bearer'.
const now = Date.parse('2026-12-10T14:00:00Z');
const reset = new Date(now + 2 * 3_600_000).toISOString();

async function codexStub(dir: string) {
  const file = join(dir, 'codex-stub.mjs'), state = join(dir, 'codex-state.json');
  writeFileSync(file, `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const state = JSON.parse(readFileSync(process.env.CODEX_STATE, 'utf8'));
const home = process.env.CODEX_HOME;
appendFileSync(process.env.CODEX_STATE + '.seen', String(home) + '\\n');
if (!home || !existsSync(join(home, 'auth.json'))) {
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' } }));
  process.exit(1);
}
if (state.ok) { console.log('OK'); process.exit(0); }
console.log(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at " + state.reset + "." } }));
process.exit(1);
`);
  writeFileSync(state, JSON.stringify({ ok: false, reset }));
  return { file, state, smoke: (target: Parameters<typeof smokeRegistryAccount>[0]) => smokeRegistryAccount(target, { command: process.execPath, commandArgs: [file], timeoutMs: 20_000 }) };
}

test('e2e:codex-account-check — a valid codex login held by its usage-limit notice is checked through the Builder login handover and comes back at the reset; a home without auth.json names the login command', async () => {
  const dir = await temporaryDirectory('codex-account-check');
  const fakeHome = join(dir, 'home'), hostRecords = join(dir, 'host-records'), bin = join(dir, 'bin');
  const codexHome = join(dir, 'codex-a'), emptyHome = join(dir, 'codex-empty');
  const tokenFile = join(dir, 'login-home.token');
  for (const path of [fakeHome, hostRecords, bin, codexHome, emptyHome]) mkdirSync(path, { recursive: true });
  writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'valid-login', account_id: 'acct-1' } }), { mode: 0o600 });
  const { state, smoke } = await codexStub(dir);
  const { token } = ensureLoginHomeTokenFile(tokenFile);
  const loginHome = await startLoginHomeServer({ host: 'lead-a', token, allowedHomes: [codexHome], home: dir });
  try {
    const runtime = structuredClone(proposedRuntimes.find(entry => entry.name === 'codex')!) as FleetRuntime;
    // The runtime contract names no home variable: the Builder launch carries the account home through
    // codex's known CODEX_HOME, so the live check must use that same handover.
    runtime.launch.homeVariable = null;
    const mem = memoryRegistry(undefined, { now: () => now });
    mem.mutate('apply', {
      runtimes: [runtime], models: [{ name: 'gpt', id: null }],
      accounts: [{ name: 'codex-a', runtime: 'codex', model: 'gpt', credential: { host: 'lead-a', home: codexHome } }],
      roles: [{ name: 'worker', accounts: ['codex-a'], concurrency: 1 }], reason: 'GY-5656 fixture',
    });
    const held = mem.current().accounts.find(account => account.name === 'codex-a')!;
    Object.assign(held.quota, { loggedIn: true, state: 'broken', reason: 'stale broken mark', since: new Date(now - 60_000).toISOString() });

    await withEnv({
      HOME: fakeHome, CODEX_HOME: undefined, CODEX_STATE: state,
      MAINWORKS_LOGIN_HOME_URL: undefined, MAINWORKS_LOGIN_HOME_TOKEN_FILE: undefined,
      [hostAccountsVariable]: hostRecords,
    }, async () => {
      const config = { credentialFile: join(dir, 'coordinator.token'), hostId: 'lead-a', loginHome: { url: loginHome.url, tokenFile } };
      const probe = { registry: mem.client, now: () => now, smoke, quota: false as const, opencodeAuth: null, opencodeModels: null };
      await fleetRoleHealth(config, 'worker', probe);
      const quota = mem.current().accounts.find(account => account.name === 'codex-a')!.quota;
      assert.equal(quota.state, 'exhausted', `the live check should hold the account, got ${JSON.stringify(quota)}`);
      assert.match(readFileSync(`${state}.seen`, 'utf8'), /mainworks-login-/, 'the check reads the Builder launch\'s borrowed login, not the real home directly');
      assert.equal(quota.resetsAt, new Date(reset).toISOString(), 'the hold runs until the reset the notice names');
      assert.match(quota.reason ?? '', /You've hit your usage limit/i);
      assert.doesNotMatch(quota.reason ?? '', /broken|401 Missing bearer/i);

      // At the reset the next check asks the runtime again and the account comes back by itself.
      writeFileSync(state, JSON.stringify({ ok: true, reset }));
      await fleetRoleHealth(config, 'worker', { ...probe, now: () => Date.parse(reset) + 1_000 });
      const back = mem.current().accounts.find(account => account.name === 'codex-a')!.quota;
      assert.equal(back.state, 'available', `the account should come back at its reset, got ${JSON.stringify(back)}`);

      // A home with no auth.json is still broken, and names the one command that signs it in.
      const empty: FleetAccount = { ...mem.current().accounts.find(account => account.name === 'codex-a')!, name: 'codex-empty', credential: { host: 'lead-a', home: emptyHome },
        quota: { ...unobservedQuota, usage: [] } };
      const broken = await checkAccountLive(empty, runtime, { now: () => now, smoke });
      assert.equal(broken.state, 'broken', `an empty codex home is broken, got ${JSON.stringify(broken)}`);
      assert.equal(broken.loggedIn, false, 'an empty codex home is signed out');
      assert.match(broken.reason ?? '', /auth\.json/);
      assert.match(broken.reason ?? '', /CODEX_HOME=.*codex login/);
    });
  } finally {
    await loginHome.close();
  }
});

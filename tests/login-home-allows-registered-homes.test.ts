import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { registryApplyFixture } from './helpers/registry-fixture.js';
import { createLoginHomeClient, ensureLoginHomeTokenFile, withBorrowedLogin } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import type { Principal } from '../src/model.js';

const proof = 'unit:login-home-allows-registered-homes';

const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'master', role: 'coordinator' };
const tokens = new Map<string, string>([
  ['operator', `operator-${'a'.repeat(40)}`],
  ['master', `master-${'b'.repeat(40)}`],
]);
let planeUrl = '';
useTestStore('login-home-registered', { credentials: [{ ...operator, token: tokens.get('operator')! }, { ...coordinator, token: tokens.get('master')! }] }, ctx => { planeUrl = ctx.url; });

test(`${proof} — an account added to the registry with a home outside every --home root is lent without reinstalling or restarting the service`, async () => {
  const dir = await temporaryDirectory('login-home-registered');
  const allowedRoot = join(dir, 'allowed-root');
  const customAgyHome = join(dir, 'custom-agy-home');
  const unregisteredHome = join(dir, 'unregistered-home');
  const configHome = join(dir, 'config-home');
  const installDir = join(configHome, 'owner-project');
  await mkdir(allowedRoot, { recursive: true, mode: 0o700 });
  await mkdir(customAgyHome, { recursive: true, mode: 0o700 });
  await mkdir(unregisteredHome, { recursive: true, mode: 0o700 });
  await mkdir(join(installDir, 'tokens'), { recursive: true, mode: 0o700 });

  await writeFile(join(customAgyHome, 'settings.json'), JSON.stringify({ token: 'agy-registered-token' }), { mode: 0o600 });
  await writeFile(join(unregisteredHome, 'settings.json'), JSON.stringify({ token: 'should-not-lend' }), { mode: 0o600 });
  await writeFile(join(installDir, 'tokens', 'master.token'), `${tokens.get('master')}\n`, { mode: 0o600 });
  await writeFile(join(installDir, 'install.json'), JSON.stringify({
    version: 1,
    installId: 'owner-project',
    repository: 'owner/project',
    provider: 'local',
    baseBranch: 'main',
    url: planeUrl,
    principals: [{ id: 'master', role: 'coordinator', fingerprint: '0123456789ab' }],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }), { mode: 0o600 });

  const ok = (path: string, actor: Principal, body?: unknown) => apiOk(planeUrl, tokens.get(actor.id)!, path, { body });
  const { token: lhToken } = ensureLoginHomeTokenFile(join(dir, 'login-home.token'));

  // Start the login-home service with ONLY allowedRoot in --home (customAgyHome is outside every --home root).
  const srv = await startLoginHomeServer({
    host: 'lead-a',
    token: lhToken,
    allowedHomes: [allowedRoot],
    configHome,
  });
  try {
    const client = createLoginHomeClient({ url: srv.url, host: 'lead-a', token: lhToken });

    // Before registering the account, customAgyHome is refused with 403.
    await assert.rejects(
      () => client.lend({ account: 'agy-1', home: customAgyHome, sessionId: 's-before', holder: 'lead-a' }),
      /403.*outside allowed login homes/i,
      'unregistered home outside --home is refused before registration',
    );

    // Register the account in the install's registry WITHOUT restarting or reinstalling the login-home service.
    await ok('agent-registry/apply', operator, registryApplyFixture({
      runtimes: [{ name: 'agy', launch: { kind: 'agy', args: ['--print'], environment: {}, homeVariable: 'AGY_CONFIG_DIR', modelFlag: '--model', login: null, loginFile: 'settings.json' } }],
      models: [{ name: 'gemini', id: null, cost: { inputPerMTok: 1, outputPerMTok: 2 }, capability: { tier: 'strong', contextTokens: 128000 } }],
      host: 'lead-a',
      accounts: [{ name: 'agy-1', runtime: 'agy', model: 'gemini', home: customAgyHome }],
      roles: { worker: 1 },
      reason: 'register agy account with custom home outside --home',
    }));

    // Borrow its login immediately from the already-running service.
    const borrowed = await withBorrowedLogin(
      client,
      { account: 'agy-1', home: customAgyHome, sessionId: 's-after', holder: 'lead-a' },
      async ({ memoryHome }) => JSON.parse(await readFile(join(memoryHome, 'settings.json'), 'utf8')) as { token: string },
    );
    assert.equal(borrowed.token, 'agy-registered-token', 'registered account home outside --home is lent without reinstalling the service');

    // A path that is neither under --home nor registered in the registry is still refused.
    await assert.rejects(
      () => client.lend({ account: 'other', home: unregisteredHome, sessionId: 's-unreg', holder: 'lead-a' }),
      /403.*outside allowed login homes/i,
      'unregistered home outside --home stays refused',
    );

    // Inverse: removing the account from the registry stops allowing its home without restarting the service.
    await ok('agent-registry/accounts/agy-1/remove', operator, { reason: 'remove agy-1' });
    await assert.rejects(
      () => client.lend({ account: 'agy-1', home: customAgyHome, sessionId: 's-removed', holder: 'lead-a' }),
      /403.*outside allowed login homes/i,
      'removed account home is no longer allowed',
    );
  } finally {
    await srv.close();
  }
});

// GY-5817: a runtime that cannot parse a borrowed login (Codex: "failed to deserialize CLI auth") may then say
// "Not logged in", though the login is valid. The account is reported with the runtime's parse error, never as signed
// out, so the owner is not asked to sign in again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAccountLive } from '../src/fleet.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { detectLoggedOut, detectLoginParseError, detectPaneLoggedOut } from '../src/master/runtime-prompt.js';
import { registryDocFixture } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'unit:borrowed-login-parse-error-named';
const parseError = 'Error: failed to deserialize CLI auth: invalid credential JSON (missing field `refresh_token` at line 1 column 242)';
const codexOutput = `${parseError}\nNot logged in`;

test(`${proof} — a borrowed login Codex cannot parse is named by its parse error, not as Not logged in`, async () => {
  assert.equal(detectLoginParseError(codexOutput), parseError);
  assert.equal(detectLoggedOut(codexOutput), null, 'the run is not read as signed out');
  assert.equal(detectPaneLoggedOut(`› codex\n${codexOutput}\n`), null, 'the pane is not read as signed out');
  assert.equal(detectLoggedOut('Not logged in'), 'Not logged in', 'a real sign-out is still one');

  process.env[hostAccountsVariable] = await temporaryDirectory('parse-error-host');
  const home = await temporaryDirectory('parse-error-codex');
  const registry = registryDocFixture({ runtimes: ['codex'], models: [{ name: 'fixture', id: null }],
    accounts: [{ name: 'codex-a', runtime: 'codex', model: 'fixture', credential: { host: 'host', home } }],
    roles: [{ name: 'worker', accounts: ['codex-a'], concurrency: 1 }], reason: 'GY-5817 fixture', at: new Date().toISOString() });
  const quota = await checkAccountLive(registry.accounts[0]!, registry.runtimes[0]!, { smoke: async () => ({ ok: false, error: codexOutput }) });
  assert.equal(quota.loggedIn, true, 'the account is not marked signed out');
  assert.equal(quota.reason, parseError, 'the account names the runtime\'s parse error');
});

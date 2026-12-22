// GY-5817: a Codex session lent the account without its refresh lease got an auth.json without tokens.refresh_token,
// which Codex cannot parse, so it exited "Not logged in" and the owner was asked to sign in again. The lent copy now
// keeps the field, empty: Codex parses it and can never rotate the real refresh token in the home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createLoginHomeClient, ensureLoginHomeTokenFile } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'unit:codex-lend-keeps-parseable-auth';
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** A Codex ChatGPT login as `codex login` writes it; the id token is a JWT Codex decodes. */
const codexAuth = (refreshToken: string) => ({
  OPENAI_API_KEY: null,
  tokens: {
    id_token: `${b64({ alg: 'none' })}.${b64({ email: 'owner@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'pro', chatgpt_account_id: 'acct-1' } })}.sig`,
    access_token: 'access-1', refresh_token: refreshToken, account_id: 'acct-1',
  },
  last_refresh: new Date().toISOString(),
});
const codexOnPath = spawnSync('codex', ['--version'], { encoding: 'utf8' }).status === 0;

test(`${proof} — a codex session lent the account beside the lease holder gets an auth.json Codex parses, with an empty refresh token`, async () => {
  const dir = await temporaryDirectory('codex-lend-parseable'), home = join(dir, 'codex-a');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'auth.json'), JSON.stringify(codexAuth('refresh-real-1')), { mode: 0o600 });
  await writeFile(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: 1 } }), { mode: 0o600 });
  const { token } = ensureLoginHomeTokenFile(join(dir, 'login-home.token'));
  const server = await startLoginHomeServer({ host: 'lead-a', token, allowedHomes: [home], home: dir });
  try {
    const client = createLoginHomeClient({ url: server.url, host: 'lead-a', token });
    const holder = await client.lend({ account: 'codex-a', home, sessionId: 'first', holder: 'lead-a' });
    assert.equal(holder.canRefresh, true, 'the first session holds the refresh lease');
    assert.equal(JSON.parse(Buffer.from(holder.files[join(home, 'auth.json')]!, 'base64').toString('utf8')).tokens.refresh_token, 'refresh-real-1');
    const second = await client.lend({ account: 'codex-a', home, sessionId: 'second', holder: 'lead-a' });
    assert.equal(second.canRefresh, false, 'a further session borrows without the lease');
    const lent = JSON.parse(Buffer.from(second.files[join(home, 'auth.json')]!, 'base64').toString('utf8'));
    assert.equal(lent.tokens.refresh_token, '', 'the lent copy keeps the refresh_token field, empty');
    assert.equal(lent.tokens.access_token, 'access-1');
    assert.equal(lent.tokens.id_token, codexAuth('').tokens.id_token);
    assert.equal(lent.tokens.account_id, 'acct-1');
    const claude = JSON.parse(Buffer.from(second.files[join(home, '.credentials.json')]!, 'base64').toString('utf8'));
    assert.equal('refreshToken' in claude.claudeAiOauth, false, 'a Claude login is still lent without its refresh token');
    if (codexOnPath) {
      const copy = join(dir, 'lent');
      await mkdir(copy, { recursive: true });
      await writeFile(join(copy, 'auth.json'), JSON.stringify(lent), { mode: 0o600 });
      const status = spawnSync('codex', ['login', 'status'], { env: { ...process.env, CODEX_HOME: copy }, encoding: 'utf8' });
      assert.match(`${status.stdout}${status.stderr}`, /Logged in/, `the real codex parses the lent login: ${status.stdout}${status.stderr}`);
    }
    assert.equal(JSON.parse(await readFile(join(home, 'auth.json'), 'utf8')).tokens.refresh_token, 'refresh-real-1', 'the home keeps its real refresh token');
  } finally { await server.close(); }
});

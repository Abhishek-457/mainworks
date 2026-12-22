import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loggedOutAttention } from '../src/cli/master-status.js';
import { selectFleetSession } from '../src/fleet.js';
import { remoteSessionWords } from '../src/headless-session.js';
import { borrowedEnvironment, createLoginHomeClient, withBorrowedLogin } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { borrowedSessionHome } from '../src/remote-session.js';
import { registryHeadlessLaunch } from '../src/runner/roles.js';
import { accountLaunch } from '../src/master/environments.js';
import { fleetView, proposedRuntimes } from '../src/model/registry.js';
import { withEnv } from './helpers/env.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5004 AC-2: the owner signs in once, into the runtime's one login home, with the command the
// Lead status names; Builders of that runtime then start on the Lead, on a build machine and on a
// second Lead machine without another sign-in.
test('e2e:login-home-once — one sign-in into a runtime login home starts Builders on the Lead, a build machine and another Lead without further sign-in', async () => {
  const dir = await temporaryDirectory('login-home-once'), ownerHome = join(dir, 'owner'), signIns = join(dir, 'sign-ins');
  // The stand-in runs from the suite's data home: a host's tmpdir may be mounted noexec.
  const dataHome = process.env.MAINWORKS_DATA_HOME!;
  await mkdir(ownerHome, { recursive: true }); await mkdir(dataHome, { recursive: true });
  const bin = await temporaryDirectory('login-home-once-bin', dataHome);
  // A stand-in `codex login`: it writes the provider login where CODEX_HOME points and counts each sign-in.
  await writeFile(join(bin, 'codex'), `#!/bin/sh\n[ "$1" = login ] || exit 2\nmkdir -p "$CODEX_HOME"\nprintf '{"tokens":{"access_token":"signed-in-once","account_id":"acct-1"}}' > "$CODEX_HOME/auth.json"\necho once >> ${JSON.stringify(signIns)}\n`, { mode: 0o755 });
  const tokenFile = join(dir, 'login-home.token');
  await writeFile(tokenFile, 'login-home-token\n', { mode: 0o600 });
  const mem = memoryRegistry();
  mem.mutate('apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'codex'), models: [{ name: 'gpt', id: null }],
    accounts: [{ name: 'codex-owner', runtime: 'codex', model: 'gpt', credential: { host: 'lead-a', home: null } }],
    roles: [{ name: 'worker', accounts: ['codex-owner'], concurrency: 4 }], reason: 'the owner login, on the runtime default home',
  });
  // The provider's live check is outside the test: it answers from whether the home the check was given holds a login.
  const probe = { registry: mem.client, quota: false, cacheMs: 0, smoke: async (target: { home: string | null }) => target.home && existsSync(join(target.home, 'auth.json')) ? { ok: true, error: null } : { ok: false, error: 'Not logged in. Please run codex login' } } as const;
  const profile = { kind: 'codex', approvals: 'auto' as const, agentArgs: [], environment: {} };

  await withEnv({ HOME: ownerHome }, async () => {
    // A Builder's session reports the runtime signed out (as a login refusal records it).
    await mem.client.observe!({ host: 'lead-a', observations: [{ account: 'codex-owner', quota: { state: 'unknown', loggedIn: false, reason: 'codex-owner is not logged in: Login expired', resetsAt: null, usage: [] } }] });
    // Signed out: the Lead status names the one command to run.
    const [line] = loggedOutAttention(fleetView(mem.current(), Date.now()));
    assert.equal(line?.next, 'run CODEX_HOME=~/.codex codex login there');

    // The owner runs exactly that, once.
    execFileSync('sh', ['-c', line!.next.replace(/^run /, '').replace(/ there$/, '')], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    const loginHome = join(ownerHome, '.codex');

    // A Builder on the Lead launches on that home itself (borrowing through the local login-home lease).
    const lead = (await selectFleetSession({ credentialFile: tokenFile, hostId: 'lead-a', loginHome: { tokenFile } }, 'worker', { name: 'builder' }, probe))!;
    const launch = accountLaunch(profile, lead.account);
    assert.equal(launch.environment.CODEX_HOME, loginHome);
    assert.match(await readFile(join(launch.environment.CODEX_HOME!, 'auth.json'), 'utf8'), /signed-in-once/);
    assert.deepEqual(loggedOutAttention(fleetView(mem.current(), Date.now())), []);

    // The same Builder sent to a build machine borrows through --login-home-* instead of copying --home (GY-5056).
    const words = remoteSessionWords('build-1', '/opt/mainworks.mjs', { kind: 'codex', environment: launch.environment, contract: launch.contract, loginHome: { ...lead.account.loginHome!, cliPath: '/opt/mainworks.mjs' }, wrapper: [] }, null, join(dir, 'record.json'));
    assert.equal(words.includes('--home'), false, 'build-machine session never uses the deleted --home copy path');
    assert.deepEqual(words.slice(words.indexOf('--login-home-dir'), words.indexOf('--login-home-dir') + 2), ['--login-home-dir', '~/.codex']);
    await lead.release('done');

    // A Builder on another Lead machine borrows the same home from the login-home service on lead-a.
    const server = await startLoginHomeServer({ host: 'lead-a', token: 'login-home-token', allowedHomes: [loginHome] });
    try {
      mem.mutate('login-home.set', { loginHome: { host: 'lead-a', target: server.url }, reason: 'lead-a holds the owner logins' });
      const remote = (await selectFleetSession({ credentialFile: tokenFile, hostId: 'lead-b', loginHome: { url: server.url, tokenFile } }, 'worker', { name: 'builder' }, probe))!;
      const handover = remote.account.loginHome!;
      const client = createLoginHomeClient({ url: handover.url, host: handover.host, token: 'login-home-token' });
      const environment = registryHeadlessLaunch(remote.account).environment;
      // Run on that Lead itself, the session's runtime variable points at the in-memory copy of the borrowed home.
      const borrowed = await withBorrowedLogin(client, handover, async ({ memoryHome }) => {
        assert.equal(borrowedEnvironment(environment, handover.home, memoryHome).CODEX_HOME, memoryHome);
        return readFile(join(memoryHome, 'auth.json'), 'utf8');
      });
      assert.match(borrowed, /signed-in-once/);
      // Sent on to a build machine, the borrowed home is an absolute path the host binds, holding the login, named by CODEX_HOME.
      const lent = await client.lend({ account: handover.account, home: handover.home, sessionId: handover.sessionId, holder: handover.holder });
      const onHost = borrowedSessionHome(handover.home, lent, environment);
      assert.match(onHost.home, /^\/[A-Za-z0-9._/@+-]{1,400}$/);
      assert.equal(onHost.env.CODEX_HOME, onHost.home);
      assert.match(Buffer.from(Object.fromEntries(onHost.entries)[join(onHost.home, 'auth.json')]!, 'base64').toString(), /signed-in-once/);
      await remote.release('done');
    } finally { await server.close(); }
  });
  assert.equal((await readFile(signIns, 'utf8')).trim().split('\n').length, 1, 'the owner signed in once');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { masterStatusReport } from '../src/cli/master-status.js';
import { daemonStatePath } from '../src/daemon/state.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-3434: master status lists where the app runs — mainworks.json's app.url as main holds it, with
// the machine, the serving commit and its deploy time — refuses a loopback address with a plain
// reason, and names the setting to add while none is declared.

test('integration:app-url-declared — master status lists main\'s app.url with machine, serving commit and deploy time; loopback is refused; none names the setting', async () => {
  const { root, head: served } = await gitRepo({ label: 'app-url-declared', files: { 'mainworks.json': JSON.stringify({}) }, message: 'onboarded' });
  await mkdir(join(root, '.mainworks'), { recursive: true });
  await writeFile(join(root, '.mainworks', 'served.json'), JSON.stringify({ commit: served, url: 'http://127.0.0.1:8088/', failed: null, reason: null, started: '2026-11-16T09:00:00.000Z', at: '2026-11-16T09:05:00.000Z' }));
  const credentials = await temporaryDirectory('app-url-declared-credentials');
  const master = { url: 'http://127.0.0.1:5', repository: 'owner/fixture', credentialFile: join(credentials, 'coordinator.token'), hostId: 'yard-box', baseBranch: 'main', workers: [], run: { intervalSeconds: 30 } } as unknown as MasterConfig;
  await writeFile(daemonStatePath(master), JSON.stringify({ version: 1, url: master.url, repository: master.repository }));
  const app = async () => (await masterStatusReport(root, master, async () => ({ work: [], now: new Date().toISOString() }),
    async (command, args) => command === 'git' ? git(root, ...args.slice(2)) : '')).applications.find(entry => entry.id === 'app') as Record<string, unknown> | undefined;
  const declare = async (url: string) => { await writeFile(join(root, 'mainworks.json'), JSON.stringify({ app: { url } })); git(root, 'commit', '-q', '-am', `app ${url}`); };

  const none = await app();
  assert.equal(none?.url, null);
  assert.match(String(none?.missing), /app\.url|"app": \{ "url"/, 'with none declared, master status names the setting to add');
  assert.match(String(none?.missing), /mainworks\.json/);

  for (const loopback of ['http://127.0.0.1:8088/', 'http://localhost:3000', 'http://[::1]:8080/']) {
    await declare(loopback);
    const refused = await app();
    assert.equal(refused?.url, null, `${loopback} is not listed as shareable`);
    assert.match(String(refused?.refused), /opens only on the machine it runs on; use its tailnet or public address/, `${loopback} is refused with a plain reason`);
  }

  await declare('https://yard-box.tail1234.ts.net:8088/');
  // The checkout's working tree lags main: the declaration is read from main's tip.
  git(root, 'checkout', '-q', '--detach', served);
  assert.deepEqual(await app(), { id: 'app', url: 'https://yard-box.tail1234.ts.net:8088/', machine: 'yard-box', serving: served.slice(0, 12), deployedAt: '2026-11-16T09:00:00.000Z' });
});

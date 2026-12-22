import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HomeStatus } from '../web/components/home.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { daemonEffects } from '../src/daemon/effects-production.js';
import { daemonSummary, runDaemon } from '../src/daemon/run.js';
import { loopRestartRequestPath, readDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { readRelease } from '../src/protocol-version.js';
import { loopFixture } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { useTestStore } from './helpers/test-store.js';
import { encodeLoopCheckoutTrust, loopPresenceHeader } from '../src/model/loop-presence.js';

let baseUrl = '';
useTestStore('pinned-clipath', { repository: 'owner/project', credentials: [
  { id: 'coordinator', role: 'coordinator', token: 'coordinator-token' },
] }, ctx => { baseUrl = ctx.url; });
const api = async (path: string, headers: Record<string, string> = {}) => {
  const response = await fetch(`${baseUrl}/api/${path}`, { headers: { Authorization: 'Bearer coordinator-token', ...headers } });
  assert.equal(response.status, 200);
  return response.json();
};

test('unit:read-release-reads-the-status-once — the commit is one rev-parse up front, and the tracked-file status, a full walk of the checkout, is read once when dirty is first asked', () => {
  const commands: string[] = [];
  const release = readRelease(process.cwd(), (_command, args) => { commands.push(args[2]!); return args.includes('rev-parse') ? `${'a'.repeat(40)}\n` : ''; });
  assert.deepEqual(commands, ['rev-parse'], 'the commit alone is read up front');
  assert.equal(release.commit, 'a'.repeat(40));
  assert.equal(release.dirty, false);
  assert.equal(release.dirty, false);
  assert.deepEqual(commands, ['rev-parse', 'status'], 'the status is read once, when dirty is first asked, and held');
  assert.equal(readRelease(process.cwd(), () => { throw new Error('no git'); }).commit, null, 'a checkout that names no commit reads no status');
});

test('integration:pinned-clipath-restarts-once — actual loaded code wins over cliPath; an unchanged mismatch survives two starts without another restart and appears once on Home', async () => {
  const root = await temporaryDirectory('pinned-cli');
  await gitRepo({ root });
  const credentials = await temporaryDirectory('pinned-cli-credentials');
  const old = await gitRepo({ root: join(root, 'old'), files: { 'bin/mainworks.mjs': '// old' } });
  const served = await gitRepo({ root: join(root, 'served'), files: { 'bin/mainworks.mjs': '// served' } });
  await mkdir(join(old.root, '.mainworks'));
  await symlink(served.root, join(old.root, '.mainworks/cli-current'));
  await mkdir(join(root, '.mainworks'));
  await writeFile(join(root, '.mainworks/deploy.json'), JSON.stringify({ tip: served.head, failed: null, reason: null, at: new Date().toISOString() }));
  const { config, effects } = loopFixture({ config: { url: baseUrl, cliPath: join(old.root, 'bin/mainworks.mjs'), credentialFile: join(credentials, 'coordinator.token'), run: { handoverMinutes: 0 } } });
  const production = daemonEffects(root, config, { snapshot: async () => ({ work: [], now: new Date().toISOString() }), mutate: async () => ({}) });
  assert.equal(production.loadedRelease?.commit, readRelease(process.cwd()).commit, 'loaded identity comes from running code, not the pinned config');
  const construct = () => daemonEffects(root, config, { snapshot: async () => ({ work: [], now: new Date().toISOString() }), mutate: async () => ({}) });
  assert.equal(construct().loadedRelease, production.loadedRelease, 'the running release is read once per process, not once per construction');
  let restarts = 0;
  const start = async (commit: string, fail = false) => {
    const state = await readDaemonState(root, config);
    const host = new EventEmitter() as unknown as NodeJS.Process;
    let cycles = 0;
    const result = await runDaemon(config, state, { ...effects, loadedRelease: { commit, dirty: false }, persist: value => writeDaemonState(config, value),
      snapshot: () => {
        const line = daemonSummary(state, Date.now(), 20_000).pinnedCli;
        return api('work-snapshot?view=coordination', {
          [loopPresenceHeader]: '20', 'X-Mainworks-Loop-Pinned-Cli': line ? encodeLoopCheckoutTrust(line) : 'off',
        });
      } },
      { once: fail, intervalMs: 20_000, identity: { pid: process.pid, host: 'machine-a' }, process: host, signals: ['SIGUSR2'],
        delay: async () => { if (++cycles === 5) host.emit('SIGUSR2'); },
        root, log: () => {}, deployUnit: () => null, restartLoop: async () => { restarts++; if (fail) throw new Error('supervisor unavailable'); } });
    assert.equal(result.failed.length, 0, 'every loop cycle completes');
    assert.equal(result.cycles.length, fail ? 1 : 5);
    return daemonSummary(await readDaemonState(root, config), Date.now(), 20_000);
  };
  await start(served.head);
  assert.equal(restarts, 0, 'an old configured cliPath alone does not restart current code');
  await start(old.head, true);
  const beforeTwoStarts = restarts;
  await start(old.head);
  assert.equal(restarts, 2, 'a failed restart request can retry');
  const status = await start(old.head);
  assert.equal(restarts, 2, 'the next start does not request the same restart again');
  assert.equal(restarts - beforeTwoStarts, 1, 'two starts and ten full cycles request at most one restart');
  assert.ok(status.pinnedCli?.includes(config.cliPath));
  assert.ok(status.pinnedCli?.includes(served.head));
  assert.equal((await masterStatusReport(root, config, api, async () => '')).pinnedCli, status.pinnedCli, 'master status carries the same line');
  const html = renderToStaticMarkup(React.createElement(HomeStatus, { work: [], status: await api('status'), now: Date.now(), setView: () => {}, setSelected: () => {} }));
  assert.equal(html.split('data-pinned-cli').length - 1, 1, 'Home renders one line');
  assert.ok(html.includes(config.cliPath));
  assert.ok(html.includes(served.head));
  assert.equal((await start(served.head)).pinnedCli, null, 'adopting the release clears the warning and retry record');
  assert.equal((await api('status')).setup.pinnedCli, null, 'the live report clears on recovery');
  await start(old.head);
  assert.equal(restarts, 3, 'a later regression may try once again');
  await start(old.head);
  await writeFile(loopRestartRequestPath(config), 'requested');
  await start(old.head);
  assert.equal(restarts, 4, 'an explicit restart remains available while automatic restarts are suppressed');
  await writeFile(loopRestartRequestPath(config), 'requested');
  await start(old.head, true);
  await start(old.head);
  assert.equal(restarts, 5, 'a refused explicit restart does not re-enable the unchanged automatic restart');
});

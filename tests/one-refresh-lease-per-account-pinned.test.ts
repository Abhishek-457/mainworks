import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { alignLoopUnit } from '../src/install/loop-unit.js';
import { deployUnitText, loopUnitText } from '../src/install/loop-unit-files.js';
import { legacyLoopUnit } from '../src/install/units.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5682: the packaged example is installed by hand as mainworks-master.service with no units record.
// Since the rename an unrecorded install resolved only the old-name loop unit, so the loop's alignment
// read the hand-copied unit as "not installed" and never added its login-home lease service.
async function handCopiedInstall(label: string) {
  const dir = await temporaryDirectory(label);
  const home = join(dir, 'home');
  const unitDir = join(home, '.config', 'systemd', 'user');
  await mkdir(unitDir, { recursive: true });
  const repo = await gitRepo({ label: `${label}-repo`, files: { 'README.md': 'hello\n' } });
  const cliPath = join(repo.root, 'bin', 'mainworks.mjs');
  await mkdir(join(repo.root, 'bin'), { recursive: true });
  await writeFile(cliPath, '#!/usr/bin/env node\n', { mode: 0o755 });
  await mkdir(join(repo.root, '.mainworks'), { recursive: true, mode: 0o700 });
  await writeFile(join(repo.root, '.mainworks', 'master.json'), JSON.stringify({
    version: 1, url: 'http://127.0.0.1:1', hostId: 'hand-copied', masterAgentName: 'master-a',
    repository: 'owner/fixture-repo', baseBranch: 'main', credentialFile: join(dir, 'master.token'),
    cliPath, workers: [], reviewers: [], producers: [], run: { intervalSeconds: 20 },
  }), { mode: 0o600 });
  // The owner follows the example's instructions: copy it, then point WorkingDirectory and ExecStart at the checkout.
  const input = { root: repo.root, cliPath, repository: 'owner/fixture-repo', intervalSeconds: 20 };
  const line = (key: string) => loopUnitText(input).split('\n').find(entry => entry.startsWith(`${key}=`))!;
  const example = await readFile(new URL('../examples/master/mainworks-master.service', import.meta.url), 'utf8');
  await writeFile(join(unitDir, 'mainworks-master.service'), example.replace(/^WorkingDirectory=.*$/m, line('WorkingDirectory')).replace(/^ExecStart=.*$/m, line('ExecStart')));
  const systemctl: string[][] = [];
  const host = { home, platform: 'linux' as const, temporaryDirectories: [], run: (cmd: string, args: string[]) => {
    if (cmd !== 'systemctl') return '';
    systemctl.push(args);
    return args.includes('is-enabled') ? 'enabled\n' : args.includes('is-active') ? 'active\n' : '';
  } };
  return { unitDir, input, host, systemctl };
}

test('unit:one-refresh-lease-per-account-pinned — a hand-copied mainworks-master.service with no units record is aligned and gains its login-home lease service', async () => {
  const { unitDir, input, host, systemctl } = await handCopiedInstall('gy-5682-example');
  const aligned = await alignLoopUnit(input, host);

  assert.equal(aligned.unitPath, join(unitDir, 'mainworks-master.service'), 'the hand-copied unit is the install loop unit');
  assert.equal(aligned.wrote, 'updated', 'the example text is rewritten to the running configuration');
  assert.equal(await readFile(aligned.unitPath, 'utf8'), loopUnitText(input));
  assert.equal(await readFile(join(unitDir, 'mainworks-deploy.service'), 'utf8'), deployUnitText(input), 'the deploy unit beside it is written');
  assert.match(await readFile(join(unitDir, 'mainworks-login-home.service'), 'utf8'), /host login-home serve/);
  assert.ok(systemctl.some(args => args.includes('enable') && args.includes('--now') && args.includes('mainworks-login-home.service')), 'the login-home service is enabled and started');
  assert.equal(existsSync(join(unitDir, legacyLoopUnit)), false, 'no old-name loop unit is written beside it');
});

test('unit:one-refresh-lease-per-account-pinned — an unrecorded install with the old-name loop unit keeps it', async () => {
  const { unitDir, input, host } = await handCopiedInstall('gy-5682-old-name');
  await writeFile(join(unitDir, legacyLoopUnit), loopUnitText(input));
  const aligned = await alignLoopUnit(input, host);
  assert.equal(aligned.unitPath, join(unitDir, legacyLoopUnit), 'the old-name unit stays the install loop unit');
});

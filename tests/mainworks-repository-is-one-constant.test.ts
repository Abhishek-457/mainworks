import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedTestEnvironment } from '../src/cli/test-isolation.js';
import { stepEnvironment } from '../src/e2e/steps.js';
import { trialEnvironment } from '../src/merge-writer/trial-environment.js';
import { imageRepository, mainworksRepository, mainworksUpstreamUrl } from '../src/release.js';
import { shippedScenarioRevisions } from '../src/scenarios.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5582: Mainworks's own repository is one constant beside imageRepository, so no environment,
// origin remote or package.json can change it or leave it missing.

const proof = 'unit:mainworks-repository-is-one-constant';
const root = fileURLToPath(new URL('..', import.meta.url));
const read = (checkout: string, environment: NodeJS.ProcessEnv) => execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e',
  `const m = await import('./src/release.ts'); console.log(m.mainworksRepository, m.mainworksUpstreamUrl);`], { cwd: checkout, encoding: 'utf8', env: environment }).trim();

test(`${proof} — the repository is cryptob1/mainworks, the image repository's owner/name`, () => {
  assert.equal(mainworksRepository, 'cryptob1/mainworks');
  assert.equal(`ghcr.io/${mainworksRepository}`, imageRepository);
  assert.equal(mainworksUpstreamUrl, 'https://github.com/cryptob1/mainworks');
  assert.ok(shippedScenarioRevisions('Cryptob1/Mainworks').length > 0, 'the install managing it seeds the shipped scenarios');
  assert.equal(shippedScenarioRevisions('owner/other').length, 0, 'another repository seeds none');
});

test(`${proof} — no environment variable, origin remote or package.json changes it`, { timeout: 60_000 }, async () => {
  const checkout = await temporaryDirectory('repository-one-constant', process.cwd());
  for (const name of ['src', 'bin']) await cp(join(root, name), join(checkout, name), { recursive: true, verbatimSymlinks: true });
  execFileSync('git', ['init', '-q', checkout]);
  const expected = 'cryptob1/mainworks https://github.com/cryptob1/mainworks';
  assert.equal(read(checkout, process.env), expected, 'a checkout with no origin and no package.json');
  assert.equal(read(checkout, { ...process.env, MAINWORKS_UPSTREAM_REPOSITORY: 'Owner/Stamped' }), expected, 'a stamped environment');
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'git@github.com:Some-Owner/Some.Repo.git']);
  assert.equal(read(checkout, process.env), expected, 'another origin remote');
});

test(`${proof} — trials, test runs and E2E steps hand no repository down`, () => {
  const planted = { PATH: '/usr/bin', MAINWORKS_UPSTREAM_REPOSITORY: 'another/install', MAINWORKS_TOKEN: 'secret' };
  const trial = trialEnvironment(planted), tests = isolatedTestEnvironment(planted);
  assert.ok(!('MAINWORKS_UPSTREAM_REPOSITORY' in trial) && !('MAINWORKS_TOKEN' in trial), 'the trial gets neither the repository nor a credential');
  assert.ok(!('MAINWORKS_UPSTREAM_REPOSITORY' in tests) && !('MAINWORKS_TOKEN' in tests), 'nor do the tests');
  assert.deepEqual(stepEnvironment('http://target', {}, planted), { PATH: '/usr/bin', TARGET_URL: 'http://target' });
});

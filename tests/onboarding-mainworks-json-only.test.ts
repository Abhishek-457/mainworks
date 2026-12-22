import { oldRepositoryConfigName } from '../bin/legacy-names.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyProposal, onboardingServe, scanProposal } from '../src/repository-setup.js';
import { isPlaceholderServe, onboardingBranch, onboardingCaseId, onboardingWorkRequest } from '../src/model/onboarding-work.js';
import { publishOnboarding } from '../src/up.js';
import { runTrialE2eCases } from '../src/merge-writer/e2e-trial.js';
import { withEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

async function onboardingFixture(label: string, initialDeclaration: string) {
  const root = await temporaryDirectory(`onboarding-${label}`);
  const origin = await temporaryDirectory(`onboarding-${label}-origin`);
  const home = await temporaryDirectory(`onboarding-${label}-home`);
  const configHome = await temporaryDirectory(`onboarding-${label}-config`);
  const environment = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: environment, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--bare', '-q', '-b', 'main', origin);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', origin);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: `fixture-${label}`, version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2));
  await writeFile(join(root, initialDeclaration), JSON.stringify({ risk: { sensitive: [{ rule: 'config', glob: 'config/**' }] } }, null, 2));
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'initial');
  git('push', '-q', 'origin', 'main');
  const run = (program: string, args: string[], env?: Record<string, string>) => program === 'gh'
    ? 'main\n'
    : execFileSync(program, args, { cwd: root, encoding: 'utf8', env: { ...environment, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  return { root, origin, configHome, git, run };
}

async function runOnboardingFlow(declaration: string) {
  const other = declaration === 'mainworks.json' ? oldRepositoryConfigName : 'mainworks.json';
  const { root, origin, configHome, git, run } = await onboardingFixture(declaration.replace('.json', ''), declaration);

  // 1. init --scan --apply (scanProposal + applyProposal)
  const proposal = await scanProposal(root, { url: 'http://127.0.0.1:4100' });
  const applied = await applyProposal(root, proposal, { url: 'http://127.0.0.1:4100' });
  assert.equal(applied.delivery?.file, declaration, `applySetup reports ${declaration}`);
  assert.equal(applied.delivery?.serve, true, 'onboarding writes the placeholder serve when no previewable app is declared');
  assert.equal(existsSync(join(root, declaration)), true, `${declaration} exists after apply`);
  assert.equal(existsSync(join(root, other)), false, `${other} must never be created`);
  assert.ok(applied.applied.some(line => line.includes(declaration)), `applied summary names ${declaration}: ${JSON.stringify(applied.applied)}`);
  assert.ok(!applied.applied.some(line => line.includes(other)), `applied summary never names ${other}: ${JSON.stringify(applied.applied)}`);

  const parsed = JSON.parse(await readFile(join(root, declaration), 'utf8'));
  assert.deepEqual(parsed.e2e?.serve, onboardingServe);
  assert.equal(isPlaceholderServe(parsed.e2e?.serve), true);

  // 2. mainworks up's publishOnboarding
  const published = await withEnv({ MAINWORKS_CONFIG_HOME: configHome }, () =>
    publishOnboarding(root, `owner/fixture-${declaration.replace('.json', '')}`, run));
  assert.ok(published?.commit, 'publishOnboarding created an onboarding commit');
  assert.match(git('ls-remote', origin, `refs/heads/${onboardingBranch}`), new RegExp(published.commit));
  const committedFiles = git('diff-tree', '--no-commit-id', '--name-only', '-r', published.commit).split('\n').filter(Boolean);
  assert.ok(committedFiles.includes(declaration), `onboarding commit includes ${declaration}: ${JSON.stringify(committedFiles)}`);
  assert.ok(!committedFiles.includes(other), `onboarding commit never includes ${other}: ${JSON.stringify(committedFiles)}`);
  assert.equal(existsSync(join(root, other)), false, `publishOnboarding never creates ${other}`);

  // 3. onboarding placeholder serve answers GET / for served-head
  const results = await runTrialE2eCases({
    worktree: root,
    mergeSha: published.commit,
    proofs: [`e2e:${onboardingCaseId}`],
    env: { PATH: process.env.PATH! },
    scratch: root,
    budgetMs: 30_000,
    holds: async path => existsSync(join(root, path)),
    log: () => {},
  });
  assert.deepEqual(
    results.map(entry => ({ case: entry.case, executed: entry.executed, failed: entry.failed })),
    [{ case: onboardingCaseId, executed: 1, failed: 0 }],
    `placeholder serve must pass ${onboardingCaseId} for ${declaration}: ${JSON.stringify(results)}`,
  );

  // 4. onboarding work request names the declaration in force
  const request = onboardingWorkRequest(published.commit, ['test'], onboardingCaseId, declaration);
  assert.ok(request.description.includes(declaration), `description names ${declaration}`);
  assert.ok(request.criteria[0]!.text.includes(declaration), `AC-1 names ${declaration}`);
}

test('unit:onboarding-mainworks-json-only — onboarding works end to end with only mainworks.json and with only the earlier declaration name', async () => {
  await runOnboardingFlow('mainworks.json');
  await runOnboardingFlow(oldRepositoryConfigName);

  // Legacy placeholder serve command already committed in existing repositories is still recognized.
  const legacyCommand = `node -e "require('http').createServer((request,response)=>{response.setHeader('content-type','application/json');response.end(require('fs').readFileSync('${oldRepositoryConfigName}'))}).listen(43911,'127.0.0.1')"`;
  assert.equal(isPlaceholderServe({ command: legacyCommand }), true, 'legacy placeholder serve remains recognized');
});

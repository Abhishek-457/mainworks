import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { git, gitRepo } from './helpers/git-repo.js';
import { runTests } from './helpers/run-tests.js';

// GY-5711: the post-verify sweep of 57f083cb4ec1 failed browser-tests/seeded/GY-5616.spec.ts at its Setup check:
// `toContainText('Project onboarded')` read `shopfloor/storefront-platform is not onboarded yet`. The sweep runs the suite in a
// trial checkout that holds the commit detached, with no branch or remote ref naming main, and the plane read the declaration
// only at main. GY-5685 (merged after that commit) reads it at the commit the checkout holds. This pin runs the real spec with
// every git read the plane makes answered by such a checkout: the real mainworks.json, committed, HEAD detached, no refs.
test('unit:test-browser-tests-seeded-gy-5616-spec-ts-pinned — GY-5616\'s pages pass in a ref-less detached checkout', async () => {
  const { root } = await gitRepo({ label: 'gy-5616-sweep-checkout', files: { 'mainworks.json': readFileSync(new URL('../mainworks.json', import.meta.url), 'utf8') } });
  git(root, 'checkout', '-q', '--detach', 'HEAD');
  for (const ref of git(root, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean)) git(root, 'update-ref', '-d', ref);
  assert.equal(git(root, 'for-each-ref'), '', 'the checkout carries no ref');
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/seeded/GY-5616.spec.ts', '--reporter=line'],
    environment: { ...process.env, GIT_DIR: `${root}/.git`, GIT_WORK_TREE: root },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

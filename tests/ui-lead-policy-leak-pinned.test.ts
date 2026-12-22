import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { filingRefusal } from '../src/model-boundary/user-facing.js';
import { setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { setProjectDelivery } from '../src/model-boundary/project-applications.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5061: the post-verify sweep of b4e2b079 failed browser-tests/ui-lead.spec.ts — its fixture
// create was refused "e2e:fixture has no way to serve a head". Playwright runs several spec files in
// one worker process, and the repository policy is read once per process. tests-list-one-screen
// pointed MAINWORKS_REPOSITORY_ROOT at a bare temporary directory with patchEnv, the policy was read
// there (no mainworks.json, so no serve declaration), and restoring the variable left that policy in
// force for every later spec in the worker. pointRepositoryRoot forgets the policy on the way in and
// out; a browser spec that points the root must go through it.
const withE2eProof = { type: 'chore', criteria: [{ proofs: ['e2e:fixture'] }] };

test('unit:test-browser-tests-ui-lead-spec-ts-pinned — a spec that points the repository root at a bare directory leaves later creates judged by the checkout\'s own policy, and no browser spec points it with a bare patchEnv', async () => {
  setRepositoryPolicy(null); setProjectDelivery(null);
  assert.equal(filingRefusal(withE2eProof), null, 'the checkout declares how a head is served');
  const bare = await temporaryDirectory('ui-lead-policy-leak');
  const restore = pointRepositoryRoot(bare);
  try {
    assert.match(filingRefusal(withE2eProof) ?? '', /has no way to serve a head/, 'inside the pointed root, its own (empty) policy is judged');
  } finally { restore(); }
  assert.equal(filingRefusal(withE2eProof), null, 'after the restore, a create with an e2e proof is judged by the checkout again');

  const bareRootPatches = readdirSync('browser-tests', { recursive: true, encoding: 'utf8' })
    .filter(file => /\.(ts|mts|js|mjs)$/.test(file))
    .filter(file => /patchEnv\(\{[^}]*MAINWORKS_REPOSITORY_ROOT/.test(readFileSync(join('browser-tests', file), 'utf8')));
  assert.deepEqual(bareRootPatches, [], 'point MAINWORKS_REPOSITORY_ROOT with pointRepositoryRoot (tests/helpers/repository-root.ts), so the policy read there does not outlive the spec');
});

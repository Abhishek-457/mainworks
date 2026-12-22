import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { pinningProof } from '../src/daemon/control-plane.js';
import { mainworksRepository } from '../src/release.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5595: a failing tests/X-pinned.test.ts already fails on base, so it is its own proof: the gate's filing binds
// unit:X-pinned and never asks for a tests/X-pinned-pinned.test.ts copy. A failing tests/X.test.ts still binds unit:X-pinned.

/** The proofs of each criterion of the item the batch gate's own port files for `key`, in Mainworks and in a managed repository. */
async function filedProofs(key: string, repository: string) {
  const filed: { criteria: { proofs: string[] }[] }[] = [];
  const reads = mergeWriterReadsFixture({
    // The gated repository runs its unit tests with npm test, as Mainworks does.
    git: async args => args[0] === 'show' && args[1]!.endsWith(':package.json') ? JSON.stringify({ scripts: { test: 'node --test' } }) : '', gate: { root: '/gate', repository },
    createWork: async item => { filed.push(item as { criteria: { proofs: string[] }[] }); return { key: 'GY-1' }; },
  });
  await batchGatePorts(reads, []).file({ key, title: `Known red on main: ${key.slice(key.indexOf(':') + 1)}`, description: 'Red.' });
  assert.equal(filed.length, 1);
  return filed[0]!.criteria.map(criterion => criterion.proofs);
}

test('unit:pinning-proof-reuses-pinned — a failing -pinned test is bound as its own proof; any other failing test still binds a new -pinned test', async () => {
  for (const repository of [mainworksRepository, 'hello-huck/huck']) {
    assert.deepEqual((await filedProofs('known-red:test:tests/locked-read-pinned.test.ts', repository))[0], ['unit:locked-read-pinned'], `${repository}: the failing pin is the proof`);
    assert.deepEqual((await filedProofs('flake:test:tests/locked-read-pinned.test.ts', repository))[0], ['unit:locked-read-pinned'], `${repository}: a flaky pin is the proof`);
    assert.deepEqual((await filedProofs('known-red:test:tests/locked-read.test.ts', repository))[0], ['unit:locked-read-pinned'], `${repository}: any other test asks for a new pin`);
  }
  // A managed repository's new case is named like the pinning proof: the pin's own name, never X-pinned-pinned.
  assert.deepEqual((await filedProofs('known-red:test:tests/locked-read-pinned.test.ts', 'hello-huck/huck'))[1], ['manual:batch-gate-repaired', 'e2e:locked-read-pinned']);
  // Only a test file named -pinned is its own proof: an e2e case or check whose name ends in -pinned is not a unit test.
  assert.equal(pinningProof('diagnostic:e2e:sign-in-pinned'), 'unit:e2e-sign-in-pinned-pinned');
  assert.equal(pinningProof('known-red:test:secret-scan-pinned'), 'unit:test-secret-scan-pinned-pinned');
});

test('unit:pinning-proof-reuses-pinned — no -pinned-pinned test on main only reruns its -pinned file', () => {
  // Each one left asserts something its -pinned file does not; the one that only reran its pin is deleted, and no new copy is filed.
  const kept = [
    'browser-burst-cause-pinned-pinned.test.ts',
    'e2e-lead-conversation-above-fold-pinned-pinned.test.ts',
    'locked-read-pinned-pinned.test.ts',
    'smoke-installed-masters-compiled-pinned-pinned.test.ts',
    'ssh-reset-loglevel-pinned-pinned.test.ts',
    'test-browser-tests-master-worker-terminology-spec-ts-pinned-pinned.test.ts',
    'test-browser-tests-task-shows-evidence-spec-ts-pinned-pinned.test.ts',
  ];
  const copies = readdirSync(fileURLToPath(new URL('.', import.meta.url))).filter(name => name.endsWith('-pinned-pinned.test.ts')).sort();
  assert.deepEqual(copies.filter(name => !kept.includes(name)), [], 'a -pinned-pinned copy that duplicates its pin');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { gitRepo } from './helpers/git-repo.js';
import { sanitizedPinSuccessors, sanitizedRevision } from './helpers/sanitized-revision.js';

// #6124 follow-up: the fixture that re-quotes the `worker-east` key sanitization unquoted in the two
// pinned release commits. Built with real git plumbing over a real scratch store: only that one
// literal key changes, the file mode is preserved, the parent is the pinned commit, and the
// repository's own refs stay untouched.
const file = 'src/host-shim.ts';
const absent = 'f'.repeat(40), alsoAbsent = 'e'.repeat(40);

const helpers = `export const verbs = {
  'worker-west': 'west',
  worker-east: 'east',
};
`;

test('unit:sanitized-revision — a known sanitized pin is corrected inside the scratch store, changing only that one key', async () => {
  const { root, git, head } = await gitRepo({ label: 'sanitized-revision', files: { [file]: helpers, 'src/other.ts': 'export const kept = true;\n' } });
  const corrected = sanitizedRevision(root, head, { [head]: head });
  assert.notEqual(corrected, head, 'the fixture produced a corrected revision');
  assert.match(git('log', '--format=%an <%ae> %cn <%ce>', '-1', corrected), /^t <t@t> t <t@t>$/, 'the corrected commit carries the fixture identity');
  assert.equal(git('rev-parse', `${corrected}^`), head, 'the pinned commit is the corrected commit\'s parent');

  // Exactly one file differs from the pinned tree, and only that one literal key inside it.
  const diff = git('diff', '--unified=0', head, corrected);
  assert.equal(diff.split('\n').filter(line => /^[+-]/.test(line) && !/^[+-]{3}/.test(line)).join('\n'),
    `-  worker-east: 'east',\n+  'worker-east': 'east',`, 'only the one key line changed');
  assert.equal(git('diff', '--name-only', head, corrected), file, 'only src/host-shim.ts changed');
  const treeMode = git('ls-tree', corrected, '--', file).split('\t')[0].split(' ')[0];
  assert.equal(treeMode, git('ls-tree', head, '--', file).split('\t')[0].split(' ')[0], 'the file mode is preserved');

  // The rest of the tree is byte-identical, including files beside the fixed one.
  assert.equal(git('cat-file', 'blob', `${corrected}:src/other.ts`).replace(/\n$/, ''), 'export const kept = true;', 'the other file is byte-identical');
  const correctedBlob = git('cat-file', 'blob', `${corrected}:${file}`);
  assert.ok(correctedBlob.includes("'worker-east': 'east',") && !/(?<!')worker-east:(?!')/.test(correctedBlob),
    'the corrected blob carries the quoted key and no unquoted one');

  // The repository's own refs were never touched, and the corrected commit is a dangling fixture commit.
  assert.equal(git('rev-parse', 'HEAD'), head, 'the store\'s own ref still names the pinned commit');
  assert.equal(sanitizedRevision(root, head, { [head]: head }), corrected, 'the correction is stable across calls');
  assert.equal(sanitizedRevision(root, absent, { [absent]: head }), corrected, 'a pre-#6124 pin gone from the store is corrected through its exact mapped successor');
});

test('unit:sanitized-revision — a pin whose key is already quoted, explicit custom revisions, and pre-#6124 pins pass through', async () => {
  const { root, head } = await gitRepo({ label: 'sanitized-revision-clean', files: { [file]: "export const verbs = { 'worker-west': 'w', 'worker-east': 'e' };\n" } });

  // The mapped successor over a tree that needs no fix (e.g. #6124's fix landed in the tree): unchanged.
  assert.equal(sanitizedRevision(root, head, { [head]: head }), head, 'a mapped pin with nothing to fix stands as it is');

  // An explicit custom revision is never rewritten.
  assert.equal(sanitizedRevision(root, head), head, 'an unknown revision passes through untouched');

  // A pre-#6124 pin still present in the store stands as written; gone from the store, it is served by its exact
  // mapped successor; with neither present it passes through, so the checkout fails naming it rather than silently.
  assert.equal(sanitizedRevision(root, head, { [head]: absent }), head, 'a present pre-#6124 pin is used as written');
  assert.equal(sanitizedRevision(root, absent, { [absent]: head }), head, 'an absent pre-#6124 pin is served by its mapped successor');
  assert.equal(sanitizedRevision(root, absent, { [absent]: alsoAbsent }), absent, 'a pin whose successor is absent too passes through unchanged');

  // The shipped mapping is #6124's, literally.
  assert.deepEqual(sanitizedPinSuccessors, {
    'bf767934126052b8d8e0258d4d3ce992e54a4036': '670c7bb0ad77addce63be41931b639ee2aaf6e79',
    '65a4cc1f52eeead8acf4fb3e1798d0b1988b57b4': '41c08086287132208788d158861353f4d062b7f7',
  });
});

test('unit:sanitized-revision — a tree without exactly one unquoted key is refused', async () => {
  const { root, head } = await gitRepo({ label: 'sanitized-revision-strict', files: { [file]: 'export const verbs = { worker-east: 1, worker-east: 2 };\n' } });
  assert.throws(() => sanitizedRevision(root, head, { [head]: head }), /holds 2 unquoted worker-east: keys.*expected exactly 1/,
    'the strict occurrence check refuses anything but exactly one occurrence');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { legacyName as legacy } from '../bin/legacy-names.mjs';
import { legacyReferences, tracked } from './no-legacy-references.test.js';

// GY-5674: unit:no-legacy-references exempted only the migration module, so the owner-approved
// tests/old-names.txt, the historical file it records and its allowed names failed it on main.
test(`unit:no-legacy-references-pinned — the allowlist and the historical files it records are exempt; any other path naming the old name is reported`, () => {
  const paths = tracked();
  for (const path of ['bin/legacy-names.mjs', 'tests/old-names.txt', 'design/map/reference.html']) assert.ok(paths.includes(path), `${path} is tracked`);
  assert.deepEqual(legacyReferences(paths), []);
  assert.deepEqual(legacyReferences([...paths, `bin/${legacy}.mjs`]), [`bin/${legacy}.mjs`]);
});

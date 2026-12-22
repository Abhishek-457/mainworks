import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5317: GY-5239 introduced migrateOldNames before `up` and `master`, which moves
// `deploy/build`'s legacy state directory to `deploy/build/.mainworks` (leaving the old
// name as a compatibility symlink) and rewrites `master.json`'s `cliPath` to `bin/mainworks.mjs`.
// `tests/clean-host-npx-up.test.ts` still asserted the pre-migration state directory and
// launcher name, causing `e2e:clean-host-npx-up` to fail on main.
// Run the real `tests/clean-host-npx-up.test.ts` entrypoint to pin the fix.
test('unit:e2e-clean-host-npx-up-pinned — clean-host-npx-up passes with the migrated .mainworks release tree and bin/mainworks.mjs launcher', { timeout: 900_000 }, async () => {
  const result = await runTests({
    args: ['tests/clean-host-npx-up.test.ts'],
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, output);
  assert.match(output, /e2e:clean-host-npx-up/, output);
  assert.match(output, /\bpass 1\b/, output);
  assert.match(output, /\bfail 0\b/, output);
});

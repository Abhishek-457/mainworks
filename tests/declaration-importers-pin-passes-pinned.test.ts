import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// GY-5669: the rename merge swapped the names in the declaration-importers pin, so it expected the former name
// probed and absent although the trial stops at mainworks.json; the pin failed every full run on main.
test('unit:declaration-importers-pin-passes — the declaration-importers pin passes against the trial it pins', () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const ran = spawnSync(process.execPath, ['--import', 'tsx', '--test', 'tests/small-change-selects-declaration-importers-pinned.test.ts'], { encoding: 'utf8', timeout: 240_000, env });
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`.slice(-2000));
  assert.match(ran.stdout, /# pass 1\b|ℹ pass 1\b/);
});

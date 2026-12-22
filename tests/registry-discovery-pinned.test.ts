import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';

/**
 * GY-5671: tests/registry-discovery.test.ts failed on every host with `pi` installed, because its
 * propose resolved installs from the host's PATH and pinned Pi's launch environment. It must pass
 * the same on every host: here it runs with a `pi` executable first on PATH.
 */
test('unit:registry-discovery-pinned — tests/registry-discovery.test.ts passes on a host with pi installed on PATH', async () => {
  const bin = join(await temporaryDirectory('registry-discovery-pinned'), 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // Without NODE_TEST_CONTEXT the child runs as its own test run and exits non-zero on a failure.
  const { NODE_TEST_CONTEXT: _parent, ...env } = process.env;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', 'tests/registry-discovery.test.ts'],
    { encoding: 'utf8', env: { ...env, PATH: `${bin}:${env.PATH ?? ''}` }, timeout: 120_000 });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`.slice(-4000));
});

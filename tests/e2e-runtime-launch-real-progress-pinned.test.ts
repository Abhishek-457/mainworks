import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5064: since GY-5004 a registry account that names no home reads its runtime's default login home under
// the user's home, and each live check on it is recorded under that home among the host's shared account
// records. runtime-screens' fallback fixture named no homes, so its fallback ran the machine's own opencode,
// and the next selection — the same run's second dispatch, or the next run in the same home, as the batch
// gate's sweep of b4e2b07 met — read that record and passed opencode-a over. The suite's runner gives each
// file its own records; the e2e case command runs bare, so a record outlives its run. A run of the file
// must pass, and leave nothing behind that holds the next run. Stripped of the fixture's homes and live
// check (workerRegistry in tests/runtime-screens.test.ts), the first run already fails: its second
// dispatch finds opencode-a held, as the sweep's run did.
const root = fileURLToPath(new URL('..', import.meta.url));

test('unit:e2e-runtime-launch-real-progress-pinned — the start-failure fallback tests pass, and pass again in a home that holds what the first run left', async () => {
  const home = await temporaryDirectory('runtime-screens-home');
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  const env = { ...rest, HOME: home, MAINWORKS_HOST_ACCOUNTS: join(home, '.gy', 'accounts') };
  const run = () => spawnSync(process.execPath, ['--import', 'tsx', '--test', 'tests/runtime-screens.test.ts'], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
  for (const attempt of [1, 2]) {
    const result = run();
    assert.equal(result.status, 0, `run ${attempt} in one home exited ${result.status}:\n${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /ℹ fail 0/, `run ${attempt}:\n${result.stdout}`);
  }
});

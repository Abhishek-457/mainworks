import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5127: since GY-5004 an account naming no home reads its runtime's default login home under the
// user's home, and its live check is recorded under that home among the host's shared account records.
// zai-rate-limit-notice's fixture registered pi-a and pi-b with home: null, so recording pi-a's
// exhaustion wrote an exhausted check for ~/.claude that observeAccount then read back for pi-b,
// exhausting both accounts and failing failover. Each account in the fixture must keep its own login
// home so the test passes and passes again in one shared HOME / MAINWORKS_HOST_ACCOUNTS.
const root = fileURLToPath(new URL('..', import.meta.url));

test('unit:zai-rate-limit-notice-pinned — zai-rate-limit-notice passes and repeats cleanly in one shared home', async () => {
  const home = await temporaryDirectory('zai-rate-limit-notice-home');
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  const env = { ...rest, HOME: home, MAINWORKS_HOST_ACCOUNTS: join(home, '.gy', 'accounts') };
  const run = () => spawnSync(process.execPath, ['--import', 'tsx', '--test', 'tests/zai-rate-limit-notice.test.ts'], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
  for (const attempt of [1, 2]) {
    const result = run();
    assert.equal(result.status, 0, `run ${attempt} in one home exited ${result.status}:\n${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /ℹ fail 0/, `run ${attempt}:\n${result.stdout}`);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const target = fileURLToPath(new URL('./sre-report-fault.test.ts', import.meta.url));

// GY-5615: GY-5025's rename rewrote the names tests/sre-report-fault.test.ts clears from its CLI's
// environment to the two it had just set (MAINWORKS_URL and MAINWORKS_TOKEN), so every CLI call that
// test made ran with no server and no credential, answered "Set MAINWORKS_TOKEN to your individual
// credential", and e2e:create-work-item failed on main. This runs that test the way the suite does,
// under a host that carries another credential: the one it hands its CLI must be the one that runs.
// The test it runs calls setupMaster, so, like it, this file stays on this machine.
test('unit:e2e-create-work-item-pinned — the SRE report-fault test passes under a host carrying another identity\'s token file, so its CLI runs as the identity the test hands it', { timeout: 240_000 }, async () => {
  // MAINWORKS_TOKEN_FILE outranks MAINWORKS_TOKEN, so a CLI that inherits this file is not the test's SRE identity.
  const directory = await temporaryDirectory('gy-5615-host-token-file');
  const tokenFile = join(directory, 'host.token');
  await writeFile(tokenFile, `host-token-${'h'.repeat(32)}\n`, { mode: 0o600 });

  const { NODE_TEST_CONTEXT: _context, ...host } = process.env;
  const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', target], { cwd: repoRoot, env: { ...host, MAINWORKS_TOKEN_FILE: tokenFile }, timeout: 220_000 })
    .then(({ stdout, stderr }) => ({ ok: true, stdout, stderr }), (error: any) => ({ ok: false, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }));

  assert.equal(result.ok, true, `tests/sre-report-fault.test.ts must run its CLI with the server and credential it sets:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^ok 1 - unit:sre-report-fault\b/m, result.stdout);
});

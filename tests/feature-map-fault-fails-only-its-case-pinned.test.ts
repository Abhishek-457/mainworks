import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// GY-5312: GY-5071 made a feature-map check already red on the verified commit a base break that
// verifies and is filed once, but feature-map-fault-fails-only-its-case still expected a placeholder
// serve on the base to hold the gate, so the full run failed it on every host. It now asserts the
// base break through the real gate and E2E runner; this runs it and fails on the base tip.
test('unit:feature-map-fault-fails-only-its-case-pinned — a placeholder serve on the verified commit verifies as a filed base break', { timeout: 240_000 }, async () => {
  const file = fileURLToPath(new URL('./feature-map-fault-fails-only-its-case.test.ts', import.meta.url));
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', file], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), env, maxBuffer: 16 * 1024 * 1024,
  }).catch((error: { stdout?: string; stderr?: string }) => assert.fail(`${error.stdout ?? ''}\n${error.stderr ?? ''}`));
  assert.match(stdout, /^# pass 2$/m, stdout);
  assert.match(stdout, /^# fail 0$/m, stdout);
  assert.match(stdout, /placeholder onboarding is a base break/, stdout);
});

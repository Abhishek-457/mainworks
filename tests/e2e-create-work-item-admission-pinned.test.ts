import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { defaultChildRun } from '../src/child-runner.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// docker: the child runs the full host-shim workload, including its local-only steps.
test('unit:e2e-create-work-item-pinned — waiting trials are admitted before their delayed remote writes', { timeout: 180_000 }, async () => {
  const directory = await temporaryDirectory('idle-admission-pin');
  const hook = join(directory, 'hold-writes.mjs');
  // Inject only the condition the old wait observes, into the real workload's scripts.
  // Its next phase releases localGo. Waiting for remote markers first deadlocks on base.
  // Keep this seam outside the fixed file so base reproduction runs the base's ordering.
  const barrier = `\${index >= 2 ? "while [ ! -e '" + localGo + "' ]; do sleep 0.02; done\\n" : ""}`;
  await writeFile(hook, `
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url.includes('/tests/idle-host-slots-reclaimed.test.ts')) {
    const source = String(loaded.source);
    const marker = "printf '\${key} remote";
    if (!source.includes(marker)) throw new Error('waiting-write seam was not found');
    loaded.source = source.replace(marker, ${JSON.stringify(barrier)} + marker);
    process.stdout.write('GY-5023: waiting-write barrier injected\\n');
  }
  return loaded;
}});
`);
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const output = await defaultChildRun(process.execPath, ['--import', 'tsx', '--import', hook, '--test', resolve('tests/idle-host-slots-reclaimed.test.ts')], { timeoutMs: 170_000, env });
  assert.match(String(output), /GY-5023: waiting-write barrier injected/);
});

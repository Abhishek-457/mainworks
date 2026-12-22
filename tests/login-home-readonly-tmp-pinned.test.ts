import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('integration:login-home-every-role-borrows — every fixture follows redirected TMPDIR', async () => {
  const redirected = await temporaryDirectory('login-home-redirected-tmp');
  const probe = join(redirected, 'probe.mjs'), records = join(redirected, 'directories.jsonl');
  // Observe real fixture creation without adding another filesystem sandbox. Every file the
  // target test writes is below one of these roots; borrowed runtime homes remain in /dev/shm.
  await writeFile(probe, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { resolve, sep } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const original = fs.promises.mkdtemp;
    fs.promises.mkdtemp = async (prefix, ...args) => {
      assert.ok(resolve(String(prefix)).startsWith(resolve(process.env.TMPDIR) + sep),
        'fixture escaped TMPDIR: ' + prefix);
      const directory = await original(prefix, ...args);
      fs.appendFileSync(${JSON.stringify(records)}, JSON.stringify(directory) + '\\n');
      return directory;
    };
    syncBuiltinESMExports();
  `);
  const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--import', 'tsx', '--import', probe, '--test', '--test-reporter=tap',
    'tests/login-home-every-role-borrows.test.ts',
  ], { env: { ...environment, TMPDIR: redirected }, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  assert.match(stdout, /# fail 0/);
  const directories: string[] = (await readFile(records, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(directories.filter(path => basename(path).includes('login-home-roles-')).length, 1);
  assert.equal(directories.filter(path => basename(path).includes('login-home-token-mask-')).length, 2);
});

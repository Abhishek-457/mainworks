import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);

async function runWithRedirectedTmpdir(testFile: string, allowedParents: (redirected: string) => string[]) {
  const redirected = await temporaryDirectory('gy4875-redirected-tmp', process.cwd());
  const probe = join(redirected, 'probe.mjs');
  const records = join(redirected, 'directories.jsonl');
  const allowed = allowedParents(redirected);
  await writeFile(probe, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { resolve, sep } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const allowed = ${JSON.stringify(allowed)}.map(path => resolve(path) + sep);
    const original = fs.promises.mkdtemp;
    fs.promises.mkdtemp = async (prefix, ...args) => {
      const target = resolve(String(prefix));
      assert.ok(!target.startsWith('/var/tmp/') && target !== '/var/tmp', 'fixture used /var/tmp: ' + prefix);
      assert.ok(!target.startsWith('/tmp/') && target !== '/tmp', 'fixture used /tmp: ' + prefix);
      assert.ok(allowed.some(root => target.startsWith(root)), 'fixture escaped redirected TMPDIR: ' + prefix);
      const directory = await original(prefix, ...args);
      fs.appendFileSync(${JSON.stringify(records)}, JSON.stringify(directory) + '\\n');
      return directory;
    };
    syncBuiltinESMExports();
  `);
  const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
  const { stdout } = await execFileAsync(process.execPath, [
    '--import', 'tsx', '--import', probe, '--test', '--test-reporter=tap', testFile,
  ], {
    env: { ...environment, TMPDIR: redirected, TMP: redirected, TEMP: redirected },
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const directories: string[] = (await readFile(records, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { redirected, stdout, directories };
}

test('integration:post-merge-review-launch — follows redirected TMPDIR outside /var/tmp and /tmp and names no /var/tmp path', async () => {
  const source = await readFile('tests/post-merge-review-launch.test.ts', 'utf8');
  assert.doesNotMatch(source, /\/var\/tmp/);
  const { redirected, stdout, directories } = await runWithRedirectedTmpdir('tests/post-merge-review-launch.test.ts', dir => [dir]);
  assert.match(stdout, /# fail 0/);
  assert.ok(directories.some(path => path.startsWith(redirected) && basename(path).includes('post-merge-launch-checkouts-')));
});

test('integration:private-root-trial-assets — outer scratch follows redirected TMPDIR outside /var/tmp and /tmp without hardcoding /var/tmp', async () => {
  const source = await readFile('tests/private-root-trial-assets.test.ts', 'utf8');
  assert.doesNotMatch(source, /temporaryDirectory\([^)]*\/var\/tmp/);
  const { redirected, stdout, directories } = await runWithRedirectedTmpdir('tests/private-root-trial-assets.test.ts', dir => [dir, process.cwd()]);
  assert.match(stdout, /# fail 0/);
  assert.ok(directories.some(path => path.startsWith(redirected) && basename(path).includes('outer-scratch-')));
});

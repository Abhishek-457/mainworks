import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// Run the entire real spec with its existing signed-in fixture's onRoute seam. The
// injected first board response is late on base and head alike; no host load or wait
// bounds change, and navigation, inverse actions and strip assertions all still run.
test('unit:keyboard-palette-pinned — every keyboard workload waits for the initial board response', async () => {
  await mkdir(resolve('.mainworks'), { recursive: true });
  const directory = await temporaryDirectory('keyboard-palette-pin', resolve('.mainworks'));
  const signedIn = resolve('browser-tests/signed-in.ts');
  await writeFile(join(directory, 'signed-in.ts'), `
    export * from ${JSON.stringify(signedIn)};
    import { openSignedIn as open } from ${JSON.stringify(signedIn)};
    export async function openSignedIn(page, options) {
      let pinned = false;
      return open(page, { ...options, onRoute: async (_route, path, _url, fallback) => {
        if (path === 'board' && !pinned) {
          pinned = true;
          console.log('pinned initial board response');
          await new Promise(resolve => setTimeout(resolve, 6_000));
        }
        await fallback();
      } });
    }
  `);
  const source = await readFile(resolve('browser-tests/keyboard-palette.spec.ts'), 'utf8');
  // Only relocate imports: every test body and assertion comes from the checked-in spec.
  await writeFile(join(directory, 'keyboard-palette.spec.ts'), source.replace(/from '\.\/([^']+)'/g,
    (_match, name: string) => `from ${JSON.stringify(name === 'signed-in' ? './signed-in' : resolve('browser-tests', name))}`));
  await writeFile(join(directory, 'playwright.config.ts'), `
    import base from ${JSON.stringify(resolve('playwright.config.ts'))};
    export default { ...base, testDir: '.', webServer: { ...base.webServer, cwd: ${JSON.stringify(process.cwd())} } };
  `);
  const result = await runTests({
    browser: true,
    args: ['--config', join(directory, 'playwright.config.ts'), '--workers=1'],
    stdio: 'pipe',
  });
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal((result.stdout.match(/pinned initial board response/g) ?? []).length, 4, 'each workload must exercise the late response');
  assert.match(result.stdout, /4 passed/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5096: on a loaded test machine the key after a g arrived more than two seconds later, and the
// g-prefix jump expired, so g m never opened Lead. The checked-in spec runs whole here, with every
// press of g followed by a 2.5 s pause — a slow host's gap — before the next key.
test('unit:e2e-keyboard-palette-pinned — g m, g w and g s jump however long the host takes to deliver the second key', async () => {
  await mkdir(resolve('.mainworks'), { recursive: true });
  const directory = await temporaryDirectory('keyboard-palette-slow-chord', resolve('.mainworks'));
  const signedIn = resolve('browser-tests/signed-in.ts');
  await writeFile(join(directory, 'signed-in.ts'), `
    export * from ${JSON.stringify(signedIn)};
    import { openSignedIn as open } from ${JSON.stringify(signedIn)};
    export async function openSignedIn(page, options) {
      const press = page.keyboard.press.bind(page.keyboard);
      page.keyboard.press = async (key, pressOptions) => {
        await press(key, pressOptions);
        if (key === 'g') { console.log('slow second key'); await page.waitForTimeout(2_500); }
      };
      return open(page, options);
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
  const result = await runTests({ browser: true, args: ['--config', join(directory, 'playwright.config.ts'), '--workers=1'], stdio: 'pipe' });
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal((result.stdout.match(/slow second key/g) ?? []).length, 4, 'every g jump in the spec must take the slow path');
  assert.match(result.stdout, /4 passed/);
});

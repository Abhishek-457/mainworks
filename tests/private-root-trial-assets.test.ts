import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChildProcessError, defaultChildRun } from '../src/child-runner.js';
import { trialEnvironment, trialHomeVariables } from '../src/merge-writer/trial-environment.js';
import { failureTail } from '../src/merge-writer/trial-log.js';
import { trialContainerWords } from '../src/merge-writer/trial-container.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

/** The same helper under the private root's installed dependencies and source. */
async function postgresHarness(allocation: string, root: string, modules = join(root, 'node_modules')) {
  const helpers = join(allocation, 'tests/helpers');
  await mkdir(helpers, { recursive: true });
  for (const name of ['postgres.ts', 'temp-dirs.ts']) await copyFile(new URL(`./helpers/${name}`, import.meta.url), join(helpers, name));
  for (const name of ['src', 'bin']) await symlink(join(root, name), join(allocation, name));
  await symlink(modules, join(allocation, 'node_modules'));
  await writeFile(join(allocation, 'package.json'), '{"type":"module"}');
  return join(helpers, 'postgres.ts');
}

test('integration:private-root-trial-assets — empty HOME reproduces the browser-cache fault, installed Chromium renders and declared Postgres libraries start a real database', { timeout: 90_000 }, async () => {
  const allocation = await temporaryDirectory('trial-assets', process.cwd());
  const home = join(allocation, 'home');
  await mkdir(home);
  const scratch = await temporaryDirectory('scratch', allocation);
  const postgresHelper = await postgresHarness(allocation, '/mainworks-harness');
  const outerScratch = await temporaryDirectory('outer-scratch');
  await writeFile(join(outerScratch, 'sentinel'), 'outside this boundary');
  // Match the canonical service launch: full inherited environment, host LANG,
  // and no interactive-shell LC_ALL override to hide unsupported image locales.
  const host = { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: undefined, LC_CTYPE: 'mainworks_UNSUPPORTED.UTF-8' };
  const environment = { ...trialEnvironment(host), ...trialHomeVariables(home, host, true), TMPDIR: scratch, TMP: scratch, TEMP: scratch, PATH: '/usr/local/bin:/usr/bin:/bin' };
  const wrapper = trialContainerWords([allocation]);
  const emptyCache = join(home, '.cache/ms-playwright');
  // Playwright resolves its registry at import time: reproduce the old environment in a fresh process.
  await assert.rejects(defaultChildRun('node', ['--input-type=module', '-e', `
    import { chromium } from '/mainworks-harness/node_modules/playwright/index.mjs';
    await chromium.launch({ headless: true });
  `], { cwd: allocation, wrapper, timeoutMs: 20_000, env: { ...environment, PLAYWRIGHT_BROWSERS_PATH: emptyCache } }),
  (error: any) => /Executable doesn't exist/.test(error.stderr) && error.stderr.includes(emptyCache));
  const output = await defaultChildRun('node', ['--import', '/mainworks-harness/node_modules/tsx/dist/loader.mjs', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { readFile, realpath, lstat, stat, statfs, writeFile, access } from 'node:fs/promises';
    import { dirname, join } from 'node:path';
    import { createRequire } from 'node:module';
    import { execFileSync } from 'node:child_process';
    import { chromium } from '/mainworks-harness/node_modules/playwright/index.mjs';
    import { startPostgres } from ${JSON.stringify(postgresHelper)};
    import pg from '/mainworks-harness/node_modules/pg/lib/index.js';
    assert.equal(process.env.LANG, 'C.UTF-8');
    assert.equal(process.env.LC_ALL, 'C.UTF-8');
    assert.equal(process.env.LC_CTYPE, undefined);
    await assert.rejects(access(${JSON.stringify(join(outerScratch, 'sentinel'))}), error => error.code === 'ENOENT');
    assert.match(execFileSync('rg', ['--version'], { encoding: 'utf8' }), /^ripgrep /);
    const varTmp = await stat('/var/tmp');
    assert.equal(varTmp.uid, process.getuid());
    assert.ok(varTmp.mode & 0o1000, 'private durable scratch is sticky');
    assert.notEqual((await statfs('/var/tmp')).type, 0x01021994, 'managed checkout scratch is disk-backed');
    await writeFile('/var/tmp/owned-scratch', 'writable');
    const installed = process.env.PLAYWRIGHT_BROWSERS_PATH;
    assert.equal(installed, '/opt/mainworks-browsers');
    assert.ok(chromium.executablePath().startsWith(installed + '/'));
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<h1>Installed pinned browser</h1>');
      assert.equal(await page.locator('h1').textContent(), 'Installed pinned browser');
      await page.screenshot({ path: 'browser.png' });
    } finally { await browser.close(); }
    const require = createRequire('/mainworks-harness/node_modules/embedded-postgres/dist/index.js');
    const packageRoot = dirname(dirname(require.resolve('@embedded-postgres/linux-' + process.arch)));
    const links = JSON.parse(await readFile(join(packageRoot, 'native/pg-symlinks.json'), 'utf8'));
    assert.ok(links.length > 0, 'the installed native package declares library links');
    for (const { source, target } of links) {
      assert.equal((await lstat(join(packageRoot, target))).isSymbolicLink(), true, target);
      assert.equal(await realpath(join(packageRoot, target)), await realpath(join(packageRoot, source)), target);
    }
    const database = await startPostgres();
    try {
      const client = new pg.Client({ connectionString: database.url });
      await client.connect();
      try { assert.equal((await client.query('select 3061::integer as value')).rows[0].value, 3061); }
      finally { await client.end(); }
    } finally { await database.stop(); }
    console.log('installed Chromium and native Postgres passed with private HOME and scratch');
  `], { cwd: allocation, wrapper, timeoutMs: 60_000, env: environment });
  assert.match(output, /installed Chromium and native Postgres passed/);
  assert.ok((await readFile(join(allocation, 'browser.png'))).length > 100);
});

test('integration:private-root-trial-assets — service-style unsupported host locale fails native initdb, canonical trial environment starts real Postgres', { timeout: 60_000 }, async () => {
  const allocation = await temporaryDirectory('trial-service-locale');
  const postgresHelper = await postgresHarness(allocation, new URL('..', import.meta.url).pathname, fileURLToPath(new URL('../../', import.meta.resolve('tsx'))));
  const rejectedDatabase = await temporaryDirectory('unsupported-locale', allocation);
  const home = await temporaryDirectory('home', allocation);
  const host = { ...process.env, LANG: 'mainworks_UNSUPPORTED.UTF-8', LC_ALL: undefined, LC_CTYPE: 'mainworks_UNSUPPORTED.UTF-8' };
  // An unknown locale reproduces the image's missing en_US even on hosts which
  // install en_US themselves. Exercise the installed native executable directly.
  const { default: binaries } = await import(new URL('./binary.js', import.meta.resolve('embedded-postgres')).href);
  const { initdb } = await binaries();
  await assert.rejects(defaultChildRun(initdb, ['--pgdata=' + rejectedDatabase, '--auth=trust'], { env: host }),
    (error: unknown) => error instanceof ChildProcessError && error.status === 1 && /invalid locale settings/.test(error.stderr));
  const environment: Record<string, string> = { ...trialEnvironment(host), ...trialHomeVariables(home, host), TMPDIR: allocation };
  assert.equal(environment.LANG, 'C.UTF-8');
  assert.equal(environment.LC_ALL, 'C.UTF-8');
  assert.ok(!('LC_CTYPE' in environment));
  const output = await defaultChildRun(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { startPostgres } from ${JSON.stringify(postgresHelper)};
    import pg from ${JSON.stringify(import.meta.resolve('pg'))};
    const database = await startPostgres();
    try {
      const client = new pg.Client({ connectionString: database.url });
      await client.connect();
      try {
        assert.equal((await client.query('select 3061::integer as value')).rows[0].value, 3061);
        assert.equal((await client.query('show server_encoding')).rows[0].server_encoding, 'UTF8');
      } finally { await client.end(); }
    } finally { await database.stop(); }
    console.log('service-style native Postgres passed');
  `], { cwd: allocation, env: environment, timeoutMs: 45_000 });
  assert.match(output, /service-style native Postgres passed/);
  assert.equal(host.LANG, 'mainworks_UNSUPPORTED.UTF-8');
  assert.equal(host.LC_ALL, undefined);
  assert.equal(host.LC_CTYPE, 'mainworks_UNSUPPORTED.UTF-8');
});

test('integration:private-root-trial-assets — bounded failure diagnostics retain the test and first child error before long stacks', () => {
  const output = '$ node tests/child.test.ts\n✖ failing tests:\n\ntest at tests/child.test.ts:12:1\n✖ child launches installed assets\n  Error: Executable does not exist in allocated-home cache\n' + '    at child (runner.ts:1:1)\n'.repeat(1000) + '\n[exit 1]\n';
  const diagnostic = failureTail([output], 1000);
  assert.ok(diagnostic.length <= 1000);
  assert.match(diagnostic, /test at tests\/child.test.ts:12:1/);
  assert.match(diagnostic, /child launches installed assets/);
  assert.match(diagnostic, /Executable does not exist in allocated-home cache/);
  assert.match(diagnostic, /\[exit 1\]/);
});

test('integration:private-root-trial-assets — a raw child startup error survives a long trailing stack', () => {
  const output = 'AssertionError [ERR_ASSERTION]: installed browser path differs\n' + '    at child (runner.ts:1:1)\n'.repeat(1000) + '\n[exit status 1]\n';
  const diagnostic = failureTail([output], 1000);
  assert.ok(diagnostic.length <= 1000);
  assert.match(diagnostic, /AssertionError \[ERR_ASSERTION\]: installed browser path differs/);
  assert.match(diagnostic, /\[exit status 1\]/);
});

test('integration:private-root-trial-assets — multiple long child commands retain each stderr and assertion in bounded reporter output', async () => {
  const directory = await temporaryDirectory('failure-reporter');
  const fixture = join(directory, 'failures.mjs');
  const runner = new URL('../src/child-runner.ts', import.meta.url).href;
  await writeFile(fixture, `
    import { test } from 'node:test';
    import assert from 'node:assert/strict';
    import { defaultChildRun } from ${JSON.stringify(runner)};
    for (const [name, message] of [
      ['installed browser', 'browserType.launch: Executable does not exist in allocated-home cache'],
      ['native Postgres', 'initdb: error: could not load library libicui18n.so.77']
    ]) test(name, async () => {
      const source = '// long inline asset setup\\n'.repeat(200) +
        'process.stderr.write(' + JSON.stringify(message + '\\n') + '); process.exit(1);';
      await defaultChildRun(process.execPath, ['-e', source]);
    });
    test('owned scratch assertion', () => {
      assert.equal('wrong owner', 'allocated owner', 'scratch must belong to the allocation');
    });
  `);
  let output = '';
  await assert.rejects(defaultChildRun(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=spec', fixture], {
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, FORCE_COLOR: '0', NODE_DISABLE_COLORS: '1' },
  }), (error: unknown) => {
    assert.ok(error instanceof ChildProcessError);
    assert.equal(error.status, 1);
    output = error.stdout;
    return true;
  });
  assert.ok(output.length > 20_000, 'the real reporter includes long invocations and inspected args');
  for (const outputs of [[output], [output, output]]) {
    const diagnostic = failureTail(outputs);
    assert.ok(diagnostic.length <= 4000);
    assert.equal(diagnostic.match(/test at /g)?.length, 3 * outputs.length);
    for (const name of ['installed browser', 'native Postgres', 'owned scratch assertion']) assert.ok(diagnostic.includes(name), name);
    for (const message of ['browserType.launch: Executable does not exist', 'initdb: error: could not load library',
      'scratch must belong to the allocation']) {
      assert.equal(diagnostic.split(message).length - 1, outputs.length, message);
    }
  }
});

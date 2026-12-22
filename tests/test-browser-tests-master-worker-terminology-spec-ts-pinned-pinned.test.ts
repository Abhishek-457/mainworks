import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// GY-5126: browser-tests/ui-overview.spec.ts added tests that open the Lead page (#lead, #product,
// and "Ask the Lead") without calling serveXterm(context), breaking
// tests/test-browser-tests-master-worker-terminology-spec-ts-pinned.test.ts on main.
test('unit:test-browser-tests-master-worker-terminology-spec-ts-pinned-pinned — ui-overview serves xterm.js locally after openLivePlane in every test that opens the Lead page', () => {
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  const run = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--test', 'tests/test-browser-tests-master-worker-terminology-spec-ts-pinned.test.ts'],
    { cwd: process.cwd(), env, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /pass 1/);
  assert.match(run.stdout, /fail 0/);

  const spec = readFileSync(join(process.cwd(), 'browser-tests', 'ui-overview.spec.ts'), 'utf8');
  const tests = spec.split(/\ntest\(/).slice(1);
  const leadTests = tests.filter(body => body.includes("'#lead'") || body.includes("'Ask the Lead'"));
  assert.equal(leadTests.length, 2, 'expected two ui-overview tests that open the Lead page');
  for (const body of leadTests) {
    const planeIndex = body.indexOf('openLivePlane(');
    const xtermIndex = body.indexOf('serveXterm(context)');
    assert.ok(planeIndex >= 0, 'test starts a live plane');
    assert.ok(xtermIndex > planeIndex, 'serveXterm(context) is registered after openLivePlane so it handles CDN requests before the catch-all route');
  }
});

// GY-5527: a day later browser-tests/home-is-map.spec.ts did the same: it opened the Lead page from Overview's
// "Open Lead" button (GY-5120) while openLivePlane's catch-all route still fetched xterm.js from the live CDN, and
// the pinned test was red on main again. An item's trial skips a test whose only link to a changed file is listing
// its directory (GY-3541), so changing that spec never ran the pinned test; this case reads the spec itself by its
// whole path, so a trial that changes it runs this file, and this file's first case runs the pinned test.
test('unit:test-browser-tests-master-worker-terminology-spec-ts-pinned-pinned — e2e:home-is-map serves xterm.js locally before it opens the Lead page', () => {
  const spec = readFileSync(join(process.cwd(), 'browser-tests/home-is-map.spec.ts'), 'utf8');
  // The Lead heading assertion is what puts a test of this spec among the pinned test's specs.
  const leadTests = spec.split(/\ntest\(/).slice(1).filter(body => body.includes("heading', { name: 'Lead', exact: true"));
  for (const body of leadTests) {
    const planeIndex = body.indexOf('openLivePlane('), xtermIndex = body.indexOf('serveXterm(context)'), leadIndex = body.indexOf("heading', { name: 'Lead', exact: true");
    assert.ok(planeIndex >= 0, 'the test starts a live plane');
    assert.ok(xtermIndex > planeIndex, 'serveXterm(context) is registered after openLivePlane so it handles CDN requests before the catch-all route');
    assert.ok(xtermIndex < leadIndex, 'the Lead page is still closed when xterm.js starts being served locally');
  }
});

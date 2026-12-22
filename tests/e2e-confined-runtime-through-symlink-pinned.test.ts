import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// GY-5783: the post-verify sweep of da18505a428 failed the required case e2e:confined-runtime-through-symlink at
// its first step, refused before any launch: "No healthy agent account for reviewer profile reviewer: no eligible
// account". Since GY-5738 a Pi review starts only with the key its model needs, and the case's Pi accounts named
// none, so the launch's key preflight skipped each one as keyless and the confinement was never asked to start
// the runtime the case proves. Each Pi account now names its fixture model's key in its login file, as a
// logged-in account does; every assertion about the confinement, the failover and the item's attempt count stays.
const source = readFileSync(new URL('./confined-runtime-through-symlink.test.ts', import.meta.url), 'utf8');

test('unit:e2e-confined-runtime-through-symlink-pinned — each Pi reviewer names its model\'s key, so the case reaches the confinement it proves', () => {
  const start = source.indexOf('async function configure'), end = source.indexOf('const stored', start);
  assert.ok(start > 0 && end > start, 'the case builds every reviewer account in one place');
  const fixture = source.slice(start, end);
  assert.match(fixture, /models: \[\{ name: 'fixture', id: 'fixture-model' \}\]/, 'the accounts run the model whose key they name');
  assert.match(fixture, /if \(entry\.kind === 'pi'\) await writeFile\(join\(home, 'auth\.json'\), JSON\.stringify\(\{ 'fixture-model': \{ type: 'api_key', key: 'fixture-key' \} \}\)/,
    'each Pi account writes its model\'s key to its login file before the launch');
  // The case still proves what it names: the confined launch failure of the runtime behind mise's latest symlink.
  assert.match(source, /maskPaths: \[pi\]/, 'the case still makes the runtime unstartable inside the confinement');
  assert.match(source, /Mainworks confinement: execvp \$\{pi\}/, 'the case still expects the confinement\'s own launch failure');
  assert.match(source, /launchFailurePrefix/, 'the case still holds the runtime under that launch failure');
});

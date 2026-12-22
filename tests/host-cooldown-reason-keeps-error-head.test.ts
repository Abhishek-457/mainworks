import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coolSessionHost } from '../src/hosts.js';
import { builtEntryWriting, launchOnWarmBuildHost } from './helpers/warm-build-host.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { join } from 'node:path';

// GY-5205 AC-2: a Builder launch whose host preparation fails pauses the host with the error's first line, so
// status names what failed (for MODULE_NOT_FOUND, the missing module's path), not only Node's stack tail.
const proof = 'integration:host-cooldown-reason-keeps-error-head';

test(`${proof} — a launch failing on a missing module pauses the host with the module's path`, { timeout: 120_000 }, async () => {
  const entry = "import { createRequire } from 'node:module'; createRequire(import.meta.url)('/home/node/warm/missing-entry-5205.cjs');\n";
  const launch = await launchOnWarmBuildHost('cooldown-error-head', { 'bin/built-entry.mjs': builtEntryWriting(entry) });
  assert.equal(launch.local, true, `the attempt started on this machine: ${launch.printed}`);
  assert.equal(launch.code, 0, launch.printed);
  const reason = launch.cooldown?.reason ?? '';
  assert.ok(reason.length <= 500, `the reason stays bounded: ${reason.length}`);
  assert.match(reason, /Cannot find module '\/home\/node\/warm\/missing-entry-5205\.cjs'/, reason);
  assert.match(reason, /Node\.js v\d+/, `the stack tail stays too: ${reason}`);
});

test(`${proof} — a short reason is kept whole and one without an error line keeps its tail`, async () => {
  const file = join(await temporaryDirectory('cooldown-head'), 'hosts.json');
  assert.equal((await coolSessionHost('gy-compute@a', 'no free session slot', file)).reason, 'no free session slot');
  const long = `${'x'.repeat(400)}\n${'y'.repeat(400)}`;
  assert.equal((await coolSessionHost('gy-compute@a', long, file)).reason, long.slice(-500));
});

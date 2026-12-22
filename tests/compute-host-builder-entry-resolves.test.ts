import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { builtEntryWriting, launchOnWarmBuildHost } from './helpers/warm-build-host.js';

// GY-5205 AC-1: on 2026-12-07 a GY-5025 head that ships only bin/mainworks.mjs (no launcher under the former
// name) sent every Builder launch on gy-compute@worker-east-compute into a cooldown: the warm build started
// `node bin/<former name>.mjs --help` and Node answered MODULE_NOT_FOUND. The warm build now starts the entry the
// head's own build wrote, so the session starts on the build machine and the host stays open.
const proof = 'integration:compute-host-builder-entry-resolves';

test(`${proof} — a Builder session on a build machine starts for a head whose only launcher is bin/mainworks.mjs`, { timeout: 120_000 }, async () => {
  const entry = "import { writeFileSync } from 'node:fs'; if (process.argv.includes('--help')) writeFileSync(process.env.NODE_COMPILE_CACHE + '/entry-ran', process.argv[1]);\n";
  const launch = await launchOnWarmBuildHost('compute-host-entry', { 'bin/built-entry.mjs': builtEntryWriting(entry) });
  assert.doesNotMatch(launch.printed, /MODULE_NOT_FOUND|Cannot find module/, launch.printed);
  assert.equal(launch.cooldown, null, `the build machine is not paused: ${launch.cooldown?.reason}`);
  assert.equal(launch.local, false, `the session did not fall back to this machine: ${launch.printed}`);
  assert.equal(launch.code, 0, launch.printed);
  assert.ok(launch.verbs.some(verb => verb.startsWith('run-session ')), `the session started on the build machine: ${launch.verbs.join(', ')}`);
  assert.ok(launch.warmHome, 'the warm image was built');
  const ran = join(launch.warmHome!, 'warm', 'compile-cache', 'entry-ran');
  assert.ok(existsSync(ran), 'the warm build started the built entry module');
  assert.match(readFileSync(ran, 'utf8'), /\/warm\/dist\/cli\.mjs$/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { opencodeFixture } from './helpers/opencode-fixture.js';

// GY-5279: a launch that started and then hit the provider's "Free usage limit" read as printed usage.
const help = `echo 'USAGE'; echo '  opencode run [flags] [<message...>]'; echo '  --format string'; echo '  --standalone'; exit 0`;
async function runE2e(label: string, run: string) {
  const { bin, stub } = await opencodeFixture(label);
  await stub(`#!/bin/sh\nfor a in "$@"; do case "$a" in --help) ${help};; esac; done\n${run}\n`);
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  return spawnSync(process.execPath, ['--import', 'tsx', '--test', 'tests/opencode-worker-starts.test.ts'], { env: { ...env, PATH: `${bin}:${env.PATH ?? ''}` }, encoding: 'utf8' });
}

test('unit:e2e-opencode-worker-starts-pinned — a started launch that hits a provider limit passes; a launch that prints usage still fails', async () => {
  const limited = await runE2e('worker-starts-limited', `echo '{"type":"step_start","part":{"type":"step-start"}}'
echo '{"type":"error","error":{"type":"provider.free-limit","message":"Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.","status":429}}'
exit 1`);
  assert.equal(limited.status, 0, limited.stdout + limited.stderr);
  const usage = await runE2e('worker-starts-usage', `echo 'USAGE'; echo '  opencode run [flags] [<message...>]'; echo 'ERROR Invalid value for flag --format' >&2; exit 1`);
  assert.notEqual(usage.status, 0, 'a launch that printed its usage must fail');
  assert.match(usage.stdout, /printed its usage/);
  const crashed = await runE2e('worker-starts-crashed', `echo 'boom' >&2; exit 1`);
  assert.notEqual(crashed.status, 0, 'a launch that exits immediately without starting must fail');
  assert.match(crashed.stdout, /exited at once/);
});

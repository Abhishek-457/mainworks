import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { sessionCooldown } from '../src/hosts.js';
import { runRemoteSession } from '../src/remote-session.js';
import { withEnv } from './helpers/env.js';
import { remoteSessionFixture } from './helpers/fake-hosts.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'integration:silent-helper-exit-explained';
const imageId = `sha256:${'ab'.repeat(32)}`;

async function runWithStubHelper(label: string, target: string, sshBody: string) {
  const directory = await temporaryDirectory(label);
  const { root } = await gitRepo({ root: join(directory, 'repo'), files: { 'base.txt': 'base' } });
  const file = join(directory, 'hosts.json');
  const bin = join(directory, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'ssh'), `#!/bin/sh
for arg; do case "$arg" in -fNM|-O) exit 0;; esac; done
IFS= read -r request
IFS= read -r handover
${sshBody}
`);
  await chmod(join(bin, 'ssh'), 0o755);

  const run: ChildRun = async (command, args, options) => {
    if (command === 'docker') return args[0] === 'images' ? '' : imageId;
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run')) return 'run trial-silent-helper';
    if (command === 'ssh') return '';
    return defaultChildRun(command, args, options);
  };

  let local = false;
  const { options, output } = remoteSessionFixture({
    target, worktree: root, cli: join(directory, 'cli'),
    localArgv: [process.execPath, '-e', 'process.exit(0)'],
    run, hostsFile: file, onLocal: () => { local = true; },
  });
  const code = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runRemoteSession(options));

  return { code, local, printed: output.join(''), cooldown: await sessionCooldown(target, file) };
}

test(`${proof} — SIGKILL with no stderr records signal and last 300 chars of stdout instead of exit 255`, async () => {
  const filler = 'x'.repeat(350);
  const { code, local, cooldown } = await runWithStubHelper(
    'silent-helper-sigkill',
    'gy-compute@sigkill-host',
    `printf 'EARLY-SIGKILL-PREFIX-%s-SIGKILL-TAIL\\n' '${filler}'\nkill -9 $$`,
  );

  assert.equal(code, 0);
  assert.equal(local, true);
  assert.ok(cooldown, 'host cooldown must be recorded');
  assert.match(cooldown.reason, /SIGKILL/, `cooldown reason must name SIGKILL, got: ${cooldown.reason}`);
  assert.doesNotMatch(cooldown.reason, /\b255\b/, `signal kill must not be reported as exit 255, got: ${cooldown.reason}`);
  assert.match(cooldown.reason, /SIGKILL-TAIL/, `cooldown reason must include stdout tail, got: ${cooldown.reason}`);
  assert.doesNotMatch(cooldown.reason, /EARLY-SIGKILL-PREFIX/, `cooldown reason must keep only the last 300 chars of stdout, got: ${cooldown.reason}`);
});

test(`${proof} — silent exit 255 records exit code and last 300 chars of stdout`, async () => {
  const filler = 'y'.repeat(350);
  const { code, local, cooldown } = await runWithStubHelper(
    'silent-helper-exit-255-stdout',
    'gy-compute@exit255-stdout-host',
    `printf 'EARLY-EXIT255-PREFIX-%s-EXIT255-TAIL\\n' '${filler}'\nexit 255`,
  );

  assert.equal(code, 0);
  assert.equal(local, true);
  assert.ok(cooldown, 'host cooldown must be recorded');
  assert.match(cooldown.reason, /exited 255/, `cooldown reason must name exit code 255, got: ${cooldown.reason}`);
  assert.match(cooldown.reason, /EXIT255-TAIL/, `cooldown reason must include stdout tail, got: ${cooldown.reason}`);
  assert.doesNotMatch(cooldown.reason, /EARLY-EXIT255-PREFIX/, `cooldown reason must keep only the last 300 chars of stdout, got: ${cooldown.reason}`);
});

test(`${proof} — silent exit 255 with empty stdout records exit code cleanly`, async () => {
  const { code, local, cooldown } = await runWithStubHelper(
    'silent-helper-exit-255-empty',
    'gy-compute@exit255-empty-host',
    'exit 255',
  );

  assert.equal(code, 0);
  assert.equal(local, true);
  assert.ok(cooldown, 'host cooldown must be recorded');
  assert.match(cooldown.reason, /exited 255/, `cooldown reason must name exit code 255, got: ${cooldown.reason}`);
  assert.doesNotMatch(cooldown.reason, /stdout/i, `empty stdout should not add a stdout suffix, got: ${cooldown.reason}`);
});

test(`${proof} — helper with stderr keeps today's cooldown reason`, async () => {
  const { code, local, cooldown } = await runWithStubHelper(
    'silent-helper-with-stderr',
    'gy-compute@stderr-host',
    `printf 'ignored stdout\\n'\necho 'docker: Error response from daemon: image not found' >&2\nexit 255`,
  );

  assert.equal(code, 0);
  assert.equal(local, true);
  assert.ok(cooldown, 'host cooldown must be recorded');
  assert.equal(cooldown.reason, 'docker: Error response from daemon: image not found');
});

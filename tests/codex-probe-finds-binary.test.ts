import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readOnlyMountWrapper } from '../src/master/confinement.js';
import { socketConfinementWords } from '../src/master/socket-confinement.js';
import { realRuntimeBinary } from '../src/runtime-binary.js';
import { verifyWorkerSandbox, WorkerSandboxError } from '../src/worker-sandbox.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

async function fixture() {
  const base = await temporaryDirectory('codex-probe');
  const mise = join(base, 'mise'), shims = join(mise, 'shims');
  const binary = join(mise, 'installs', 'codex', '1.0.0', 'bin', 'codex');
  const cwd = join(base, 'session');
  for (const path of [shims, join(binary, '..'), cwd]) mkdirSync(path, { recursive: true });
  writeFileSync(join(shims, 'codex'), '#!/bin/sh\necho "shim cannot run with confined HOME" >&2\nexit 1\n', { mode: 0o755 });
  // Force the resolver's installed-version fallback without depending on host mise configuration.
  writeFileSync(join(shims, 'mise'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  writeFileSync(binary, '#!/bin/sh\n[ "$1" = sandbox ] || exit 2\nshift\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const environment = { PATH: `${shims}:/usr/bin:/bin`, MISE_DATA_DIR: mise };
  assert.equal(realRuntimeBinary('codex', environment), binary, 'the session launch finds the installed binary outside PATH');
  return { base, binary, cwd, environment };
}

for (const mounted of [false, true]) test(`integration:codex-probe-finds-binary — ${mounted ? 'full coordinator mount' : 'socket boundary'} executes the installed binary and cleans real writes`, async () => {
  const { base, cwd, environment } = await fixture();
  const root = join(base, 'coordinator');
  await gitRepo({ root });
  const confinement = mounted ? readOnlyMountWrapper({ coordinatorRoot: root, sessionDirectory: cwd, environment }) : socketConfinementWords([cwd]);
  const launch = { kind: 'codex', args: ['--sandbox', 'workspace-write'], environment, confinement };
  assert.deepEqual(verifyWorkerSandbox(launch, cwd, [cwd]).verified, [cwd]);
  assert.equal(readdirSync(cwd).some(name => name.startsWith('.mainworks-sandbox-probe-')), false);
  assert.throws(() => verifyWorkerSandbox(launch, cwd, [join(cwd, 'missing-directory')]), /cannot write.*missing-directory/);
});

test('integration:codex-probe-finds-binary — failed exec names the resolved executable on one line without a traceback', async () => {
  const { binary, cwd, environment } = await fixture();
  // An installed executable whose interpreter disappeared fails at execvp, as a missing binary does.
  writeFileSync(binary, '#!/missing-codex-interpreter\n');
  chmodSync(binary, 0o755);
  const confinement = socketConfinementWords([cwd]);
  assert.throws(() => verifyWorkerSandbox({ kind: 'codex', args: ['--sandbox', 'workspace-write'], environment, confinement }, cwd, [cwd]), error => {
    assert.ok(error instanceof WorkerSandboxError);
    assert.ok(error.detail.includes(`execvp ${binary}: No such file or directory`), error.detail);
    assert.doesNotMatch(error.message, /Traceback|\n/);
    return true;
  });
  const result = (() => { try { execFileSync(confinement[0], [...confinement.slice(1), binary], { encoding: 'utf8', stdio: 'pipe' }); } catch (error: any) { return String(error.stderr); } })();
  assert.equal(result, `Mainworks confinement: execvp ${binary}: No such file or directory\n`);
});

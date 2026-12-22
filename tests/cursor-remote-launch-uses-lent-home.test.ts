// GY-5496: cursor Builders placed on a build machine exited 'Authentication required. Please run agent login': the launch
// carried XDG_CONFIG_HOME at the Lead machine's own cursor login path, which the build machine's session never holds, so
// cursor-agent found no `$XDG_CONFIG_HOME/cursor/auth.json`. The session's config directory is now the lent login home on
// every host. The worker's launch words go through the real `host session` entrypoint; `ssh` is the shim's container
// stand-in, running the session boot with the handover's argv, environment and working directory.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ensureLoginHomeTokenFile } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { remoteLoginFlags, remoteSessionWords } from '../src/headless-session.js';
import { patchEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'unit:cursor-remote-launch-uses-lent-home';
const repo = resolve(import.meta.dirname, '..');
const target = 'gy-compute@buildhost', lentHome = '~/.coding_agents/cursor-a';
let dir: string, bin: string, leadHome: string, worktree: string, restore: () => void;
const executable = async (path: string, text: string) => { await writeFile(path, text); await chmod(path, 0o755); };

/** cursor-agent as it reads its sign-in: `$XDG_CONFIG_HOME/cursor/auth.json`, else its own refusal. */
const cursorAgent = `#!/bin/sh
if [ -f "$XDG_CONFIG_HOME/cursor/auth.json" ]; then echo "signed in as $(cat "$XDG_CONFIG_HOME/cursor/auth.json")"; exit 0; fi
echo "Authentication required. Please run 'agent login' first, or set CURSOR_API_KEY environment variable." >&2
exit 1
`;
const sshStandIn = `#!/usr/bin/python3
import json, os, sys, tempfile
args = sys.argv[1:]
verb = args[-1] if args else ''
if not verb.startswith('run-session'):
    if verb.startswith('prepare-run'): print('run trial-cursor-lent-home')
    elif '-G' in args: print('hostname stand-in')
    sys.exit(0)
line = b''
while not line.endswith(b'\\n'):
    byte = os.read(0, 1)
    if not byte: break
    line += byte
request = json.loads(line)
request['env'].setdefault('PATH', os.environ.get('PATH', '/usr/bin:/bin'))
session = tempfile.mkdtemp(prefix='cursor-lent-home-session-')
request['argv'] = [word.replace('/tmp/mainworks-session', session) for word in request['argv']]
os.chdir(request['cwd'])
os.execvpe(request['argv'][0], request['argv'], request['env'])
`;
const dockerStandIn = `#!/bin/sh
case "$1" in
  images) echo 'mainworks-warm:abababababab-none' ;;
  image) echo 'sha256:${'ab'.repeat(32)}' ;;
esac
exit 0
`;

before(async () => {
  dir = await temporaryDirectory('cursor-remote-lent-home');
  // The stand-ins run from the suite's data home: a host's tmpdir may be mounted noexec.
  const dataHome = process.env.MAINWORKS_DATA_HOME!;
  await mkdir(dataHome, { recursive: true });
  bin = await temporaryDirectory('cursor-remote-lent-home-bin', dataHome);
  await executable(join(bin, 'cursor-agent'), cursorAgent);
  await executable(join(bin, 'ssh'), sshStandIn);
  await executable(join(bin, 'docker'), dockerStandIn);
  // The Lead machine's user holds the account's sign-in; the login home lends it from there.
  leadHome = join(dir, 'lead-user');
  await mkdir(join(leadHome, '.coding_agents', 'cursor-a', 'cursor'), { recursive: true, mode: 0o700 });
  await writeFile(join(leadHome, '.coding_agents', 'cursor-a', 'cursor', 'auth.json'), JSON.stringify({ accessToken: 'cursor-a-token' }), { mode: 0o600 });
  await writeFile(join(leadHome, '.coding_agents', 'cursor-a', 'cli-config.json'), JSON.stringify({ authInfo: { userId: 'cursor-a' } }), { mode: 0o600 });
  const repository = await gitRepo({ label: 'cursor-lent-home-repo', root: join(dir, 'coordinator'), files: { 'README.md': 'fixture\n' } });
  worktree = join(dir, 'GY-5496-1');
  repository.git('worktree', 'add', '-q', '-b', 'mainworks/gy-5496-1', worktree);
  repository.git('update-ref', 'refs/remotes/origin/main', repository.head);
  // The session runs under the build machine's user, never the Lead's.
  restore = patchEnv({ HOME: join(dir, 'build-user'), PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, MAINWORKS_SESSION_SYNC_SECONDS: '0.2' });
});
after(() => restore?.());

/** A cursor worker placed on the build machine: the launcher's own `host session` words, run as the headless exec runs them. */
async function cursorOnHost(role: 'builder' | 'review', environment: Record<string, string>) {
  const { token } = ensureLoginHomeTokenFile(join(dir, 'login-home.token'));
  const server = await startLoginHomeServer({ host: 'lead-a', token, allowedHomes: [join(leadHome, '.coding_agents', 'cursor-a')], home: leadHome, leaseTtlMs: 60_000 });
  try {
    // The CLI path the session's relay is written to: the container stand-in shares this filesystem.
    const cli = join(dir, 'cli', 'mainworks.mjs');
    await mkdir(dirname(cli), { recursive: true });
    await writeFile(cli, '');
    const launch = { kind: 'cursor', environment, contract: null, wrapper: [],
      loginHome: { url: server.url, host: 'lead-a', account: 'cursor-a', home: lentHome, tokenFile: join(dir, 'login-home.token'), sessionId: 'cursor-session', holder: 'lead-a', homeVariable: 'CURSOR_CONFIG_DIR', cliPath: cli } };
    await writeFile(join(dir, 'record.json'), JSON.stringify({ host: target }));
    // A Builder's words are dispatch's own (master/dispatch.ts); a review's are remoteSessionWords'.
    const words = role === 'builder'
      ? [process.execPath, cli, 'host', 'session', target, '--account', 'cursor-a', ...remoteLoginFlags(launch.loginHome, launch.kind), ...Object.keys(environment).filter(name => name !== 'PATH').flatMap(name => ['--env', name]), '--cli', cli, '--']
      : remoteSessionWords(target, cli, launch, null, join(dir, 'record.json'));
    const tsx = createRequire(join(repo, 'package.json')).resolve('tsx');
    const child = spawn(process.execPath, ['--import', tsx, join(repo, 'src', 'cli.ts'), ...words.slice(2), 'cursor-agent', '-p', '--output-format', 'json'], { cwd: worktree, env: { ...process.env, ...environment }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const code = await new Promise<number | null>(done => child.on('close', done));
    return { code, output };
  } finally { await server.close(); }
}

for (const role of ['builder', 'review'] as const) {
  test(`${proof} — a cursor ${role} on a build machine reads the lent auth.json, though its launch named the Lead machine's cursor login path`, { timeout: 120_000 }, async () => {
    // The Lead machine's own path for the login: nothing at it exists on the build machine.
    const leadPath = join(dir, 'lead-machine', 'operator', '.coding_agents', 'cursor-a');
    const { code, output } = await cursorOnHost(role, { PATH: process.env.PATH!, CURSOR_CONFIG_DIR: leadPath, XDG_CONFIG_HOME: leadPath });
    assert.doesNotMatch(output, /Authentication required/, output.slice(-1500));
    assert.match(output, /signed in as \{"accessToken":"cursor-a-token"\}/, output.slice(-1500));
    assert.equal(code, 0, output.slice(-1500));
  });
}

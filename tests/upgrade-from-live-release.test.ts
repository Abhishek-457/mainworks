import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { freePort } from '../src/cli/test-isolation.js';
import { schemaAt } from '../src/cli/upgrade.js';
import { stopDetached } from '../src/install/local.js';
import { installIdFor } from '../src/install/types.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { sanitizedRevision } from './helpers/sanitized-revision.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5663: the release check upgrades a scratch install from the live release to the candidate tip with the old
// release's own CLI, before the tip is trusted. The install is real: the publisher clones the install's first
// CLI release under the install directory, the old release's own `install --apply` creates the install's Postgres
// cluster and serves on it, and the old release's own `mainworks upgrade` then backs up the database, moves the
// CLI checkout, reinstalls, redeploys, restarts the loop, refreshes the generated files and checks /healthz. An
// upgrade that would break real installs fails here on its own tip, naming its step and cause: to a8339312b094, the
// tip before GY-5612's handover fix merged, it stops at redeploy naming MODULE_NOT_FOUND; to a tip whose local provider
// stops a detached runtime without waiting for it to exit, the new server's Postgres finds the old one's lock file and
// nothing serves.
//
// UPGRADE_FROM names another release at an older schema generation to start from (default: the one the owner's
// install served when this check was written); UPGRADE_TO names another tip (default: HEAD of this checkout).
const source = fileURLToPath(new URL('..', import.meta.url));
const liveRelease = '41c08086287132208788d158861353f4d062b7f7';
const repository = 'acme/app';
const skipReason = 'the release check verifies this tip itself';
const short = (commit: string) => commit.slice(0, 12);

/** A child as the install's operator runs it: its output and its exit code. */
function run(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(accept => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => accept({ code: code ?? 1, stdout, stderr }));
  });
}

/**
 * npm, Docker, GitHub, ssh and systemctl as a trial has them: no registry, daemon, GitHub or user manager. `npm ci`
 * links this checkout's installed dependencies and runs the release's own postinstall, the handover an old CLI's
 * upgrade depends on; GitHub's ssh answers from `origin`, the managed repository's own bare copy; the rest answer
 * what the installer asks and touch nothing.
 */
async function standIns(directory: string, modules: string, origin: string) {
  const node = dirname(process.execPath), npm = existsSync(join(node, 'npm')) ? join(node, 'npm') : 'npm';
  const log = (name: string) => `echo "${name} $*" >> ${JSON.stringify(join(directory, `${name}.log`))}`;
  await writeFile(join(directory, 'npm'), `#!/bin/sh
if [ "$1" = "ci" ]; then
  prefix=""
  while [ $# -gt 0 ]; do if [ "$1" = "--prefix" ]; then prefix="$2"; break; fi; shift; done
  mkdir -p "$prefix" && ln -sfn ${JSON.stringify(modules)} "$prefix/node_modules"
  cd "$prefix" && grep -q '"postinstall"' package.json && exec ${JSON.stringify(npm)} run --silent postinstall
  exit 0
fi
${log('npm')}
exec ${JSON.stringify(npm)} "$@"
`);
  // The installer pulls the published trial image; a scratch host builds none.
  await writeFile(join(directory, 'docker'), `#!/bin/sh
${log('docker')}
[ "$1" = "version" ] && echo 27.0.0
exit 0
`);
  await writeFile(join(directory, 'gh'), `#!/bin/sh
${log('gh')}
case "$*" in
  "auth status"*) echo "Logged in to github.com account scratch";;
  "repo view"*) echo '{"name":"app"}';;
  "api orgs/"*) echo '{"plan":{"name":"team"}}';;
  "repo deploy-key list"*) echo '[]';;
esac
exit 0
`);
  // What git asks GitHub over ssh, answered by the repository's bare copy: the checkout's origin stays GitHub's
  // address, which the CLI reads the install's repository from.
  await writeFile(join(directory, 'ssh'), `#!/bin/sh
${log('ssh')}
for request; do :; done
case "$request" in
  git-upload-pack*) verb=upload-pack;;
  git-receive-pack*) verb=receive-pack;;
  *) echo "the scratch install answers only git's pack requests, not: $request" >&2; exit 1;;
esac
exec git -C ${JSON.stringify(origin)} "$verb" .
`);
  // No supervisor: the runtime is started detached and never as a unit on this host, whatever this host runs.
  await writeFile(join(directory, 'systemctl'), '#!/bin/sh\necho "no systemd user manager on this host" >&2; exit 1\n');
  for (const name of await readdir(directory)) await chmod(join(directory, name), 0o755);
}

test('e2e:upgrade-from-live-release — a scratch install on the live release runs its own mainworks upgrade to the candidate tip and serves it', { timeout: 580_000 }, async () => {
  const requestedFrom = process.env.UPGRADE_FROM ?? liveRelease, to = process.env.UPGRADE_TO ?? git(source, 'rev-parse', 'HEAD');
  for (const commit of [requestedFrom, to]) assert.match(commit, /^[0-9a-f]{40}$/, 'UPGRADE_FROM and UPGRADE_TO name commits in full');
  // Under the checkout's state directory, where a trial's kept tree gives each trial one of its own, so a killed run's
  // scratch goes with the trial; never under a temporary directory, which the installer refuses for a managed repository.
  const state = join(source, '.mainworks');
  await mkdir(state, { recursive: true });
  const base = await temporaryDirectory('upgrade-from-live-release', state);
  const home = join(base, 'home'), upstream = join(base, 'upstream.git'), project = join(home, 'code', 'project'), appOrigin = join(base, 'app-origin.git');
  const install = join(home, '.config', 'mainworks', installIdFor(repository));
  // The launcher every command of the install runs, and the file its runtime records its process in.
  const launcher = join(install, 'bin', 'mainworks.mjs'), runtimePidFile = join(install, 'local-server.pid');
  let loopPid: number | null = null;
  after(async () => {
    const runtime = Number(await readFile(runtimePidFile, 'utf8').catch(() => ''));
    await Promise.all([runtime, loopPid].filter(pid => pid).map(pid => stopDetached(pid!)));
  });
  for (const directory of [join(home, 'run'), join(base, 'bin'), join(base, 'locks')]) await mkdir(directory, { recursive: true });
  await standIns(join(base, 'bin'), join(source, 'node_modules'), appOrigin);

  // Mainworks's upstream for the scratch: a bare repository holding the two commits over this checkout's objects,
  // shallow, so the release's clone copies no history.
  git(base, 'init', '-q', '--bare', upstream);
  await writeFile(join(upstream, 'objects', 'info', 'alternates'), `${join(git(source, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'objects')}\n`);
  // #6124 follow-up: the sanitized live-release pin checks out corrected — the fixture commits the one-key fix
  // inside this scratch upstream, before anything is published from it. Explicit UPGRADE_FROM revisions pass through.
  const from = sanitizedRevision(upstream, requestedFrom);
  // Where the deploy unit lays an install's CLI release out.
  const release = join(install, 'deploy', 'build', '.mainworks', 'cli-releases', from);
  git(upstream, 'update-ref', 'refs/heads/main', to);
  git(upstream, 'update-ref', 'refs/heads/live', from);
  await writeFile(join(upstream, 'shallow'), `${to}\n${from}\n`);
  // The managed repository: on GitHub as far as the install is concerned, a scratch bare repository as far as Git is.
  git(base, 'init', '-q', '--bare', appOrigin);
  // Its declaration names how a head of it is served, so the control plane takes work that cites an e2e proof.
  await gitRepo({ root: project, label: 'upgrade-from-live-release', message: 'first',
    files: { 'README.md': '# App\n', 'mainworks.json': JSON.stringify({ e2e: { serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } }) } });
  git(project, 'push', '-q', appOrigin, 'main');
  git(project, 'remote', 'add', 'origin', `git@github.com:${repository}.git`);

  // Every Mainworks command runs as the install's operator runs it, in a home of its own with no supervisor to reach.
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ HOME: home, XDG_RUNTIME_DIR: join(home, 'run'), PATH: `${join(base, 'bin')}:${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
    LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', MAINWORKS_LOCK_ROOT: join(base, 'locks'),
    // A remote shard's checkout belongs to another user; its git settings travel with the step.
    ...Object.fromEntries(['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]])),
    ...extra });
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const cli = (args: string[], extra: Record<string, string> = {}) => run(process.execPath, [launcher, ...args], { cwd: project, env: env({ MAINWORKS_URL: url, ...extra }) });
  const health = async () => (await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(10_000) })).json() as Promise<{ ok: unknown; version: string; schema: number }>;

  // The release's publisher clones the install's first CLI release at the live release, as a fresh install's does.
  const publisher = [
    `import { prepareCliRelease, publishCliRelease } from ${JSON.stringify(pathToFileURL(join(source, 'src', 'install', 'cli-release.ts')).href)};`,
    `import { defaultChildRun } from ${JSON.stringify(pathToFileURL(join(source, 'src', 'child-runner.ts')).href)};`,
    `const target = await prepareCliRelease(${JSON.stringify(install)}, ${JSON.stringify(`file://${upstream}`)}, ${JSON.stringify(from)}, defaultChildRun);`,
    `await publishCliRelease(${JSON.stringify(install)}, target, ${JSON.stringify(from)});`,
  ].join('\n');
  const published = await run(process.execPath, ['--import', createRequire(join(source, 'package.json')).resolve('tsx'), '--input-type=module', '-e', publisher], { cwd: source, env: env() });
  assert.equal(published.code, 0, `the first CLI release was not published:\n${published.stderr.split('\n').slice(-20).join('\n')}`);
  assert.equal(git(release, 'rev-parse', 'HEAD'), from, 'the install starts at a checkout of the live release');

  // The old release's own installer creates the install: its cluster, its server and its credentials.
  const installed = await cli(['install', '--provider', 'local', '--repo', repository, '--port', String(port), '--apply']);
  assert.equal(installed.code, 0, `install --apply on ${short(from)} failed:\n${(installed.stderr || installed.stdout).split('\n').slice(-20).join('\n')}`);
  const before = await health();
  assert.equal(before.version, `unreleased ${short(from)}`, 'the scratch install serves the live release');
  const operator = (await readFile(join(install, 'tokens', `${installIdFor(repository)}-operator.token`), 'utf8')).trim();
  const created = await fetch(`${url}/api/work`, { method: 'POST', headers: { Authorization: `Bearer ${operator}`, 'Content-Type': 'application/json', 'Idempotency-Key': `upgrade-from-live-release:${port}` },
    body: JSON.stringify({ type: 'chore', title: 'Kept across the upgrade', why: 'Prove the upgrade keeps what the install held.', simplest: 'Read it back after the upgrade.',
      criteria: [{ id: 'AC-1', text: 'The item is still there', proofs: ['e2e:create-work-item'] }] }) });
  const written = await created.text();
  assert.equal(created.status, 200, `the old release accepted a real write: ${written}`);
  const item = (JSON.parse(written) as { key: string }).key;

  // The upgrade, run by the old release's own CLI from the install's launcher.
  const upgrade = await cli(['upgrade', '--skip-checks', skipReason]);
  const output = `${upgrade.stdout}\n${upgrade.stderr}`;
  // Read before anything can fail, so the loop the restart step started is stopped however the upgrade ended.
  loopPid = Number(/"started":\s*(\d+)/.exec(upgrade.stdout)?.[1]) || null;
  // A failed upgrade names its step and its cause: the code the step's process exited with or the health verdict, and
  // the server's own last words when it did not come up.
  const stopped = /^upgrade stopped at (\w+)/m.exec(output)?.[1], cause = /code: '(\w+)'/.exec(output)?.[1] ?? output.split('\n').find(line => /did not become healthy|^\s*\w*Error:/.test(line))?.trim();
  const serverLog = (await readFile(join(install, 'local-server.log'), 'utf8').catch(() => '')).trim().split('\n').slice(-15).join('\n');
  assert.equal(upgrade.code, 0, `upgrade from ${short(from)} to ${short(to)} ${stopped ? `stopped at ${stopped}${cause ? ` (${cause})` : ''}` : 'failed'}\n${output.split('\n').slice(-40).join('\n')}${serverLog ? `\nthe server's log:\n${serverLog}` : ''}`);
  assert.ok(upgrade.stdout.includes(`upgraded to unreleased ${short(to)}`), upgrade.stdout.split('\n').slice(-5).join('\n'));

  // Every step passed: the backup was taken by the old release, the CLI checkout moved, and the new server migrated the database.
  const [backupFile] = await readdir(join(install, 'backups'));
  assert.equal(JSON.parse(await readFile(join(install, 'backups', backupFile), 'utf8')).schemaVersion, before.schema, 'the backup carries the database at its old generation');
  assert.equal(git(release, 'rev-parse', 'HEAD'), to, 'the CLI checkout moved to the tip');
  const migrated = await health();
  assert.equal(migrated.version, `unreleased ${short(to)}`, '/healthz answers at the tip');
  assert.equal(migrated.schema, schemaAt(git(source, 'show', `${to}:src/store/schema-lineage.ts`)), 'the new server migrated the database to the tip\'s generation');
  assert.ok(migrated.schema > before.schema, `the database migrated: from generation ${before.schema} to ${migrated.schema}`);
  assert.equal((await fetch(`${url}/api/work/${item}`, { headers: { Authorization: `Bearer ${operator}` } })).status, 200, 'the work created before the upgrade is still there');

  // The new CLI, from the install's launcher, asks the new server. The server names its commit only where a deploy stamped it:
  // its release is the commit of the checkout its runtime runs from, so that checkout is read for the full commit.
  const status = await cli(['status'], { MAINWORKS_TOKEN: operator }), version = await cli(['version', '--json'], { MAINWORKS_TOKEN: operator });
  assert.equal(status.code, 0, status.stderr);
  const answered = JSON.parse(status.stdout) as { repository: string; release: { version: string } };
  assert.deepEqual([answered.repository, answered.release.version], [repository, `unreleased ${short(to)}`], 'the status call answers for the install, from the tip');
  const releases = JSON.parse(version.stdout) as { cli: { version: string; commit: string }; server: { version: string | null; commit: string | null } | null };
  assert.deepEqual(releases.cli, { version: `unreleased ${short(to)}`, commit: to }, 'the CLI runs the tip');
  assert.equal(releases.server?.version, `unreleased ${short(releases.cli.commit)}`, `the server serves the CLI's commit: ${version.stdout}`);
  // The runtime the redeploy started runs the CLI checkout's code, and that checkout is at the tip: one commit on each side.
  const runtime = Number(await readFile(runtimePidFile, 'utf8'));
  const command = existsSync('/proc') ? (await readFile(`/proc/${runtime}/cmdline`, 'utf8')).split('\0') : [];
  assert.ok(command.includes(join(release, 'src', 'install', 'local-runtime.ts')), `the new server runs the CLI checkout's code: ${command.join(' ')}`);
});

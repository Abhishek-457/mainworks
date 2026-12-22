import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultChildRun } from '../src/child-runner.js';
import { prepareWorkerLaunch, type WorkerCommand } from '../src/master/dispatch.js';
import { saveWorkerProfile } from '../src/master/config.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { versionSkewMessage } from '../src/cli/context.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git } from './helpers/git-repo.js';
import { installedMaster } from './helpers/installed-master.js';
import { listen } from './helpers/http-server.js';
import { workFixture } from './helpers/work-fixture.js';
import { daemonEffectsFixture, dispatchLauncher, dispatchMasterConfig, dispatchTokens, dispatchWorkerProfile, dispatchWorkItem } from './helpers/dispatch-fixture.js';

// GY-5353: mid-deploy, the release the loop's CLI path pins refuses the worktree step because its
// commit differs from the server's (GY-5339 spent an attempt on it). The launcher reloads the
// install's cli-current pointer and runs the step once more there; a skew that outlasts the retry
// is a host fault the loop records without backing the item off.
const oldRelease = 'a'.repeat(40), newRelease = 'b'.repeat(40);

async function install() {
  const checkout = join(await temporaryDirectory('gy-5353-install'), 'deploy', 'build');
  const release = async (commit: string, skewed: boolean) => {
    const bin = join(checkout, '.mainworks', 'cli-releases', commit, 'bin');
    await mkdir(bin, { recursive: true });
    // A pinned release whose commit is not the server's refuses the worktree command with the CLI's own skew refusal; every lease command proceeds (GY-2978).
    await writeFile(join(bin, 'mainworks.mjs'), (skewed ? `if (process.argv[2] === 'worktree') { console.error(${JSON.stringify(versionSkewMessage(`commit ${commit}`, `commit ${newRelease}`))}); process.exit(1); }\n` : '')
      + `await import(${JSON.stringify(pathToFileURL(dispatchLauncher).href)});\n`);
    return join(bin, 'mainworks.mjs');
  };
  const pinned = await release(oldRelease, true);
  await release(newRelease, false);
  const point = async (commit: string) => { await unlink(join(checkout, '.mainworks', 'cli-current')).catch(() => {}); await symlink(join(checkout, '.mainworks', 'cli-releases', commit), join(checkout, '.mainworks', 'cli-current')); };
  return { pinned, point };
}

async function controlPlane() {
  const item = workFixture({ id: 'item-7', key: 'GY-7', epoch: 3, lease: { owner: 'worker-a', epoch: 3, expiresAt: new Date(Date.now() + 600_000).toISOString() } }) as unknown as Record<string, unknown>;
  const { url, close } = await listen(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/status') return response.end(JSON.stringify({ actor: { id: 'worker-a', role: 'worker' }, repository: 'owner/project', now: new Date().toISOString() }));
    if (request.method === 'POST') { for await (const _chunk of request) { /* drain */ } return response.end(JSON.stringify(item)); }
    response.end(JSON.stringify(request.url === '/api/work/GY-7' || request.url === '/api/work/item-7' ? item : [item]));
  });
  const env: NodeJS.ProcessEnv = { ...process.env, MAINWORKS_URL: url, MAINWORKS_TOKEN: dispatchTokens.worker, MAINWORKS_HOST_ID: 'machine-a' };
  delete env.MAINWORKS_TOKEN_FILE; delete env.MAINWORKS_REQUEST_ID;
  return { url, env, close };
}

test('unit:worktree-cli-skew-retry — a worktree step refused for CLI/server commit skew reruns once on the reloaded CLI release; a skew that outlasts it is a host fault with no strike on the item', async () => {
  const { pinned, point } = await install();
  const plane = await controlPlane();
  try {
    const { root, credentials } = await installedMaster('gy-5353-repo', {
      repository: { files: { 'a.txt': 'one\n' }, message: 'one' },
      input: { url: plane.url, token: dispatchTokens.coordinator, cliPath: pinned },
    });
    const credential = join(credentials, 'worker.token');
    await writeFile(credential, dispatchTokens.worker, { mode: 0o600 });
    await saveWorkerProfile(root, { name: 'launch', principal: 'worker-a', agentName: 'eng-a', mode: 'launch', kind: 'codex', credentialFile: credential }, async () => ({ actor: { id: 'worker-a', role: 'worker' } }));
    const launchers: string[] = [], released: string[] = [];
    const run: WorkerCommand = (command, args, options) => {
      if (command === 'git') return args[0] === 'rev-parse' ? `${git(root, 'rev-parse', 'main')}\n` : '';
      if (args[1] === 'claim') return JSON.stringify({ epoch: 3, lease: { owner: 'worker-a' } });
      if (args[1] === 'unclaim') { released.push(args[3]); return '{}'; }
      if (args[1] === 'worktree') launchers.push(args[0]);
      return defaultChildRun(command, args.slice(0, 4), { cwd: options?.cwd, env: plane.env, stdout: 'capture', stderr: 'capture' });
    };

    // The deploy has moved cli-current onto the server's release: the step reruns there and the attempt goes on.
    await point(newRelease);
    const prepared = await prepareWorkerLaunch(root, 'GY-7', 'launch', run);
    const reloaded = join(pinned.replace(oldRelease, newRelease));
    assert.deepEqual(launchers, [pinned, reloaded], 'the refused step ran once more, on the release cli-current names');
    assert.deepEqual(released, [], 'the claim was kept');
    assert.equal(prepared.epoch, 3);
    assert.ok(existsSync(prepared.path), 'the worktree was created');
    git(root, 'worktree', 'remove', '--force', prepared.path);

    // cli-current still names the pinned release: the retry is refused too, and the failure is the host's.
    await point(oldRelease);
    launchers.length = 0;
    const failure = await prepareWorkerLaunch(root, 'GY-7', 'launch', run).then(() => null, error => error as Error);
    assert.deepEqual(launchers, [pinned, pinned], 'one retry, never more');
    assert.deepEqual(released, ['3'], 'the claimed epoch is released');
    assert.equal(failure?.name, 'CliServerSkewError');
    assert.match(failure!.message, /could not be created \(CLI a{12}\): CLI commit a{40} and server commit b{40} differ/);

    const config = dispatchMasterConfig({ credentialFile: credential, workers: [dispatchWorkerProfile('one', { credentialFile: credential })] });
    const state = emptyDaemonState(config);
    const effects = daemonEffectsFixture({
      snapshot: async () => ({ work: [dispatchWorkItem('GY-7', { id: 'item-7', type: 'bug', priority: 1 })], now: new Date().toISOString() }),
      dispatch: async () => { throw failure; },
    });
    await runCycle(config, state, effects, Date.now);
    const recorded = state.actions['dispatch:item-7:0'];
    assert.equal(recorded.state, 'failed');
    assert.match(recorded.detail, /^Host fault: dispatch of GY-7 to one met a CLI\/server commit skew: .*; the item takes no strike and is retried next cycle$/);
    assert.deepEqual(state.launchBackoff, {}, 'no launch back-off holds the item');
  } finally { await plane.close(); }
});

import { legacyPrefix } from '../bin/legacy-names.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { childRunner } from '../src/child-runner.js';
import { loopUnitText } from '../src/install/loop-unit-files.js';
import { herdrEnvironmentCause, herdrJson } from '../src/master/herdr.js';
import { hostCause } from '../src/dispatch/host-cause.js';
import { sessionInventory } from '../src/session-inventory.js';
import { runCycle } from '../src/daemon/cycle.js';
import { writeDaemonState } from '../src/daemon/state.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { loopFixture } from './helpers/loop-fixture.js';

/** Parse systemd `Environment=` directives from a generated unit file. */
function parseUnitEnv(unitText: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of unitText.split(/\r?\n/)) {
    if (!line.startsWith('Environment=')) continue;
    let raw = line.slice('Environment='.length).trim();
    if (raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1);
    const eq = raw.indexOf('=');
    if (eq > 0) env[raw.slice(0, eq)] = raw.slice(eq + 1);
  }
  return env;
}

test('e2e:loop-herdr-environment — loop unit resolves herdr and socket under bare PATH, and missing socket names stderr, exit code, and one lead status attention line', { timeout: 60_000 }, async () => {
  const home = await temporaryDirectory('loop-herdr-env');
  const root = join(home, 'repo');
  const interactiveBin = join(home, 'interactive-bin');
  const runtimeDir = join(home, 'runtime');
  const socketDir = join(home, '.config', 'herdr');
  const socketPath = join(socketDir, 'herdr.sock');
  await mkdir(join(root, '.mainworks'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  await mkdir(interactiveBin, { recursive: true });
  await mkdir(runtimeDir, { recursive: true });
  await mkdir(socketDir, { recursive: true });

  const credentialFile = join(home, 'coordinator.token');
  await writeFile(credentialFile, 'coord-token\n', { mode: 0o600 });

  // Stub herdr installed where the interactive shell finds it (not on bare /usr/bin:/bin and not in ~/.local/bin).
  // Requires HERDR_SOCKET_PATH; exits 2 with a descriptive stderr when missing.
  const stubStderr = 'HERDR_SOCKET_PATH is not set; cannot connect to herdr server';
  const stubPath = join(interactiveBin, 'herdr');
  await writeFile(stubPath, `#!/bin/sh
if [ -z "$HERDR_SOCKET_PATH" ]; then
  echo '${stubStderr}' >&2
  exit 2
fi
if [ "$1" = "workspace" ] && [ "$2" = "list" ]; then
  echo '{"result":{"workspaces":[{"workspace_id":"w-loop-1","label":"mainworks-owner-repo"}]}}'
  exit 0
fi
if [ "$1" = "agent" ] && [ "$2" = "list" ]; then
  echo '{"result":{"agents":[{"name":"owner-repo-master","pane_id":"w-loop-1:p1","workspace_id":"w-loop-1","agent":"claude","agent_status":"idle"}]}}'
  exit 0
fi
echo "unexpected herdr args: $*" >&2
exit 3
`, { mode: 0o755 });

  // 1. Generate the loop unit from an interactive-shell environment where herdr and its socket are set.
  const unitText = withEnv({
    HOME: home,
    PATH: `${interactiveBin}:/usr/bin:/bin`,
    HERDR_SOCKET_PATH: socketPath,
    XDG_RUNTIME_DIR: runtimeDir,
    MAINWORKS_HERDR_BIN: undefined,
    [`${legacyPrefix}_HERDR_BIN`]: undefined,
    MAINWORKS_HERDR_CONFIG_HOME: undefined,
    [`${legacyPrefix}_HERDR_CONFIG_HOME`]: undefined,
  }, () => loopUnitText({
    root,
    cliPath: join(root, 'bin/mainworks.mjs'),
    repository: 'owner/repo',
    intervalSeconds: 20,
    installDir: join(home, 'install'),
  }));

  // 2. Construct the loop unit's runtime environment: bare PATH, no interactive profile, plus the unit's Environment= lines.
  const unitEnv: Record<string, string | undefined> = {
    HOME: home,
    PATH: '/usr/bin:/bin',
    HERDR_SOCKET_PATH: undefined,
    XDG_RUNTIME_DIR: undefined,
    MAINWORKS_HERDR_BIN: undefined,
    [`${legacyPrefix}_HERDR_BIN`]: undefined,
    MAINWORKS_HERDR_CONFIG_HOME: undefined,
    [`${legacyPrefix}_HERDR_CONFIG_HOME`]: undefined,
    ...parseUnitEnv(unitText),
  };

  // Under the loop unit's environment (bare PATH), listing workspaces and snapshotting Herdr succeed.
  await withEnv(unitEnv, async () => {
    const run = childRunner({ env: { ...process.env } });
    const listed = await herdrJson(['workspace', 'list'], run);
    assert.deepEqual(
      (listed.workspaces ?? []).map((entry: { workspace_id: string }) => entry.workspace_id),
      ['w-loop-1'],
      'the loop unit environment lists Herdr workspaces under a bare PATH',
    );
    const inv = await sessionInventory(run);
    assert.equal(inv.available, true, 'sessionInventory succeeds under the loop unit environment');
    assert.equal(inv.sessions.length, 1);
  });

  // 3. With the stub's socket variable missing, the step's failure names herdr's stderr and exit code,
  // and lead status shows one attention line naming the missing piece and its fix rather than a bare 'Command failed'.
  const missingSocketEnv: Record<string, string | undefined> = {
    ...unitEnv,
    HERDR_SOCKET_PATH: undefined,
  };

  const { config, state, effects: baseEffects } = loopFixture({
    config: {
      url: 'http://127.0.0.1:1',
      repository: 'owner/repo',
      hostId: 'test-host',
      credentialFile,
      cliPath: join(root, 'bin/mainworks.mjs'),
    },
  });

  const apiStub = async (path: string): Promise<any> => {
    if (path.startsWith('work-snapshot')) return { work: [], now: new Date().toISOString(), workerVerifications: [] };
    if (path === 'flow') return { '6h': {}, '24h': {}, '7d': {}, onboarding: {} };
    if (path === 'not-moving') return { notMoving: [], held: [] };
    if (path.startsWith('agent-registry')) return { runtimes: [], accounts: [], roles: [] };
    if (path === 'master/messages') return { messages: [] };
    if (path === 'status') return { setup: {} };
    if (path === 'owner') return { owner: { name: 'Owner', email: 'owner@example.com' } };
    if (path === 'slowest-query') return {};
    if (path === 'database-bound') return {};
    if (path.startsWith('events?')) return [];
    return {};
  };

  await withEnv(missingSocketEnv, async () => {
    const run = childRunner({ env: { ...process.env } });

    // Direct workspace list failure names stderr and exit code, never bare 'Command failed'.
    await assert.rejects(
      () => herdrJson(['workspace', 'list'], run),
      (error: Error) => {
        assert.ok(error.message.includes(stubStderr), `expected stderr in error, got: ${error.message}`);
        assert.match(error.message, /\bexited 2\b/, `expected exit code 2 in error, got: ${error.message}`);
        assert.equal(error.message.trim(), error.message.split('\n')[0]?.trim(), 'error puts stderr and exit code on the first line');
        assert.doesNotMatch(error.message, /^Command failed: herdr workspace list$/, 'must not be a bare Command failed');
        return true;
      },
    );

    const effects = {
      ...baseEffects,
      inventory: () => sessionInventory(run),
      persist: async (next: typeof state) => { await writeDaemonState(config, next); },
    };

    // Run two cycles with the missing socket variable to verify deduplication (one attention line).
    await runCycle(config, state, effects, () => Date.parse('2026-12-06T19:00:00.000Z'), undefined, () => {});
    await runCycle(config, state, effects, () => Date.parse('2026-12-06T19:01:00.000Z'), undefined, () => {});

    const status = await masterStatusReport(root, config, apiStub, async () => '');
    const herdrAttention = status.attention.filter(entry => /herdr|HERDR_SOCKET_PATH/i.test(`${entry.subject} ${entry.text}`));
    assert.equal(herdrAttention.length, 1, `expected exactly one Herdr attention line, got: ${JSON.stringify(status.attention)}`);
    const [line] = herdrAttention;
    assert.ok(line!.text.includes('HERDR_SOCKET_PATH'), `attention text names the missing piece: ${line!.text}`);
    assert.ok(line!.text.includes(stubStderr), `attention text includes herdr stderr: ${line!.text}`);
    assert.match(line!.text, /\bexited 2\b/, `attention text includes exit code: ${line!.text}`);
    assert.doesNotMatch(line!.text, /Command failed:/, `attention text is not a bare Command failed: ${line!.text}`);
    assert.ok(line!.next.includes('HERDR_SOCKET_PATH'), `attention fix names HERDR_SOCKET_PATH: ${line!.next}`);
  });

  // 4. Inverse action: once HERDR_SOCKET_PATH is restored, the next cycle succeeds and clears the attention line.
  await withEnv(unitEnv, async () => {
    const run = childRunner({ env: { ...process.env } });
    const effects = {
      ...baseEffects,
      inventory: () => sessionInventory(run),
      persist: async (next: typeof state) => { await writeDaemonState(config, next); },
    };
    await runCycle(config, state, effects, () => Date.parse('2026-12-06T19:02:00.000Z'), undefined, () => {});
    const status = await masterStatusReport(root, config, apiStub, async () => '');
    const herdrAttention = status.attention.filter(entry => /herdr|HERDR_SOCKET_PATH/i.test(`${entry.subject} ${entry.text}`));
    assert.equal(herdrAttention.length, 0, `attention line clears once Herdr answers again, got: ${JSON.stringify(herdrAttention)}`);
  });
});

test('e2e:loop-herdr-environment — a herdr refusal is not a host cause; only a missing herdr executable is', async () => {
  const refusal = Object.assign(new Error('Command failed'), { status: 1, stderr: '{"code":"workspace_not_found","message":"workspace w1V not found"}\n' });
  const error = await herdrJson(['tab', 'create', '--workspace', 'w1V'], () => { throw refusal; }).then(() => null, (failure: Error) => failure);
  assert.match(error!.message, /exited 1: .*workspace w1V not found/);
  assert.equal(herdrEnvironmentCause(error!.message), null, 'a refusal names no missing environment piece');
  assert.equal(hostCause(error!.message), null, 'a refusal does not pause retries as a host fault');
  assert.equal(hostCause('check output mentions XDG_RUNTIME_DIR and herdr.sock'), null, 'socket words in check output are not a host fault');
  const missing = Object.assign(new Error('spawn herdr ENOENT'), { cause: new Error('spawn herdr ENOENT') });
  const spawnError = await herdrJson(['workspace', 'list'], () => { throw missing; }).then(() => null, (failure: Error) => failure);
  assert.equal(hostCause(spawnError!.message)?.key, 'missing tool herdr');
  assert.equal(herdrEnvironmentCause(spawnError!.message)?.missing, 'herdr binary');
});

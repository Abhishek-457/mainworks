import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import type { ChildRun } from '../src/child-runner.js';
import { proposedRuntimes, unobservedQuota, type FleetSession } from '../src/model/registry.js';
import { registryDocFixture } from './helpers/registry-fixture.js';
import type { FleetClient } from '../src/fleet.js';
import { launchMasterSession } from '../src/master/master-session.js';
import { startAgentSession } from '../src/master/launch.js';
import { masterConfinementVariable } from '../src/master/confinement.js';
import { loadStoredMasterConfig, masterSettingsFromArgs, saveMasterSettings } from '../src/master/config.js';
import { operationsCommand } from '../src/cli/master/operations.js';
import { unhandled, type MasterSession } from '../src/cli/master/session.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { loopRestartRequestPath } from '../src/daemon/state.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';
import { typedRuntime } from './helpers/launch-shell.js';

// GY-4899: an install on a host that is already a sandbox runs its Lead without the bwrap or
// Seatbelt wrapper once `lead config leadSandbox=off` is set; every other session stays confined.

const runtimeFixture = fileURLToPath(new URL('fixtures/master-runtime.mjs', import.meta.url));

async function install(label: string) {
  const scratch = await temporaryDirectory(label);
  const root = await realpath(await temporaryDirectory('checkout', scratch));
  const credentials = await temporaryDirectory('coordinator', scratch), home = await temporaryDirectory('claude-a', scratch);
  await gitRepo({ root });
  const binary = join(root, 'bin');
  await mkdir(binary, { recursive: true });
  await writeFile(join(binary, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${runtimeFixture}' "$@"\n`, { mode: 0o700 });
  // A pass-through bwrap stub runs the command after the wrapper's `--`, so hosts that cannot nest namespaces run it too.
  await writeFile(join(binary, 'bwrap'), '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--" ]; then shift; exec "$@"; fi; shift; done\nexit 1\n', { mode: 0o700 });
  const config = loopConfig({ repository: 'owner/sandboxed', hostId: 'test-host', credentialFile: join(credentials, 'coordinator.token'), cliPath: fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url)), githubAppId: 1, masterAgentName: 'sandboxed-lead', run: { launchStartSeconds: 10 } });
  await writeFile(join(credentials, 'coordinator.token'), 't'.repeat(40), { mode: 0o600 });
  await mkdir(join(root, '.mainworks'), { recursive: true });
  await writeFile(join(root, '.mainworks', 'master.json'), JSON.stringify(config), { mode: 0o600 });
  return { scratch, root, binary, home };
}

/** Launch the Lead the way the loop does, with Herdr faked: returns the typed command, the tab's environment and what the runtime saw. */
async function launchLead(root: string, binary: string, home: string, config: MasterConfig) {
  const account = { name: 'claude-a', runtime: 'claude', model: 'test', credential: { host: 'test-host', home }, enabled: true, maxSessions: null, quota: { ...unobservedQuota } };
  const registry = registryDocFixture({ accounts: [account], runtimes: proposedRuntimes.filter(entry => entry.name === 'claude').map(entry => ({ ...entry, launch: { ...entry.launch, args: [...entry.launch.args, '--setting-sources', 'user'], environment: { PATH: `${binary}:${process.env.PATH}`, GY_RUNTIME: entry.name } } })),
    models: [{ name: 'test', id: null, cost: { inputPerMTok: null, outputPerMTok: null }, capability: { tier: 'strong', contextTokens: null } }], roles: [{ name: 'master', accounts: ['claude-a'], concurrency: 1 }] });
  const client: FleetClient = { document: async () => registry, end: async () => {}, select: async () => {
    const fleetRuntime = registry.runtimes.find(entry => entry.name === account.runtime)!;
    const session: FleetSession = { id: 'allocation-1', role: 'master', account: account.name, runtime: fleetRuntime.name, model: 'test', host: 'test-host', work: null, principal: 'master', selectedAt: new Date().toISOString(), selectedBy: 'master', reason: 'fixture account', skipped: [], endedAt: null, endReason: null };
    return { selected: true, reason: 'fixture account', skipped: [], session, account, runtime: fleetRuntime, model: registry.models[0], revision: 1 };
  } };
  const panes = new Map<string, { env: NodeJS.ProcessEnv; command?: string; child?: ChildProcess }>();
  const resultFile = (pane: string) => join(root, '.mainworks', `${pane}.result.json`);
  let paneId = 0;
  const run: ChildRun = async (_command, args) => {
    const json = (result: unknown) => JSON.stringify({ result });
    if (args[0] === 'tab' && args[1] === 'create') {
      const pane = `pane-${++paneId}`;
      const env: NodeJS.ProcessEnv = { ...process.env, GY_RESULT: resultFile(pane), GY_HOST_PID: String(process.pid) };
      for (let index = 0; index < args.length; index++) if (args[index] === '--env') { const value = args[++index], at = value.indexOf('='); env[value.slice(0, at)] = value.slice(at + 1); }
      panes.set(pane, { env });
      return json({ pane_id: pane, tab_id: `tab-${paneId}` });
    }
    if (args[0] === 'pane' && args[1] === 'run') {
      const pane = panes.get(args[2])!;
      pane.command = typedRuntime(args[3]);
      pane.child = spawn('/bin/sh', ['-c', args[3]], { cwd: root, env: pane.env });
      pane.child.stderr!.on('data', () => {});
      return json({});
    }
    if (args[0] === 'agent' && args[1] === 'get') return json({ agent: { agent: 'claude', agent_status: panes.get(args[2])!.child?.exitCode === null ? 'working' : 'exited' } });
    if (args[0] === 'agent' && args[1] === 'rename') return json({});
    if (args[0] === 'pane' && args[1] === 'read') return json({ text: 'Claude Code fixture runtime ready' });
    if (args[0] === 'pane' && args[1] === 'list') return json({ panes: [] });
    if (args[0] === 'pane' && args[1] === 'close') { const child = panes.get(args[2])?.child; if (child?.exitCode === null) { child.stdin?.end(); await once(child, 'exit').catch(() => {}); } return json({}); }
    throw new Error(`Unexpected fixture Herdr command ${args.join(' ')}`);
  };
  try {
    const launched = await launchMasterSession(root, config, { agents: [], available: true }, 'Handover: continue from master status.', run,
      { registry: client, quota: false, smoke: async () => ({ ok: true, error: null }) });
    const pane = panes.get(launched.pane)!;
    const seen = JSON.parse(await readFile(resultFile(launched.pane), 'utf8'));
    // The runtime's own session id and file paths differ per launch; everything else is compared byte for byte.
    return { command: pane.command!.replaceAll(seen.id, 'SESSION'), env: pane.env, seen };
  } finally {
    for (const pane of panes.values()) if (pane.child && pane.child.exitCode === null) { pane.child.stdin?.end(); await once(pane.child, 'exit').catch(() => {}); }
  }
}

/** The Lead sandbox line `lead status` shows, read through the real status report. */
const sandboxLine = async (root: string) => ((await masterStatusReport(root, await loadStoredMasterConfig(root), async () => ({ work: [], now: new Date().toISOString() }), async () => { throw new Error('no git in the fixture'); })).masterSession as Record<string, unknown>).sandbox;

const wrapped = (command: string) => new RegExp(`\\bbwrap'? '?--setenv'? '?${masterConfinementVariable}'? '?master\\b`).test(command);

test('integration:lead-unconfined-setting — with leadSandbox=off the Lead launches with no sandbox wrapper and no MAINWORKS_CONFINEMENT, seeing host processes; absent or back on, the launch is the confined one byte for byte, and lead status follows the running Lead', { timeout: 180_000 }, async t => {
  if (process.platform !== 'linux') return;
  const { scratch, root, binary, home } = await install('lead-unconfined');
  patchEnv({ [masterConfinementVariable]: undefined, MAINWORKS_CONFIG_HOME: join(scratch, 'config'), MAINWORKS_DATA_HOME: join(scratch, 'data'), PATH: `${binary}:${process.env.PATH}` }, t);

  // A real install already holds its machine folder, which the confinement masks.
  await mkdir(join(scratch, 'config', 'machine'), { recursive: true });
  // Absent: today's confined launch.
  const before = await launchLead(root, binary, home, await loadStoredMasterConfig(root));
  assert.ok(wrapped(before.command), `the Lead is wrapped in bwrap with the confinement variable: ${before.command}`);

  // The one documented command turns it off; the next launch reads it.
  await saveMasterSettings(root, masterSettingsFromArgs(['leadSandbox=off']));
  const off = await loadStoredMasterConfig(root);
  assert.equal(off.run.leadSandbox, 'off');
  assert.equal(await sandboxLine(root), 'The Lead is still sandboxed; close its tab and the loop relaunches it unconfined', 'status reports the running Lead, not only the setting');
  const unconfined = await launchLead(root, binary, home, off);
  assert.ok(!unconfined.command.includes('bwrap') && !unconfined.command.includes('sandbox-exec'), `no bwrap or Seatbelt wrapper: ${unconfined.command}`);
  assert.ok(!unconfined.command.includes(masterConfinementVariable) && unconfined.env[masterConfinementVariable] === undefined, 'no confinement variable in the command or the tab');
  assert.equal(unconfined.seen.confinement, null, 'the runtime itself has no MAINWORKS_CONFINEMENT');
  assert.equal(unconfined.seen.hostPidVisible, true, 'the runtime sees a host process');
  assert.ok(unconfined.seen.request.includes('Handover: continue from master status.'), 'the Lead runtime really started on its request');
  assert.equal(await sandboxLine(root), 'The Lead runs unconfined (leadSandbox=off)');

  // Back on: identical to the absent setting.
  await saveMasterSettings(root, masterSettingsFromArgs(['leadSandbox=on']));
  const on = await loadStoredMasterConfig(root);
  assert.equal(on.run.leadSandbox, undefined, 'on clears the setting');
  assert.equal(await sandboxLine(root), 'The Lead still runs unconfined; close its tab and the loop relaunches it sandboxed', 'restoring the setting does not claim the running Lead is sandboxed');
  const after = await launchLead(root, binary, home, on);
  assert.equal(after.command, before.command, 'the confined launch is byte-identical');
  assert.equal(after.env[masterConfinementVariable], before.env[masterConfinementVariable]);
  assert.equal(await sandboxLine(root), undefined, 'a sandboxed Lead with the setting absent shows no line');
});

test('integration:lead-unconfined-setting — builder, reviewer, planner and caretaker launches stay confined whatever the setting says', async t => {
  const { scratch, root, binary } = await install('lead-unconfined-others');
  patchEnv({ [masterConfinementVariable]: undefined, MAINWORKS_CONFIG_HOME: join(scratch, 'config'), MAINWORKS_DATA_HOME: join(scratch, 'data'), PATH: `${binary}:${process.env.PATH}` }, t);
  await saveMasterSettings(root, masterSettingsFromArgs(['leadSandbox=off']));
  // Only the two Lead launchers read the setting, and they launch with the master confinement.
  for (const file of ['src/master/master-session.ts', 'src/master/harness.ts'])
    assert.match(readFileSync(join(import.meta.dirname, '..', file), 'utf8'), /confinement: 'master', unconfined: config\.run\.leadSandbox === 'off'/, `${file} reads the setting for the Lead`);
  const { execFileSync } = await import('node:child_process');
  const readers = execFileSync('git', ['grep', '-l', 'leadSandbox', '--', 'src'], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' }).trim().split('\n').sort();
  assert.deepEqual(readers, ['src/cli/master-status.ts', 'src/cli/master.ts', 'src/cli/master/fleet.ts', 'src/master/config.ts', 'src/master/harness.ts', 'src/master/launch.ts', 'src/master/master-session.ts', 'src/master/profiles.ts'], 'no other launcher reads it');
  // Even a non-Lead launch that carried the flag is confined: it only lifts the master confinement.
  const typed: string[] = [];
  const run: ChildRun = async (_command, args) => { if (args[0] === 'pane' && args[1] === 'run') { typed.push(typedRuntime(args[3])); throw new Error('stop after typing'); } return JSON.stringify({ result: {} }); };
  for (const role of ['builder', 'reviewer', 'planner', 'caretaker']) {
    await assert.rejects(startAgentSession(`${role}-session`, 'claude', 'pane-1', ['--setting-sources', 'user'], 'work', run, { directory: root, coordinatorRoot: root, unconfined: true, environment: { PATH: `${binary}:${process.env.PATH}` } }), /stop after typing/);
    assert.ok(typed.at(-1)!.includes('bwrap'), `${role} is wrapped in bwrap: ${typed.at(-1)}`);
  }
});

test('integration:lead-unconfined-setting — an unconfined Lead restarts directly, lead status says what the running Lead has, and the sandboxed Lead cannot lift its own sandbox', async t => {
  const { scratch, root } = await install('lead-unconfined-restart');
  patchEnv({ MAINWORKS_CONFIG_HOME: join(scratch, 'config'), MAINWORKS_DATA_HOME: join(scratch, 'data') }, t);
  await saveMasterSettings(root, masterSettingsFromArgs(['leadSandbox=off']));
  const master = await loadStoredMasterConfig(root);
  const printed: unknown[] = [];
  const session = { id: 'restart', args: ['fixture'], print: (value: unknown) => { printed.push(value); }, root, master, coordinator: { actor: { id: 'master' } } } as unknown as MasterSession;
  // Unconfined: restart is not a filed request; it falls through to the direct restart.
  patchEnv({ [masterConfinementVariable]: undefined }, t);
  assert.equal(await operationsCommand(session), unhandled, 'the unconfined Lead acts directly');
  assert.ok(!existsSync(loopRestartRequestPath(master)), 'no restart request is filed');
  // Confined (the inverse): the request is filed for the loop.
  const restore = patchEnv({ [masterConfinementVariable]: 'master' });
  try {
    await operationsCommand(session);
    assert.ok(existsSync(loopRestartRequestPath(master)), 'the confined Lead files a restart request');
    await assert.rejects(import('../src/cli/master/fleet.js').then(({ fleetCommand }) => fleetCommand({ ...session, id: 'config', args: ['leadSandbox=on'] } as MasterSession)), /from the host shell/);
  } finally { restore(); }
  // Status before any launch with the setting: the running Lead is still sandboxed; back on, no line.
  assert.equal(await sandboxLine(root), 'The Lead is still sandboxed; close its tab and the loop relaunches it unconfined');
  await saveMasterSettings(root, masterSettingsFromArgs(['leadSandbox=on']));
  assert.equal(await sandboxLine(root), undefined);
  // Documented in the reference in under ten lines.
  const docs = readFileSync(join(import.meta.dirname, '..', 'docs', 'reference.md'), 'utf8');
  const section = docs.slice(docs.indexOf('## Lead sandbox'), docs.indexOf('\n## ', docs.indexOf('## Lead sandbox') + 1)).trim().split('\n');
  assert.ok(section.length < 10 && section.some(line => line.includes('mainworks lead config leadSandbox=off')) && section.some(line => /next Lead launch/.test(line)), section.join('\n'));
});

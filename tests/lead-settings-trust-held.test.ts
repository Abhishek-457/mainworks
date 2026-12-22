import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChildRun } from '../src/child-runner.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { runCycle } from '../src/daemon/cycle.js';
import { masterLaunchKey, trustHoldLine, trustHoldNext } from '../src/daemon/cycle-master.js';
import { emptyDaemonState, readDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { detectConsentPrompt, ownCheckoutTrustAnswer } from '../src/consent-prompt.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterConfinementVariable } from '../src/master/confinement.js';
import { awaitRuntimeStart, SessionStartError, startAgentSession, type StartBounds } from '../src/master/launch.js';
import { launchMasterSession } from '../src/master/master-session.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { loopConfigWithToken, loopEffects } from './helpers/loop-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';

// GY-5246: a Claude Lead launch whose screen ends on the folder-trust prompt for settings.local.json
// is never answered with trust; the loop holds the launch behind one attention line naming the file
// until the file changes, instead of opening a pane each backoff.

const iso = (at: number) => new Date(at).toISOString();

/** Claude Code 2.1's folder-trust dialog for a folder holding a settings file, as the cortex Lead met it: its confirm dialog hides the option numbers and starts on "No, exit". */
const settingsTrustDialog = (folder: string, settings = '.claude/settings.local.json') => [
  ' Accessing workspace:', '', ` ${folder}`, '',
  " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.", '',
  " Claude Code'll be able to read, edit, and execute files here.", '',
  ` Trusting this folder loads ${settings}.`, '',
  ' ❯ No, exit', '   Yes, I trust this folder', '',
  ' Enter to confirm · Esc to cancel',
].join('\n');
/** The same question with numbered options, the spelling an older Claude Code draws and the only one a rule can answer by number. */
const settingsAbsolute = '/home/operator/code/cortex/.claude/settings.local.json';
const numberedTrustDialog = (settings: string | null) => [
  ' Do you trust the files in this folder?', '', ' /home/operator/code/cortex', '',
  ' Claude Code may read, write, or execute files contained in this directory.', '',
  ...(settings ? [` Trusting this folder loads ${settings}.`, ''] : []),
  ' ❯ 1. Yes, I trust this folder', '   2. No, exit',
].join('\n');

test('e2e:create-work-item — a Lead launch whose screen ends on the settings.local.json folder-trust prompt is never trusted, is not relaunched while the file is unchanged, and status names the file once', { timeout: 180_000 }, async t => {
  const home = await temporaryDirectory('lead-settings-trust-home');
  // A home, and host account records, of the test's own (GY-5133).
  patchEnv({ HOME: home, [hostAccountsVariable]: join(home, 'accounts') }, t);
  const { config } = await loopConfigWithToken('lead-settings-trust', { cliPath: '/bin/mainworks' });
  const root = await temporaryDirectory('lead-settings-trust-checkout');
  await gitRepo({ root });
  // Herdr is faked below, so no runtime runs: bwrap is on PATH for the wrapper's words, and, as a process
  // already inside the master boundary, the launch skips its host namespace probe (as master-mission-line does).
  await writeFile(join(root, 'bwrap'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  patchEnv({ PATH: `${root}:${process.env.PATH}`, [masterConfinementVariable]: 'master' }, t);
  const settings = join(root, '.claude', 'settings.local.json');
  let clock = Date.parse('2026-12-07T09:00:00Z');
  const registry = memoryRegistry(undefined, { now: () => clock });
  registry.mutate('apply', { runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'), models: [{ name: 'opus', id: null }],
    accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: config.hostId, home: null } }],
    roles: [{ name: 'master', accounts: ['claude-a'], concurrency: 1 }], reason: 'fixture' });
  // The fixture Herdr: a pane shows the trust dialog while the settings file exists, as Claude Code does.
  const panes: { pane: string; keys: string[][]; closed: boolean }[] = [];
  /** Set for one launch: the owner removes the settings file while the pane that stopped on it is being closed. */
  let removedAtClose = false;
  const run: ChildRun = async (_command, given) => {
    const args = herdrSubcommand(given), json = (result: unknown) => JSON.stringify({ result });
    if (args[0] === 'tab' && args[1] === 'create') { panes.push({ pane: `p${panes.length + 1}`, keys: [], closed: false }); return json({ pane_id: panes.at(-1)!.pane, tab_id: `t${panes.length}` }); }
    const pane = panes.find(entry => entry.pane === args[2]);
    if (args[0] === 'pane' && args[1] === 'send-keys') { pane!.keys.push(args.slice(3)); return json({}); }
    if (args[0] === 'pane' && args[1] === 'read') return pane && existsSync(settings) ? settingsTrustDialog(root) : 'Claude Code v2.1.332\n∙ Working… (esc to interrupt)\n';
    if (args[0] === 'agent' && args[1] === 'get') return json({ agent: { agent: 'claude', agent_status: 'idle' } });
    if (args[0] === 'pane' && args[1] === 'close') { pane!.closed = true; if (removedAtClose) { removedAtClose = false; await rm(settings); } return json({}); }
    if (args[1] === 'list') return json({ panes: [], tabs: [], agents: [] });
    return json({});
  };
  let state = emptyDaemonState(config);
  // What Herdr lists: empty until a Lead is on screen.
  const visible: { name: string; pane_id: string; agent: string; agent_status: string }[] = [];
  const effects = loopEffects({
    snapshot: async () => ({ work: [], now: iso(clock) }),
    agents: () => visible, herdr: () => ({ agents: visible, available: true }),
    dispatch: async () => { throw new Error('no worker dispatch in this test'); },
    masterSession: {
      // The loop's own launcher end to end: the registry pick, the Lead's rules file, the confined launch and its start bound.
      launch: async handover => {
        const { delivery: _, ...launched } = await launchMasterSession(root, config, { agents: [], available: true }, handover, run, { registry: registry.client, quota: false, now: () => clock });
        return launched;
      },
      end: async (id, reason) => { await registry.client.end(id, reason); },
    },
  });
  const cycle = async () => { await runCycle(config, state, effects, () => clock); clock += 20_000; };
  const held = () => state.master.trustHold;

  // The first launch stops on the prompt: nothing is typed into it, and its pane is closed.
  await cycle();
  assert.equal(panes.length, 1, 'the Lead is launched once');
  assert.deepEqual(panes[0]!.keys, [], 'the folder-trust prompt that would load settings.local.json is never answered, not with trust');
  assert.ok(panes[0]!.closed, 'the pane that stopped on it is closed');
  assert.equal(state.actions[masterLaunchKey]?.state, 'failed');
  assert.match(state.actions[masterLaunchKey]!.detail, /settings\.local\.json/, 'the failure names the file');
  assert.deepEqual(registry.live(), [], 'the launch holds no registry session while it waits');

  // Cycles across every backoff window open no pane while the file is unchanged.
  for (const later of [20_000, 60_000, 5 * 60_000, 16 * 60_000, 60 * 60_000]) { clock += later; await cycle(); }
  assert.equal(panes.length, 1, 'the Lead is not relaunched while the file is unchanged');

  // Status carries one attention line naming the file and what the owner can do.
  const status = async () => masterStatusReport(root, config, async () => ({ work: [], now: iso(clock) }), async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
  const trustLines = async () => (await status()).attention.filter(line => /settings\.local\.json/.test(`${line.text} ${line.next}`));
  await writeDaemonState(config, state);
  const lines = await trustLines();
  assert.equal(lines.length, 1, JSON.stringify((await status()).attention));
  assert.ok(lines[0]!.text.includes(settings), lines[0]!.text);
  assert.match(lines[0]!.next, /trust the folder once/i, lines[0]!.next);
  assert.match(lines[0]!.next, /file changes/, 'the line says when the Lead launches again');
  assert.ok(lines[0]!.next.includes(settings), lines[0]!.next);

  // The hold is the loop's saved state: a loop restarted from it launches nothing either.
  state = await readDaemonState(root, config);
  assert.equal(state.master.trustHold?.file, settings);
  clock += 60_000; await cycle();
  assert.equal(panes.length, 1, 'a restarted loop keeps the hold');

  // A Lead that is on screen was not held: the loop adopts it and the hold, with its line, ends.
  visible.push({ name: config.masterAgentName, pane_id: 'pM', agent: 'claude', agent_status: 'working' });
  await cycle();
  assert.equal(state.master.adopted, true);
  assert.equal(held(), null, 'a Lead on screen is not held');
  await writeDaemonState(config, state);
  assert.deepEqual(await trustLines(), []);

  // That Lead goes: the loop launches again, and the prompt is still never answered.
  visible.length = 0;
  await cycle();
  assert.equal(panes.length, 2, 'with no hold the Lead is launched again');
  assert.deepEqual(panes[1]!.keys, [], 'and still nothing is typed into the prompt');
  assert.ok(panes[1]!.closed);
  assert.equal(held()?.leadRules, true, 'the file is the one the Lead\'s own rules were written into at the launch');

  // The owner changes the file: the next cycle launches the Lead again, never trusted.
  await rm(settings);
  await cycle();
  assert.equal(panes.length, 3, 'a changed file launches the Lead again');
  assert.deepEqual(panes[2]!.keys, []);
  // The launcher writes the Lead's own rules back into that file before each launch, so the prompt returns with the file and the hold with it.
  assert.ok(existsSync(settings), 'the Lead\'s rules file is written back at the launch');
  assert.equal(held()?.file, settings);
  clock += 60 * 60_000; await cycle();
  assert.equal(panes.length, 3, 'held again until the file changes once more');

  // A changed file at the same path releases the hold the same way: the Lead is launched once more, never trusted.
  const before = await readFile(settings, 'utf8');
  await writeFile(settings, `${before}\n`);
  await cycle();
  assert.equal(panes.length, 4, 'a changed file launches the Lead again');
  assert.deepEqual(panes[3]!.keys, [], 'and still nothing is typed into the prompt');
  assert.equal(held()?.file, settings);
  clock += 60 * 60_000; await cycle();
  assert.equal(panes.length, 4, 'held on the file as the launcher rewrote it');

  // A file the owner removed while the pane that stopped on it was closing holds nothing: there is no file left
  // to watch for a change. The failure still names the file, the next cycle launches again, and — the launcher
  // writing the Lead's rules file back — that launch is the one held.
  removedAtClose = true;
  await writeFile(settings, `${await readFile(settings, 'utf8')}\n`);
  await cycle();
  assert.equal(panes.length, 5, 'a changed file launches the Lead again');
  assert.deepEqual(panes[4]!.keys, []);
  assert.equal(held(), null, 'a file already gone when the launch fails holds nothing');
  assert.match(state.actions[masterLaunchKey]!.detail, /settings\.local\.json/, 'and the failure still names the file');
  assert.ok(!existsSync(settings));
  await cycle();
  assert.equal(panes.length, 6, 'with no hold the next cycle launches again');
  assert.deepEqual(panes[5]!.keys, [], 'and still nothing is typed into the prompt');
  assert.equal(held()?.file, settings, 'and that launch is the one held');
  clock += 60 * 60_000; await cycle();
  assert.equal(panes.length, 6, 'held from then on until the file changes');
});

test('e2e:create-work-item — the settings.local.json folder-trust prompt is never answered, where the launcher answers the plain one, and the refusal names the file', async () => {
  const command = 'GY=/c/.mainworks/launch/mainworks-master-cortex; claude --permission-mode bypassPermissions "$(cat "$GY.request")"';
  /** A Herdr pane on a virtual clock that shows its screen until the keys it accepts arrive, then the runtime at work. */
  class StubPane {
    keys: string[][] = [];
    now = Date.now();
    constructor(private screen: string, private accepts: string[]) {}
    bounds(): StartBounds { return { clock: () => this.now, wait: (ms: number) => { this.now += ms; } }; }
    run = (_command: string, args: string[]): string => {
      const json = (result: unknown) => JSON.stringify({ result });
      const accepted = this.keys.some(sent => sent.join(' ') === this.accepts.join(' '));
      if (args[0] === 'pane' && args[1] === 'send-keys') { this.keys.push(args.slice(3)); return ''; }
      if (args[0] === 'pane' && args[1] === 'read') return accepted ? 'Claude Code\n∙ Working… (esc to interrupt)\n' : this.screen;
      if (args[0] === 'agent' && args[1] === 'get') return json({ agent: { agent: 'claude', agent_status: accepted ? 'working' : 'idle' } });
      return json({});
    };
  }
  const root = await temporaryDirectory('lead-settings-trust-launcher');

  // Numbered: the one spelling the install's own checkout's rule (GY-3336) answers, so the launch runs there.
  const numbered = new StubPane(numberedTrustDialog('.claude/settings.local.json'), ['1']);
  await assert.rejects(leadLaunch(root, numbered),
    (error: unknown) => error instanceof SessionStartError && error.startCase === 'awaiting consent' && error.settingsFile === join(root, '.claude', 'settings.local.json') && /would load \.claude\/settings\.local\.json/.test(error.message));
  assert.deepEqual(numbered.keys, [], 'never answered, not even for the install\'s own checkout');
  assert.equal(detectConsentPrompt(numberedTrustDialog('.claude/settings.local.json'), [ownCheckoutTrustAnswer])?.keys, null);

  // Unnumbered, as Claude Code 2.1 draws it: the same refusal, the same file.
  const unnumbered = new StubPane(settingsTrustDialog(root), ['1']);
  await assert.rejects(awaitRuntimeStart('w1V:pC1', 'claude', command, unnumbered.run, { ...unnumbered.bounds(), trustFolder: true }),
    (error: unknown) => error instanceof SessionStartError && error.settingsFile === '.claude/settings.local.json');
  assert.deepEqual(unnumbered.keys, []);
  assert.equal(detectConsentPrompt(settingsTrustDialog(root))?.loads, '.claude/settings.local.json');
  // The file named by its absolute path, the other way a runtime may name it: detected all the same on the
  // numbered dialog, which the install's own checkout's rule would otherwise answer.
  const absolute = numberedTrustDialog(settingsAbsolute);
  assert.equal(detectConsentPrompt(absolute, [ownCheckoutTrustAnswer])?.keys, null, 'never answered, wherever the file is named by its absolute path');
  assert.equal(detectConsentPrompt(absolute)?.loads, settingsAbsolute);
  // Two files listed under "loads:", one a line: the first names the hold, and the numbered dialog is still never answered.
  const listed = [' Do you trust the files in this folder?', '', ' Trusting this folder loads:', '   .claude/settings.json', '   .claude/settings.local.json', '', ' ❯ 1. Yes, I trust this folder', '   2. No, exit'].join('\n');
  assert.equal(detectConsentPrompt(listed, [ownCheckoutTrustAnswer])?.keys, null, 'a listed settings file is never trusted either');
  assert.equal(detectConsentPrompt(listed)?.loads, '.claude/settings.json');

  // The same dialog without the settings line is still answered for the install's own checkout (GY-3336 is unchanged).
  const plain = new StubPane(numberedTrustDialog(null), ['1']);
  const started = await leadLaunch(root, plain);
  assert.equal(started.started.state, 'started');
  assert.deepEqual(plain.keys, [['1']]);
  assert.equal(detectConsentPrompt(numberedTrustDialog(null))?.loads, undefined);

  // What the detection must not read as a settings prompt: the words quoted by a session over an unrelated list, or over a dialog of another kind.
  for (const screen of [
    `● Implemented login handling.\nTrusting this folder loads .claude/settings.local.json.\n● Next I will:\n1. Update the docs\n2. Run the tests`,
    `1 hook is new or changed.\nTrusting this folder loads .claude/settings.local.json.\n❯ 1. Review hooks\n2. Trust all and continue\n3. Continue without trusting`,
    numberedTrustDialog('.claude/settings.local.json').replace('Trusting this folder loads', 'Trusting this folder downloads'),
  ]) assert.equal(detectConsentPrompt(screen, [ownCheckoutTrustAnswer])?.loads, undefined, screen.split('\n')[0]);
  // The same words in the session's output well above a plain trust dialog do not make it a settings prompt.
  const quoted = ['● Implemented login handling.', 'Trusting this folder loads .claude/settings.local.json.', ...Array(6).fill('● Reading src/main.ts'), numberedTrustDialog(null)].join('\n');
  assert.deepEqual(detectConsentPrompt(quoted, [ownCheckoutTrustAnswer])?.keys, ['1']);

  // What the owner can do depends on the file: one the launcher rewrites at each launch cannot be removed for good.
  assert.match(trustHoldNext('/c/.claude/settings.json', false), /^Remove \/c\/\.claude\/settings\.json from the Lead's checkout, or trust the folder once in the Lead's Claude Code and then touch it; the Lead launches again when the file changes$/);
  assert.match(trustHoldNext('/c/.claude/settings.local.json', true), /^Trust the folder once in the Lead's Claude Code, then touch \/c\/\.claude\/settings\.local\.json; the Lead launches again when the file changes\. Removing it does not last: the Lead's own rules are written back into it at each launch$/);
  assert.match(trustHoldLine('/c/.claude/settings.local.json'), /^The Lead does not start: Claude Code asks to trust its folder, which would load \/c\/\.claude\/settings\.local\.json, and Mainworks never accepts that\.$/);
});

/** A launch the way the loop's Lead gets it: its directory is the coordinator checkout, the folder whose trust the launcher answers (master-session.ts). */
const leadLaunch = (directory: string, pane: { run: ChildRun; bounds: () => StartBounds }) =>
  startAgentSession('mainworks-master-cortex', 'claude', 'w1V:pC1', ['--permission-mode', 'bypassPermissions'], 'Run the loop', pane.run,
    { directory, coordinatorRoot: directory, confinement: false, ...pane.bounds() });

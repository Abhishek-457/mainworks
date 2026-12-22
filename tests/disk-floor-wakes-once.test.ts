import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { emptyDaemonState, daemonStatePath } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import type { Work } from '../src/model.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5070: while free space stays below the floor the master is woken once per episode, and again only
// when an item's build, trial or merge comes to wait on the disk — not on every pass or volume reshuffle.

const startAt = Date.parse('2026-12-06T12:00:00.000Z');
const item = (key: string, fields: Partial<Work>) => workFixture({ id: `id-${key}`, key, title: key, priority: 1, gates: [],
  criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }], createdAt: new Date(startAt).toISOString(), updatedAt: new Date(startAt).toISOString(),
  stageEnteredAt: new Date(startAt).toISOString(), ...fields });

test('unit:disk-floor-wakes-once — below the floor across many passes the master wakes once per episode and once per item that comes to wait on the disk; lead status shows the shortage throughout', async () => {
  const directory = await temporaryDirectory('disk-floor-wakes-once');
  const config = loopConfig({ credentialFile: join(directory, 'coordinator.token'), cliPath: '/bin/mainworks', masterAgentName: 'master', run: { diskFloorGb: 30 } });
  const state = emptyDaemonState(config);
  let now = startAt, pass = 0;
  // Owner data fills the disk: the data volume drifts around the floor while the docker root stays below it.
  let free = (n: number) => [{ path: '/var/lib/docker', freeBytes: 12e9 }, { path: '/home', freeBytes: (n % 2 ? 25 : 35) * 1e9 }];
  let work: Work[] = [item('GY-1', { stage: 'backlog' }), item('GY-9', { stage: 'test', hold: true, holdReason: 'owner hold', heldBy: 'operator' })];
  const wakes: string[] = [];
  const effects = loopEffects({
    snapshot: async () => ({ work, now: new Date(now).toISOString() }),
    herdr: () => ({ agents: [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }], available: true }),
    diskVolumes: async () => free(pass),
    masterSession: { wake: async (_target, text) => { wakes.push(text); }, launch: async () => { assert.fail('the master is already visible'); } },
  });
  const diskWakes = () => wakes.filter(text => /Disk headroom|disk floor/.test(text));
  const passes = async (count: number) => {
    for (let i = 0; i < count; i += 1) {
      pass += 1; now += 5 * 60_000;
      await runCycle(config, state, effects, () => now);
    }
  };

  // Episode 1, nothing in build, trial or merge (one backlog item, one held): one wake over 40 passes.
  await passes(40);
  assert.equal(diskWakes().length, 1, diskWakes().join('\n---\n'));
  assert.match(diskWakes()[0]!, /Disk headroom/);
  assert.ok(state.diskHeadroom, 'the shortage stands on every pass');

  // AC-2: lead status shows the disk-floor condition while it holds.
  const { root } = await gitRepo({ label: 'disk-floor-wakes-once-status' });
  const status = async () => {
    await writeFile(daemonStatePath(config), JSON.stringify(state));
    return masterStatusReport(root, config, async () => ({ work, now: new Date(now).toISOString() }),
      async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }] }) : 'Idle.') : `${'b'.repeat(40)}\n`);
  };
  assert.match(String((await status()).diskHeadroom?.shortage), /below the 30\.0 GB floor/);

  // An item reaches its trial behind the floor: one more wake naming it, then quiet again.
  work = [...work, item('GY-2', { stage: 'test' })];
  await passes(20);
  assert.equal(diskWakes().length, 2, diskWakes().join('\n---\n'));
  assert.match(diskWakes()[1]!, /GY-2's trial waits on the disk floor/);
  assert.doesNotMatch(diskWakes()[1]!, /GY-9/, 'a held item does not wait on the disk');

  // A ready item whose build cannot start: one more wake naming it.
  work = [...work, item('GY-3', { stage: 'ready', ready: true })];
  await passes(20);
  assert.equal(diskWakes().length, 3, diskWakes().join('\n---\n'));
  assert.match(diskWakes()[2]!, /GY-3's build waits on the disk floor/);
  assert.doesNotMatch(diskWakes()[2]!, /GY-2/, 'an item already raised is not raised again');
  assert.match(String((await status()).diskHeadroom?.shortage), /below the 30\.0 GB floor/, 'lead status still shows the shortage');

  // An item already raised moving on to its merge is not a new wait.
  work = work.map(entry => entry.key === 'GY-2' ? { ...entry, stage: 'merge' as const } : entry);
  await passes(10);
  assert.equal(diskWakes().length, 3, diskWakes().join('\n---\n'));

  // Room returns, and nobody is woken for it; the condition leaves lead status.
  free = () => [{ path: '/var/lib/docker', freeBytes: 80e9 }, { path: '/home', freeBytes: 80e9 }];
  await passes(5);
  assert.equal(diskWakes().length, 3);
  assert.equal(state.diskHeadroom, null);
  assert.equal((await status()).diskHeadroom?.shortage, undefined);

  // Episode 2: it falls again — one wake for the episode and the items waiting behind it, over 30 passes.
  free = () => [{ path: '/var/lib/docker', freeBytes: 12e9 }, { path: '/home', freeBytes: 80e9 }];
  await passes(30);
  assert.equal(diskWakes().length, 4, diskWakes().join('\n---\n'));
  assert.match(diskWakes()[3]!, /Disk headroom/);
});

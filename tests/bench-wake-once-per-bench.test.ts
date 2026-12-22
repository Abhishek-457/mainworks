import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import type { ChildRun } from '../src/child-runner.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { benchHost, readHostReadings } from '../src/hosts.js';
import type { Principal, Work } from '../src/model.js';
import { encodeLoopHosts, loopHostsHeader, loopPresenceHeader, loopRegistry } from '../src/model/loop-presence.js';
import { overviewBottleneck, type Bottleneck } from '../src/model/overview-bottleneck.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import type { Engine } from '../src/engine.js';
import { apiOk } from './helpers/api.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5601: Huck's Lead got 8+ identical 'Test machine benched' wakes in 10 minutes for one bench (12-09 23:15Z). A test machine's
// wake is keyed by the machine and its bench's end or its away episode, so one bench and one offline episode each wake the Lead
// once whatever the probe time, the item or the banner's age; a new bench or another machine wakes once more; an offline machine
// alternating with benched wakes each state at most once until it is back; 0 affected never wakes.

const minute = 60_000;
const hostA = 'gy-compute@host-a', hostB = 'gy-compute@host-b';
const probeAnswer = ['shim ' + hostShimDigest, 'verbs ' + hostShimVerbs.join(' '), 'user 1001 gy-compute', 'cores 32', 'load 1.70', 'temp-median 51', 'cpu 100 0 100 800 0 0 0 0 0 0', 'runs 0'].join('\n');
const unreachable = 'ssh: connect to host host-a port 22: Connection timed out';
/** The probe stand-in: every machine answers the shim probe; one in `silent` is unreachable over SSH. */
const probes = (silent: () => boolean): ChildRun => async (command, args) => {
  const target = args.find(arg => arg.startsWith('gy-compute@'));
  if (command === 'sh' || (command === 'ssh' && target)) {
    if (args.includes('-G')) return `user gy-compute\nhostname ${target!.split('@')[1]}\n`;
    if (silent() && target === hostA) throw Object.assign(new Error(unreachable), { status: 255, stderr: unreachable });
    return probeAnswer;
  }
  throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
};
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const credentials = [operator, coordinator].map(principal => ({ ...principal, token: `bench-wake-once-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(entry => entry.id === principal.id)!.token;
let url = '', engine: Engine;
useTestStore('bench-wake-once-per-bench', { leaseSeconds: 300, repository: 'owner/bench-wake', credentials }, ctx => { url = ctx.url; engine = ctx.engine; });
const call = (as: Principal, path: string, body?: unknown, headers: Record<string, string> = {}) => apiOk(url, token(as), path, { method: body === undefined ? 'GET' : 'POST', body, headers });
/** One open item on the board: one piece of work a machine's state affects. */
const filed = async () => {
  const item = await call(operator, 'work', { type: 'chore', title: 'Export the monthly report', why: 'Owners need it', simplest: 'Export it', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }], policy: { checks: ['test'], review: true } }) as Work;
  await call(operator, `work/${item.id}/ready`, { expectedRevision: item.revision, reason: 'Ready to build' });
  return item;
};
const retired = (item: Work) => call(operator, `work/${item.id}/close`, { kind: 'obsolete', reason: 'The report went out another way' });

/**
 * One loop over two build machines, its clock on `mock.timers`. Each cycle names on its coordination read the machines it read on
 * the previous one and reads them again in its close step (src/daemon/cycle-close.ts); the Overview's bottleneck is computed from
 * the machines the control plane holds, aged by the loop's clock.
 */
async function loop(label: string) {
  const dir = await temporaryDirectory(label);
  const file = join(dir, 'hosts.json');
  await writeFile(file, JSON.stringify([hostB, hostA].map(target => ({ target, addedAt: '2026-12-09T00:00:00.000Z' }))));
  const config = loopConfig({ credentialFile: join(dir, 'coordinator.token'), cliPath: '/bin/mainworks', hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } });
  const state = emptyDaemonState(config), wakes: string[] = [], start = Date.now();
  let now = start, fail = false, silent = false;
  const work = async (headers: Record<string, string> = {}) => (await call(coordinator, 'work-snapshot', undefined, { [coordinationViewHeader]: 'coordination', ...headers })).work as Work[];
  const effects = loopEffects({
    snapshot: async () => ({ work: await work({ [loopPresenceHeader]: '60', [loopHostsHeader]: encodeLoopHosts(state.hosts) }), now: new Date(now).toISOString() }),
    hostReadings: previous => readHostReadings(previous, { file, knownHosts: join(dir, 'known_hosts'), run: probes(() => silent), local: 'here' }),
    // No not-moving read: its report is measured once a minute and would carry the previous test's board.
    flow: async () => ({ notMoving: [], bottleneck: overviewBottleneck({ hosts: loopRegistry(engine).hosts(new Date(now)) }, await work(), now) }),
    herdr: () => ({ agents: [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }], available: true }),
    dispatch: async () => { throw new Error('no worker launches in this test'); },
    masterSession: { wake: async (_target, text) => { if (fail) throw new Error('delivery unavailable'); wakes.push(text); }, launch: async () => { assert.fail('the master is already visible'); } },
  });
  return { state, wakes, file, start,
    silent: (value: boolean) => { silent = value; }, fail: (value: boolean) => { fail = value; },
    cycleAt: async (minutes: number) => { now = start + minutes * minute; mock.timers.setTime(now); await runCycle(config, state, effects, () => now); },
    benchWakes: () => wakes.filter(text => text.includes('Test machine benched')),
    offlineWakes: () => wakes.filter(text => text.includes('Test machine offline')),
    wakesFor: (host: string) => wakes.filter(text => text.includes(`Test machine ${host} `)),
    banner: async (): Promise<Bottleneck | null> => overviewBottleneck({ hosts: loopRegistry(engine).hosts(new Date(now)) }, await work(), now),
    host: (name: string) => state.hosts.find(entry => entry.host === name)!,
    machineSubjects: () => Object.keys(state.master.subjects).filter(key => key.startsWith('machine-')).sort() };
}

test('unit:bench-wake-once-per-bench — one bench wakes the Lead once while its probe time advances every cycle; a new bench on that host and a bench on another host wake once more; 0 affected never wakes', async () => {
  const f = await loop('bench-wake-once-per-bench');
  const start = f.start, iso = (minutes: number) => new Date(start + minutes * minute).toISOString();
  mock.timers.enable({ apis: ['Date'], now: start });
  try {
    // The merge writer benches host-a for a silent shard. Its probe keeps answering, so its probe time moves every cycle.
    await benchHost(hostA, 'shard 3 silent for 5 min with no CPU use or output', { file: f.file });
    for (const at of [1, 6, 11]) await f.cycleAt(at);
    // Benched again before the first bench ends (another silent shard): the machine is away the whole time.
    await benchHost(hostA, 'shard 1 silent for 5 min with no CPU use or output', { file: f.file });
    for (const at of [16, 21, 26, 31]) await f.cycleAt(at);
    // No open work: the banner shows the bench, aged from when the machine went away, but nothing is affected, so the Lead is never woken.
    const idle = await f.banner();
    assert.equal(idle?.title, 'Test machine benched');
    assert.equal(idle?.count, 0);
    assert.equal(idle?.at, iso(1));
    assert.equal(f.host(hostA).at, iso(31), 'the probe time moved with each cycle');
    assert.equal(f.benchWakes().length, 0, f.wakes.join('\n---\n'));

    // Work is filed: one wake for this bench once it has stood 30 minutes, none on later cycles as the probe time keeps moving.
    const item = await filed();
    await f.cycleAt(32);
    assert.equal(f.benchWakes().length, 1, f.wakes.join('\n---\n'));
    assert.match(f.benchWakes()[0]!, /The Overview shows "Test machine benched · 31m", 1 affected\. Next action: Test machine gy-compute@host-a is benched until \d\d:\d\dZ: shard 1 silent for 5 min with no CPU use or output\./);
    for (const at of [33, 36]) await f.cycleAt(at);
    assert.equal(f.host(hostA).at, iso(36));
    assert.equal(f.benchWakes().length, 1, 'the same bench wakes once while its probe time advances\n' + f.benchWakes().join('\n---\n'));

    // A new bench on the same machine, which never came back in between: one more wake, delivered on the cycle after the loop has
    // read the new bench. A wake that could not be delivered is retried for that same bench.
    await benchHost(hostA, 'image send stalled', { file: f.file });
    await f.cycleAt(37);
    assert.equal(f.benchWakes().length, 1, 'the loop names the machines it read last cycle');
    f.fail(true);
    await f.cycleAt(38);
    f.fail(false);
    await f.cycleAt(39);
    assert.equal(f.benchWakes().length, 2, 'a new bench end wakes once more\n' + f.benchWakes().join('\n---\n'));
    assert.match(f.benchWakes()[1]!, /Test machine gy-compute@host-a is benched until \d\d:\d\dZ: image send stalled\./);
    for (const at of [40, 45, 50]) await f.cycleAt(at);
    assert.equal(f.benchWakes().length, 2, f.benchWakes().join('\n---\n'));

    // Another machine is benched: once it has been away five minutes it takes the banner, and it wakes once when its bench has stood 30 minutes.
    await benchHost(hostB, 'shard 2 silent for 5 min with no CPU use or output', { file: f.file });
    await f.cycleAt(51);
    await f.cycleAt(52);
    assert.match((await f.banner())?.next ?? '', /^Test machine gy-compute@host-a is benched until/, 'a bench under five minutes old does not show yet');
    await f.cycleAt(56);
    assert.match((await f.banner())?.next ?? '', /^Test machine gy-compute@host-b is benched until/);
    assert.equal(f.benchWakes().length, 2, 'a bench under 30 minutes old does not wake');
    await benchHost(hostB, 'shard 2 silent for 5 min with no CPU use or output', { file: f.file });
    for (const at of [57, 65, 72, 80]) await f.cycleAt(at);
    assert.equal(f.benchWakes().length, 2, f.benchWakes().join('\n---\n'));
    await f.cycleAt(81);
    assert.equal(f.benchWakes().length, 3, f.wakes.join('\n---\n'));
    assert.match(f.benchWakes()[2]!, /Test machine gy-compute@host-b is benched until/);
    for (const at of [83, 85]) await f.cycleAt(at);
    assert.equal(f.benchWakes().length, 3, f.benchWakes().join('\n---\n'));
    assert.equal(f.offlineWakes().length, 0, f.wakes.join('\n---\n'));
    await retired(item);
  } finally { mock.timers.reset(); }
});

test('unit:bench-wake-once-per-bench — a machine that goes offline wakes once for that episode, never at 0 affected, and no more while it alternates offline and benched until it is back', async () => {
  const f = await loop('offline-wake-once-per-episode');
  const start = f.start, iso = (minutes: number) => new Date(start + minutes * minute).toISOString();
  mock.timers.enable({ apis: ['Date'], now: start });
  try {
    // The machine stops answering. Five minutes later the banner shows it offline; with no work affected the Lead is never woken.
    await f.cycleAt(0);
    f.silent(true);
    for (const at of [1, 6, 12]) await f.cycleAt(at);
    const idle = await f.banner();
    assert.equal(idle?.title, 'Test machine offline');
    assert.equal(idle?.count, 0);
    assert.equal(idle?.at, iso(1));
    assert.equal(f.wakes.length, 0, f.wakes.join('\n---\n'));

    // Work is filed: one wake for the offline episode, at once, and no more while the machine stays offline.
    const item = await filed();
    await f.cycleAt(13);
    assert.equal(f.offlineWakes().length, 1, f.wakes.join('\n---\n'));
    assert.match(f.offlineWakes()[0]!, /The Overview shows "Test machine offline · 12m", 1 affected\. Next action: Test machine gy-compute@host-a has not answered for 12 min\./);
    await f.cycleAt(14);
    assert.equal(f.wakesFor(hostA).length, 1);

    // The merge writer benches the silent machine: the same away episode reads benched, and that bench wakes once, after 30 minutes.
    await benchHost(hostA, 'shard 3 silent for 5 min with no CPU use or output', { file: f.file, durationMs: 60 * minute });
    await f.cycleAt(15);
    await f.cycleAt(16);
    assert.match((await f.banner())?.next ?? '', /^Test machine gy-compute@host-a is benched until/);
    assert.equal(f.wakesFor(hostA).length, 1, 'a bench under 30 minutes old does not wake');
    for (const at of [24, 30]) await f.cycleAt(at);
    assert.equal(f.wakesFor(hostA).length, 1);
    await f.cycleAt(31);
    assert.equal(f.benchWakes().length, 1, f.wakes.join('\n---\n'));
    assert.equal(f.wakesFor(hostA).length, 2, f.wakes.join('\n---\n'));
    await f.cycleAt(32);
    assert.equal(f.wakesFor(hostA).length, 2);

    assert.equal(f.machineSubjects().length, 2, 'the episode and the bench are each remembered');

    // The bench ends and the machine is offline again, the same episode: no wake. A new bench on it wakes once more.
    for (const at of [40, 48, 56, 64, 73]) await f.cycleAt(at);
    assert.equal(f.wakesFor(hostA).length, 2, f.wakes.join('\n---\n'));
    await f.cycleAt(75);
    assert.equal((await f.banner())?.title, 'Test machine offline');
    assert.equal(f.wakesFor(hostA).length, 2, f.wakes.join('\n---\n'));
    await benchHost(hostA, 'shard 1 silent for 5 min with no CPU use or output', { file: f.file, durationMs: 3 * minute });
    await f.cycleAt(76);
    await f.cycleAt(77);
    assert.equal(f.benchWakes().length, 2, f.wakes.join('\n---\n'));
    assert.equal(f.wakesFor(hostA).length, 3);

    // The machine answers again: nothing of it is kept, and its next offline episode wakes once more.
    f.silent(false);
    await f.cycleAt(78);
    await f.cycleAt(79);
    assert.equal(await f.banner(), null);
    assert.deepEqual(f.machineSubjects(), []);
    f.silent(true);
    await f.cycleAt(80);
    await f.cycleAt(81);
    await f.cycleAt(85);
    assert.equal(f.offlineWakes().length, 2, f.wakes.join('\n---\n'));
    assert.equal(f.wakesFor(hostA).length, 4, f.wakes.join('\n---\n'));
    await retired(item);
  } finally { mock.timers.reset(); }
});

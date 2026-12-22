import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { benchHost, hostBench, readHostReadings } from '../src/hosts.js';
import type { Principal, Work } from '../src/model.js';
import { encodeLoopHosts, loopHostsHeader, loopPresenceHeader, loopRegistry } from '../src/model/loop-presence.js';
import { overviewBottleneck } from '../src/model/overview-bottleneck.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { readShardHosts, warmImageTag, warmLockHash, type HostReading } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { remoteSessionHost } from '../src/remote-session.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import type { Engine } from '../src/engine.js';
import { apiOk } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5238: one quiet shard benched a healthy 32-core machine for 30 minutes, which also kept builder
// sessions off it and kept waking a sharing install's Lead. A silent shard is now the shard's failure:
// it is stopped and rerun on the other host, and its host is benched only if its own probe then fails.
// A bench is about test runs, so a builder launch still goes to the host, and a sharing install's Lead
// is woken once per away episode.

const proof = 'e2e:quiet-shard-retried-elsewhere';
const minute = 60_000;
const hostA = 'gy-compute@host-a', hostB = 'gy-compute@host-b';
const image = 'mainworks-trial:quiet-shard';
const imageDigest = `sha256:${'5238'.repeat(16)}`;
const fixtureWarmImage = warmImageTag(imageDigest, warmLockHash(JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} })), '0'.repeat(40));
let hosts: ShardHostsFixture, probed: Map<string, HostReading>, localReading: HostReading, restoreEnv: (() => void) | undefined;

const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const credentials = [operator, coordinator].map(principal => ({ ...principal, token: `quiet-shard-${principal.id}-${'x'.repeat(32)}` }));
let url = '', engine: Engine;
useTestStore('quiet-shard-retried-elsewhere', { leaseSeconds: 300, repository: 'owner/quiet-shard', credentials }, ctx => { url = ctx.url; engine = ctx.engine; });
const call = (as: Principal, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  apiOk(url, credentials.find(entry => entry.id === as.id)!.token, path, { method: body === undefined ? 'GET' : 'POST', body, headers });

const runnerFor = (files: readonly string[]): ChildRun => async (command, args, options) => {
  if (command === 'npm') return '';
  if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
  const env = { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` };
  if (command === 'node' && args[0] === 'scripts/tests.mjs') return defaultChildRun(command, args, { ...options, env, wrapper: undefined });
  return defaultChildRun(command, args, { ...options, env });
};

before(async () => {
  hosts = await shardHosts('quiet-shard-retried', ['host-a', 'host-b'], { [image]: imageDigest, [fixtureWarmImage]: imageDigest });
  restoreEnv = patchEnv({ MAINWORKS_TRIAL_IMAGE: image, MAINWORKS_PROBE_SAMPLE_SECONDS: '0', MAINWORKS_LOCK_ROOT: join(hosts.root, 'locks') });
  const initial = await readShardHosts([hostA, hostB], runnerFor([]), 2);
  localReading = initial[0]!;
  probed = new Map(initial.slice(1).map(reading => [reading.name, reading]));
});
after(() => restoreEnv?.());

/** One trial whose shard never prints or uses CPU on host-a; `probeFails` says when host-a's probe stops answering. */
async function quietTrial(label: string, probeFails: () => boolean) {
  const answers = join(hosts.root, `answers-${label}.jsonl`), started = join(hosts.root, `started-${label}`);
  await rm(answers, { force: true });
  const hostsFile = join(hosts.root, label, 'hosts.json');
  const runner = `import { readFileSync, appendFileSync, writeFileSync } from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
const where = process.cwd().match(/\\/hosts\\/([^/]+)\\/home\\//)?.[1] ?? 'here';
const listed = readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean);
if (where === 'host-a') { writeFileSync(${JSON.stringify(started)}, ''); await new Promise(done => setTimeout(done, 600_000)); }
for (const file of listed) {
  appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ file, where }) + '\\n');
  appendFileSync(at('--durations'), JSON.stringify({ file, passed: true, durationMs: 10 }) + '\\n');
  console.log('ok ' + file + ' on ' + where);
}
`;
  const repository = await shardRepository(`quiet-shard-${label}`, [], { 'scripts/tests.mjs': runner, 'tests/only.test.ts': 'test("ok", () => {})\n' });
  const loopLines: string[] = [];
  const read = async (named: readonly string[]): Promise<HostReading[]> => [
    { ...localReading, cores: 2, busy: 2, steal: 0, celsius: null, away: false },
    ...named.map(name => name === hostA && existsSync(started) && probeFails()
      ? { ...probed.get(name)!, cores: 0, busy: 0, steal: 0, celsius: null, away: true, reason: 'ssh: connect to host host-a port 22: Connection timed out' }
      : { ...probed.get(name)!, cores: name === hostA ? 16 : 8, busy: 0, steal: 0, celsius: null, away: false }),
  ];
  const result = await runTrial({
    root: repository.root, base: await temporaryDirectory(`quiet-shard-${label}-base`), mergeSha: repository.sha,
    changedFiles: ['tests/only.test.ts'], proofs: [], proofFiles: [], run: runnerFor(['tests/only.test.ts']), cores: 2, timeoutMs: 20_000, retries: 0,
    onLog: (line: string) => loopLines.push(line),
    remote: { hosts: [hostA, hostB], silenceMs: 1_500, silencePollMs: 250, hostsFile, read },
  } as Parameters<typeof runTrial>[0]);
  const ran = existsSync(answers) ? (await readFile(answers, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string; where: string }) : [];
  return { result, ran, loopLines, hostsFile, started: existsSync(started) };
}

test(`${proof} — a quiet shard is stopped and rerun on the other host; its host stays ready while its probe passes`, { timeout: 90_000 }, async () => {
  const { result, ran, loopLines, hostsFile, started } = await quietTrial('probe-passes', () => false);
  assert.equal(started, true, `the shard first ran on host-a: ${result.logTail}`);
  assert.equal(result.build, 'pass', result.logTail);
  assert.deepEqual(result.tests.failed, [], result.logTail);
  assert.deepEqual(ran, [{ file: 'tests/only.test.ts', where: 'host-b' }], 'the quiet shard reran and finished on host-b');
  assert.equal(loopLines.length, 1, JSON.stringify(loopLines));
  assert.match(loopLines[0]!, /shard 1 on gy-compute@host-a .*no CPU use or output; re-running elsewhere/, loopLines[0]);
  assert.doesNotMatch(loopLines[0]!, /bench/, 'a host whose probe passes is not benched');
  assert.equal(await hostBench(hostA, hostsFile), null, 'host-a is not benched');
  const after = await readShardHosts([hostA, hostB], runnerFor([]), 2, undefined, hostsFile);
  assert.equal(after[1]?.away, false, `host-a reads ready for the next trial: ${after[1]?.reason}`);
});

test(`${proof} — a host whose probe fails after a quiet shard is benched`, { timeout: 90_000 }, async () => {
  const { result, ran, loopLines, hostsFile } = await quietTrial('probe-fails', () => true);
  assert.equal(result.build, 'pass', result.logTail);
  assert.deepEqual(result.tests.failed, [], result.logTail);
  assert.deepEqual(ran, [{ file: 'tests/only.test.ts', where: 'host-b' }]);
  assert.match(loopLines.join('\n'), /benching gy-compute@host-a/);
  const bench = await hostBench(hostA, hostsFile);
  assert.ok(bench, 'host-a is benched');
  assert.match(bench.reason, /shard 1 silent for .* with no CPU use or output/);
  assert.equal(await hostBench(hostB, hostsFile), null);
});

const probeAnswer = ['shim ' + hostShimDigest, 'verbs ' + hostShimVerbs.join(' '), 'user 1001 gy-compute', 'cores 32', 'load 1.70', 'temp-median 51', 'cpu 100 0 100 800 0 0 0 0 0 0', 'runs 0'].join('\n');
const answersProbe: ChildRun = async (command, args) => {
  if (command === 'sh' || (command === 'ssh' && args.some(arg => arg.startsWith('gy-compute@')))) return probeAnswer;
  throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
};

test(`${proof} — while a host is benched, a builder session launch on it proceeds`, async () => {
  const dir = await temporaryDirectory('quiet-shard-session');
  const file = join(dir, 'hosts.json');
  await writeFile(file, JSON.stringify([{ target: hostA, addedAt: '2026-12-07T00:00:00.000Z', sessions: 3 }]));
  await benchHost(hostA, 'shard 14 silent for 3.1 min with no CPU use or output', { file });
  assert.ok(await hostBench(hostA, file), 'the host is benched for test runs');
  const considered: string[] = [];
  assert.equal(await remoteSessionHost('claude', () => [], answersProbe, file, { considered }), hostA, `the builder launches on the benched host: ${considered.join('; ')}`);
});

test(`${proof} — over a 10-minute bench an install sharing the host gets exactly one 'Test machine offline' wake`, { timeout: 120_000 }, async () => {
  const dir = await temporaryDirectory('quiet-shard-wake');
  const file = join(dir, 'hosts.json');
  await writeFile(file, JSON.stringify([{ target: hostA, addedAt: '2026-12-07T00:00:00.000Z' }]));
  const config = loopConfig({ credentialFile: join(dir, 'coordinator.token'), hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } });
  const state = emptyDaemonState(config), wakes: string[] = [];
  const start = Date.now();
  mock.timers.enable({ apis: ['Date'], now: start });
  try {
    // The other install benched the shared host for 10 minutes; this install reads the same host list. One item is affected: with none, a machine wakes nobody (GY-5601).
    const item = await call(operator, 'work', { type: 'chore', title: 'Export the monthly report', why: 'Owners need it', simplest: 'Export it', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }], policy: { checks: ['test'], review: true } }) as Work;
    await call(operator, `work/${item.id}/ready`, { expectedRevision: item.revision, reason: 'Ready to build' });
    await benchHost(hostA, 'shard 14 silent for 3.1 min with no CPU use or output', { file, durationMs: 10 * minute });
    let now = start;
    const work = async (headers: Record<string, string> = {}) => (await call(coordinator, 'work-snapshot', undefined, { [coordinationViewHeader]: 'coordination', ...headers })).work as Work[];
    const effects = loopEffects({
      snapshot: async () => ({ work: await work({ [loopPresenceHeader]: '60', [loopHostsHeader]: encodeLoopHosts(state.hosts) }), now: new Date(now).toISOString() }),
      flow: async () => ({ notMoving: [], bottleneck: overviewBottleneck({ hosts: loopRegistry(engine).hosts(new Date(now)) }, await work(), now) }),
      hostReadings: previous => readHostReadings(previous, { file, knownHosts: join(dir, 'known_hosts'), run: answersProbe, local: 'here' }),
      herdr: () => ({ agents: [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }], available: true }),
      dispatch: async () => { throw new Error('no worker launches in this test'); },
      masterSession: { wake: async (_target, text) => { wakes.push(text); }, launch: async () => { assert.fail('the master is already visible'); } },
    });
    const awaySeen: boolean[] = [];
    for (let step = 0; step <= 24; step++) {
      now = start + step * minute / 2;
      mock.timers.setTime(now);
      await runCycle(config, state, effects, () => now);
      awaySeen.push(state.hosts.find(host => host.host === hostA)?.away === true);
    }
    assert.ok(awaySeen.slice(0, 18).every(Boolean), `the benched host reads away for the bench: ${awaySeen.join(',')}`);
    assert.equal(awaySeen.at(-1), false, 'the host reads ready once the bench ends');
    const offline = wakes.filter(text => text.includes('Test machine offline'));
    assert.equal(offline.length, 1, wakes.join('\n---\n'));
    assert.match(offline[0]!, /Test machine gy-compute@host-a has not answered for/);
    assert.equal(wakes.filter(text => text.includes('Test machine benched')).length, 0, 'a bench under 30 minutes old wakes nobody');
  } finally { mock.timers.reset(); }
});

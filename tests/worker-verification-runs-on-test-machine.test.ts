import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { shardHosts } from './helpers/shard-hosts.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { readRemoteShardRuns, remoteShardSummary, warmImageTag, warmLockHash } from '../src/merge-writer/remote-shards.js';
import { runWorkerCheck } from '../src/merge-writer/worker-check.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { heldSlots, machinesFile, slotHolders, slotsDirectoryVariable, writeMachines } from '../src/master/verification-slots.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import type { Engine } from '../src/engine.js';
import type { Work } from '../src/model.js';

// GY-5147: Builders' worker verifications (`mainworks check test`, the affected pre-merge tests) ran on
// the Lead machine at load 64-68 on 24 cores while the test machines idled. GY-5749: whatever this machine's
// load, the verification takes a ready, cool test machine's free trial slot and runs whole there, as a merge
// trial placed on one does; when no test machine has a free core, it runs here as before.

const cli = new URL('../bin/mainworks.mjs', import.meta.url).pathname;
const worker = { id: 'worker', role: 'worker' as const }, operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
const credentials = [{ ...worker, token: 'worker-test-token' }, { id: 'host', role: 'coordinator' as const, token: 'host-test-token' }];
let engine: Engine, url = '';
useTestStore('verification-on-test-machine', { leaseSeconds: 600, principals: [operator, ...credentials], credentials }, ctx => { ({ engine, url } = ctx); engine.gitRunner = null; });

const image = 'mainworks-trial:verification-machine', imageDigest = `sha256:${'5147'.repeat(16)}`;
const lockText = JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} });
const build = 'gy-compute@host-a';
const plain = Array.from({ length: 6 }, (_, index) => `tests/plain-${index}.test.ts`), localOnly = ['tests/uses-docker.test.ts'];
const files = [...plain, ...localOnly];
/** This machine (24 cores) at one-minute load `busy`, and the test machine (16 cores) with `hostBusy` busy cores, or away. */
const machines = (slots: string, busy: number, hostBusy: number | null) => writeMachines(slots, [
  { name: 'lead', local: true, away: false, cores: 24, busy, celsius: 40 },
  { name: build, away: hostBusy === null, ...(hostBusy === null ? { reason: 'ssh: connect to host host-a port 22: Connection refused' } : {}), cores: 16, busy: hostBusy, celsius: 40 },
]);

test('e2e:verification-uses-remote-hosts — a worker verification takes a ready test machine\'s free trial slot whatever the load here, runs there under that slot, gives it back however it ends, and answers as before', async t => {
  const { root } = await gitRepo({ label: 'verification-machine-decision', files: { 'a.ts': 'export const a = 1;\n' } });
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const head = git(root, 'rev-parse', 'HEAD'), slots = join(root, 'heavy-jobs');
  mkdirSync(slots, { recursive: true });
  const restore = patchEnv({ [slotsDirectoryVariable]: slots });
  t.after(restore);
  /** The trial stands in for runTrial: it reports where it was placed and which slots are held while it runs. */
  const verification = async (ending: 'passed' | 'failed' | 'dropped' = 'passed') => {
    const seen: { trialHost?: string; slotsDirectory?: string; localSlot?: string; holders: { label: string; host: string }[] }[] = [];
    const trial = async (input: Parameters<typeof runTrial>[0]) => {
      seen.push({ trialHost: input.trialHost, slotsDirectory: input.slotsDirectory, localSlot: input.localSlot, holders: slotHolders(slots).map(({ label, host }) => ({ label, host })) });
      if (ending === 'dropped') throw new Error('the trial host dropped the checkout');
      return { build: 'pass', tests: { passed: 2, failed: ending === 'failed' ? ['tests/a.test.ts'] : [], files: 3 }, logTail: `ran on ${input.trialHost ?? 'this machine'}` };
    };
    let result: unknown, error: unknown;
    try { result = await runWorkerCheck({ root, base: root, baseBranch: 'main', key: 'GY-1', head, check: 'test', trial: trial as typeof runTrial }); }
    catch (caught) { error = caught; }
    return { seen: seen[0]!, result, error, after: heldSlots(slots) };
  };

  // Above its cores (load 64 on 24) with a ready test machine 15 cores free: the verification runs there.
  machines(slots, 64, 1);
  const remote = await verification();
  assert.equal(remote.seen.trialHost, build, 'above its cores, the verification runs whole on the ready test machine');
  assert.equal(remote.seen.slotsDirectory, slots);
  assert.equal(remote.seen.localSlot, 'worker verification GY-1: check test');
  assert.deepEqual(remote.seen.holders, [{ label: 'worker verification GY-1: check test', host: 'host-a' }], 'it holds that test machine\'s trial slot while it runs');
  assert.deepEqual(remote.result, { check: 'test', head, passed: true, output: `ran on ${build}` }, 'its result is answered as before');
  assert.deepEqual(remote.after, [], 'the slot is given back when it ends');

  // GY-5749: below its cores (load 4 on 24) the verification still runs on the free test machine.
  machines(slots, 4, 1);
  const cool = await verification();
  assert.equal(cool.seen.trialHost, build, 'below its cores, the verification still runs on the ready test machine');
  assert.deepEqual(cool.result, { check: 'test', head, passed: true, output: `ran on ${build}` });
  assert.deepEqual(cool.after, [], 'the slot is given back when it ends');

  // Above its cores with no free core on the test machine (load 16 on 16), or with it away: here too.
  machines(slots, 64, 16);
  assert.equal((await verification()).seen.trialHost, undefined, 'a test machine with no free core is not taken');
  machines(slots, 64, null);
  assert.equal((await verification()).seen.trialHost, undefined, 'an away test machine is not taken');
  // With no machine readings at all, or a slot it cannot take (the host accounting lock will not open): here too.
  await rm(machinesFile(slots), { force: true });
  assert.equal((await verification()).seen.trialHost, undefined, 'with no machine readings the verification runs here');
  machines(slots, 64, 1);
  mkdirSync(join(slots, 'slot-2001', 'owner.json'), { recursive: true }); mkdirSync(join(slots, 'host-accounting.lock'));
  try {
    const refused = await verification();
    assert.deepEqual([refused.seen.trialHost, refused.error, refused.result], [undefined, undefined, { check: 'test', head, passed: true, output: 'ran on this machine' }], 'a slot it cannot take leaves the verification running here');
  } finally { await rm(join(slots, 'host-accounting.lock'), { recursive: true, force: true }); await rm(join(slots, 'slot-2001'), { recursive: true, force: true }); }

  // However the run ends, the slot is given back and the worker's answer is what the trial said.
  machines(slots, 64, 1);
  const failed = await verification('failed');
  assert.deepEqual([failed.result, failed.after], [{ check: 'test', head, passed: false, output: `ran on ${build}` }, []], 'a failing check is answered as failed, and its slot freed');
  const dropped = await verification('dropped');
  assert.equal((dropped.error as Error).message, 'the trial host dropped the checkout', 'a trial that throws reaches the worker as its own error');
  assert.deepEqual(dropped.after, [], 'and its slot is freed too');
});

test('e2e:verification-uses-remote-hosts — through the host loop a worker\'s check runs its affected tests on the ready test machine whatever the load here, and here with no free test machine', { timeout: 600_000 }, async t => {
  const warmTag = warmImageTag(imageDigest, warmLockHash(lockText), '0'.repeat(40));
  const images = { [image]: imageDigest, [warmTag]: `sha256:${'6147'.repeat(16)}` };
  const hosts = await shardHosts('verification-machine', ['host-a'], images);
  const root = await temporaryDirectory('verification-machine-world', process.cwd());
  // Each file's record lives under the fixture root: a host's container writes nowhere else.
  const slots = join(root, 'heavy-jobs'), base = await temporaryDirectory('trials', root), answers = join(hosts.root, 'answers.jsonl');
  mkdirSync(slots, { recursive: true });
  // The host's Docker holds the trial and warm images, so nothing is built or installed there.
  const docker = hosts.state('host-a');
  await mkdir(docker, { recursive: true });
  await writeFile(join(docker, 'state.json'), JSON.stringify({ images, containers: {} }));
  await writeFile(join(docker, 'images.tsv'), Object.entries(images).map(([k, v]) => `${k}\t${v}\n`).join(''));
  await writeFile(join(docker, 'image_ids.txt'), [...new Set(Object.values(images))].map(v => `${v}\n`).join(''));
  const restoreEnv = patchEnv({ [slotsDirectoryVariable]: slots, MAINWORKS_TRIAL_IMAGE: image, MAINWORKS_VERIFICATION_POLL_MS: '15' });
  t.after(() => restoreEnv());

  let work = await lifecycle(engine, operator, { type: 'feature', title: 'Verification machine', criteria: [{ id: 'AC-1', text: 'Tests pass', proofs: ['e2e:fixture'] }] }, { claim: worker });
  // The coordinator checkout, and the worker's assigned worktree on mainworks/<key>-<epoch>.
  const coordinator = await temporaryDirectory('coordinator', root), branch = `mainworks/${work.key.toLowerCase()}-1`, repository = join(root, 'worker');
  await gitRepo({ root: coordinator, files: {} });
  git(coordinator, 'worktree', 'add', '-qb', branch, repository);
  /** Each file records where it ran and every heavy-job slot held then (`label@host`). */
  const runner = `import { readFileSync, readdirSync, appendFileSync } from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
const where = process.cwd().match(/\\/hosts\\/([^/]+)\\/home\\//)?.[1] ?? 'here';
const holders = () => readdirSync(${JSON.stringify(slots)}).filter(name => /^slot-\\d+$/.test(name)).flatMap(name => {
  try { const owner = JSON.parse(readFileSync(${JSON.stringify(slots)} + '/' + name + '/owner.json', 'utf8')); return [owner.label + '@' + (owner.host ?? 'here')]; } catch { return []; }
});
for (const file of readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean)) {
  appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ file, where, holders: holders() }) + '\\n');
  appendFileSync(at('--durations'), JSON.stringify({ file, passed: true, durationMs: 1 }) + '\\n');
  console.log('ok ' + file + ' on ' + where);
}
`;
  mkdirSync(join(repository, 'scripts'), { recursive: true }); mkdirSync(join(repository, 'tests'), { recursive: true });
  for (const [entry, text] of Object.entries({
    'package.json': JSON.stringify({ name: 'fixture', scripts: {} }),
    'package-lock.json': lockText,
    'mainworks.json': JSON.stringify({ delivery: { mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'node scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } }] } } }),
    'scripts/select.mjs': `console.log(${JSON.stringify(files.join('\n'))});\n`,
    'scripts/tests.mjs': runner,
    ...Object.fromEntries(plain.map(file => [file, 'fixture\n'])),
    [localOnly[0]!]: 'import { docker } from "docker"\n',
  })) await writeFile(join(repository, entry), text);
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'a head with a test check');
  const head = git(repository, 'rev-parse', 'HEAD');
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'test', path: repository, branch }, randomUUID()) as Work;
  const label = `worker verification ${work.key}: check test`;

  const run: ChildRun = (command, args, options = {}) => {
    if (command === 'npm') return '';
    const env = { ...options.env, PATH: `${hosts.bin}:${process.env.PATH}` };
    // Trial children run unwrapped, as nested bubblewrap cannot start inside the trial.
    if (command === 'node' && (args[0] === 'scripts/select.mjs' || args[0] === 'scripts/tests.mjs')) return defaultChildRun(command, args, { ...options, env, wrapper: undefined });
    return defaultChildRun(command, args, { ...options, env });
  };
  const mutate = (path: string, data: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body: data });
  // The host loop's own pump: the worker's request reaches runWorkerCheck and its real trial.
  const pump = workerVerificationPump(coordinator, () => 'test', mutate, () => base,
    request => runWorkerCheck({ ...request, trial: input => runTrial({ ...input, run, cores: 2, timeoutMs: 240_000, remote: { hosts: [] } }) }));
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  t.after(() => clearInterval(pumping));
  // A worker's shell: the session's git configuration included, so the CLI reads its own checkout.
  const session = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(name)));
  const lines = async () => (await readFile(answers, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string; where: string; holders: string[] });
  /** One `mainworks check test` from the worker, under this machine's load `busy` and the test machine's `hostBusy`. */
  const verification = async (busy: number, hostBusy: number) => {
    machines(slots, busy, hostBusy);
    await rm(answers, { force: true });
    const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, MAINWORKS_URL: url, MAINWORKS_TOKEN: 'worker-test-token', ...session };
    const out = await defaultChildRun(process.execPath, [cli, 'check', 'test'], { cwd: repository, env, timeoutMs: 240_000 }).catch((error: any) => { throw new Error(`${error.stdout ?? ''}${error.stderr ?? ''}`); });
    return { out, ran: await lines(), record: remoteShardSummary(readRemoteShardRuns(coordinator))?.latest };
  };

  // Above its cores (load 64 on 24) with a ready test machine 15 cores free: the affected tests run there.
  const remote = await verification(64, 1);
  assert.match(remote.out, new RegExp(`check test passed on ${head.slice(0, 12)}`), remote.out);
  assert.deepEqual(remote.ran.map(line => line.file).sort(), [...files].sort(), `every affected test ran: ${remote.out}`);
  const onMachine = remote.ran.filter(line => plain.includes(line.file));
  assert.deepEqual(onMachine.map(line => line.where), plain.map(() => 'host-a'), `the affected tests ran on the test machine: ${JSON.stringify(remote.ran)}\n${remote.out}`);
  assert.ok(onMachine.every(line => line.holders.includes(`${label}@${build}`)), `the verification holds that test machine's trial slot while they run: ${JSON.stringify(remote.ran)}`);
  assert.deepEqual(remote.ran.filter(line => !plain.includes(line.file)).map(line => [line.where, line.holders.includes(`${label}@here`)]), [['here', true]], 'a file only this machine can run still runs here, under the verification\'s own slot');
  assert.deepEqual([remote.record?.run, remote.record?.remote, remote.record?.lead], [label, plain.length, undefined], 'its result is recorded as before: the run and its remote shards');
  assert.deepEqual(heldSlots(slots), [], 'every slot is given back when it ends');

  // GY-5749: below its cores (load 4 on 24) the affected tests still run on the free test machine.
  const cool = await verification(4, 1);
  assert.match(cool.out, new RegExp(`check test passed on ${head.slice(0, 12)}`), cool.out);
  assert.deepEqual(cool.ran.filter(line => plain.includes(line.file)).map(line => line.where), plain.map(() => 'host-a'), `below its cores the affected tests still run on the test machine: ${JSON.stringify(cool.ran)}\n${cool.out}`);

  // Above its cores with no free core on the test machine (load 16 on 16): here too.
  const full = await verification(64, 16);
  assert.match(full.out, new RegExp(`check test passed on ${head.slice(0, 12)}`), full.out);
  assert.deepEqual(full.ran.map(line => line.file).sort(), [...files].sort(), full.out);
  assert.deepEqual([...new Set(full.ran.map(line => line.where))], ['here'], `with no free test machine every test runs here: ${JSON.stringify(full.ran)}\n${full.out}`);
  assert.ok(full.ran.every(line => !line.holders.some(holder => holder.endsWith(`@${build}`))), 'and no test machine slot is taken');
  assert.deepEqual(heldSlots(slots), [], 'no slot is left held');
});

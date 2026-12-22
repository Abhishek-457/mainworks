import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { delimiter, join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { shardHosts } from './helpers/shard-hosts.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { warmImageTag, warmLockHash } from '../src/merge-writer/remote-shards.js';
import { runWorkerVerification } from '../src/merge-writer/worker-verification.js';
import { trialHarness } from '../src/merge-writer/trial-container.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { heldSlots, slotsDirectoryVariable, verificationEnvironment, writeMachines } from '../src/master/verification-slots.js';
import type { VerifyRecord } from '../src/cli/verify.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import type { Engine } from '../src/engine.js';
import type { Work } from '../src/model.js';

// GY-5187: Builder `verify GY-N` runs and Builder sessions' `npm run test:affected` runs use a ready
// test machine whatever the Lead machine's load (GY-5749), and run here with no free test machine, reporting as before. A proof the repository's own runner counts (vitest, pytest)
// is counted from the report that runner writes on the test machine, which this machine cannot read.

const cli = new URL('../bin/mainworks.mjs', import.meta.url).pathname;
const checkout = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const computeHostTests = new URL('./helpers/compute-host-tests.ts', import.meta.url).pathname;
const worker = { id: 'worker', role: 'worker' as const }, operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
const credentials = [{ ...worker, token: 'worker-test-token' }, { id: 'host', role: 'coordinator' as const, token: 'host-test-token' }];
let engine: Engine, url = '';
useTestStore('verify-and-session-on-test-machine', { leaseSeconds: 600, principals: [operator, ...credentials], credentials }, ctx => { ({ engine, url } = ctx); engine.gitRunner = null; });

const image = 'mainworks-trial:verify-session-machine', imageDigest = `sha256:${'5187'.repeat(16)}`;
const lockText = JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} });
const build = 'gy-compute@host-a';
const machines = (slots: string, busy: number, hostBusy: number | null) => writeMachines(slots, [
  { name: 'lead', local: true, away: false, cores: 24, busy, celsius: 40 },
  { name: build, away: hostBusy === null, ...(hostBusy === null ? { reason: 'ssh: connect to host host-a port 22: Connection refused' } : {}), cores: 16, busy: hostBusy, celsius: 40 },
]);

async function seedHostImages(docker: string, images: Record<string, string>) {
  await mkdir(docker, { recursive: true });
  await writeFile(join(docker, 'state.json'), JSON.stringify({ images, containers: {} }));
  await writeFile(join(docker, 'images.tsv'), Object.entries(images).map(([k, v]) => `${k}\t${v}\n`).join(''));
  await writeFile(join(docker, 'image_ids.txt'), [...new Set(Object.values(images))].map(v => `${v}\n`).join(''));
}

/**
 * One claimed item whose repository starts as `base`, its proofs named by `proof`: the real `mainworks verify` runs from the worker's
 * worktree while a coordinator pumps the item's verifications through the real runWorkerVerification. `commit` records the worker's head;
 * `runVerify` runs verify with the Lead machine at `busy` on 24 cores and test machine host-a at `hostBusy` on 16.
 */
async function verifyWorld(t: { after(fn: () => unknown): unknown }, label: string, proof: string, base: Record<string, string>, digest: string) {
  const warmTag = warmImageTag(imageDigest, warmLockHash(lockText), '0'.repeat(40));
  const images = { [image]: imageDigest, [warmTag]: `sha256:${digest.repeat(16)}` };
  const hosts = await shardHosts(label, ['host-a'], images);
  const root = await temporaryDirectory(`${label}-world`, process.cwd());
  const slots = join(root, 'heavy-jobs'), answers = join(hosts.root, 'answers.jsonl');
  mkdirSync(slots, { recursive: true });
  await seedHostImages(hosts.state('host-a'), images);
  const restoreEnv = patchEnv({ [slotsDirectoryVariable]: slots, MAINWORKS_TRIAL_IMAGE: image, MAINWORKS_VERIFICATION_POLL_MS: '15' });
  t.after(() => restoreEnv());

  let work = await lifecycle(engine, operator, {
    type: 'chore', title: `Verify ${proof} on test machine`,
    criteria: [{ id: 'AC-1', text: 'Proof passes on HEAD and fails on base', proofs: [proof, 'e2e:fixture'] }],
  }, { claim: worker });

  const coordinator = await temporaryDirectory('coordinator', root), branch = `mainworks/${work.key.toLowerCase()}-1`, repository = join(root, 'worker');
  // As in a real repository, the verify record under .mainworks/ stays out of the commits.
  await gitRepo({ root: coordinator, files: { '.gitignore': '.mainworks/\n', ...base } });
  git(coordinator, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(coordinator, 'worktree', 'add', '-qb', branch, repository);
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'test', path: repository, branch }, randomUUID()) as Work;

  const run: ChildRun = (command, args, options = {}) => {
    if (command === 'npm') return '';
    const env = { ...process.env, ...options.env, PATH: `${hosts.bin}:${process.env.PATH}` };
    // Here, the verification runs without the trial container, so its harness paths name this checkout.
    if (command === 'node' && args.some(arg => arg.endsWith('verify.mjs'))) {
      const script = args.at(-1)!;
      writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, checkout));
      return defaultChildRun(command, args.map(arg => arg.replace(trialHarness, checkout)), { ...options, env, wrapper: undefined });
    }
    return defaultChildRun(command, args, { ...options, env });
  };
  const mutate = (path: string, data: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body: data });
  const pump = workerVerificationPump(coordinator, () => 'test', mutate, () => root, undefined,
    (repo, item, input, baseBranch, parent, progress, options) => runWorkerVerification(repo, item, input, baseBranch, parent, progress, { ...options, run, image }));
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  t.after(() => clearInterval(pumping));

  const session = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(name)));
  const readAnswers = async <T>() => (await readFile(answers, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
  const commit = (message: string) => { git(repository, 'add', '-A'); git(repository, 'commit', '-qm', message); return git(repository, 'rev-parse', 'HEAD'); };
  const runVerify = async <T>(busy: number, hostBusy: number | null) => {
    machines(slots, busy, hostBusy);
    await rm(answers, { force: true });
    const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, MAINWORKS_URL: url, MAINWORKS_TOKEN: 'worker-test-token', ...session };
    let stdout = '', status = 0;
    try { stdout = String(await defaultChildRun(process.execPath, [cli, 'verify', work.key], { cwd: repository, env, timeoutMs: 240_000 })); }
    catch (error: any) { status = error.status ?? 1; stdout = String(error.stdout ?? ''); if (!stdout.trim()) throw new Error(`${error.stdout ?? ''}${error.stderr ?? ''}\ngit status: ${git(repository, 'status', '--porcelain')}`); }
    return { status, record: JSON.parse(stdout) as VerifyRecord, ran: await readAnswers<T>() };
  };
  return { repository, hosts, slots, answers, label: `worker verification ${work.key}`, commit, runVerify };
}

test('e2e:verification-uses-remote-hosts — verify GY-N runs on a ready test machine whatever the lead host load and here without a free test machine (GY-5187, GY-5749)', { timeout: 600_000 }, async t => {
  const world = await verifyWorld(t, 'verify-gy-machine', 'integration:verify-remote',
    { 'package.json': JSON.stringify({ name: 'fixture', type: 'module' }), 'package-lock.json': lockText, 'src.mjs': 'export const fixed = false;\n' }, '6187');
  const { repository, slots, answers, label } = world;
  // Each run of the proof file says where it ran, and which slots were held while it did.
  const runVerify = world.runVerify<{ where: string; fixed: boolean; holders: string[] }>;
  const proofTest = (expectFixed: boolean) => `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { fixed } from '../src.mjs';
test('integration:verify-remote — records where it ran', () => {
  const where = process.cwd().match(/\\/hosts\\/([^/]+)\\/home\\//)?.[1] ?? 'here';
  const holders = readdirSync(${JSON.stringify(slots)}).filter(name => /^slot-\\d+$/.test(name)).flatMap(name => {
    try { const owner = JSON.parse(readFileSync(${JSON.stringify(slots)} + '/' + name + '/owner.json', 'utf8')); return [owner.label + '@' + (owner.host ?? 'here')]; } catch { return []; }
  });
  appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ where, fixed, holders }) + '\\n');
  assert.equal(fixed, ${expectFixed});
});
`;
  mkdirSync(join(repository, 'tests'), { recursive: true });
  await writeFile(join(repository, 'src.mjs'), 'export const fixed = true;\n');
  await writeFile(join(repository, 'tests/verify-remote.test.mjs'), proofTest(true));
  const passingHead = world.commit('fix and proof');

  // Above cores (64 on 24) with ready test machine (1 of 16): verify runs HEAD + base exercise on host-a.
  const remote = await runVerify(64, 1);
  assert.equal(remote.status, 0, JSON.stringify(remote.record));
  assert.equal(remote.record.head, passingHead);
  assert.equal(remote.record.ran[0].result, 'pass');
  assert.equal(remote.record.ran[0].exercise?.result, 'fail', 'base exercise ran and failed without the change');
  assert.ok(remote.ran.length >= 2, `expected HEAD and base runs, got ${JSON.stringify(remote.ran)}`);
  assert.deepEqual([...new Set(remote.ran.map(entry => entry.where))], ['host-a'], `above cores verify runs on host-a: ${JSON.stringify(remote.ran)}`);
  assert.ok(remote.ran.every(entry => entry.holders.includes(`${label}@${build}`)), `verify holds the test machine slot while running: ${JSON.stringify(remote.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'slot is released after verify');

  // Below cores (4 on 24): GY-5749 still sends it to the free test machine.
  await writeFile(join(repository, 'tests/verify-remote.test.mjs'), proofTest(true) + '// second head\n');
  world.commit('second passing head');
  const cool = await runVerify(4, 1);
  assert.equal(cool.status, 0);
  assert.equal(cool.record.ran[0].result, 'pass');
  assert.deepEqual([...new Set(cool.ran.map(entry => entry.where))], ['host-a'], `GY-5749: below cores verify still runs on host-a: ${JSON.stringify(cool.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'slot is released after verify');

  // Above cores with a failing proof on HEAD: runs on host-a, exits non-zero, reports fail, frees slot.
  await writeFile(join(repository, 'tests/verify-remote.test.mjs'), proofTest(false));
  world.commit('failing head');
  const failed = await runVerify(64, 1);
  assert.equal(failed.status, 1);
  assert.equal(failed.record.ran[0].result, 'fail');
  assert.deepEqual([...new Set(failed.ran.map(entry => entry.where))], ['host-a'], `failing verify still runs on host-a above cores: ${JSON.stringify(failed.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'slot is released after failing verify');

  // Above cores with test machine full (16 of 16): runs here, taking no test machine slot.
  const full = await runVerify(64, 16);
  assert.equal(full.status, 1);
  assert.equal(full.record.ran[0].result, 'fail');
  assert.deepEqual([...new Set(full.ran.map(entry => entry.where))], ['here'], `with no free test machine verify runs here: ${JSON.stringify(full.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'no slot left held');
});

test("e2e:verification-uses-remote-hosts — verify GY-N counts a proof by the repository's own runner on the test machine, from the report that machine prints back (GY-5187)", { timeout: 600_000 }, async t => {
  const proof = 'integration:verify-runner', title = `${proof} — counts where it runs`;
  const world = await verifyWorld(t, 'verify-runner-machine', proof, {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module', devDependencies: { vitest: '^3.0.0' } }),
    'package-lock.json': lockText, 'src.mjs': 'export const fixed = false;\n',
  }, '8187');
  const { repository, hosts, slots, answers } = world;
  // The Lead machine's scratch is a directory of its own, outside the test machine's container and its /tmp.
  patchEnv({ TMPDIR: await temporaryDirectory('lead-scratch', process.cwd()) }, t);
  // The test machine's vitest: in its trial container only the container's own /tmp is writable, so it writes a report under /tmp and refuses
  // any other path. It says where it ran, which report path it was given, and whether it stood in HEAD's tree or the base's.
  await writeFile(join(hosts.root, 'hosts', 'host-a', 'bin', 'npx'), `#!/bin/sh
case "$PWD" in */hosts/*/home/*) where="\${PWD#*/hosts/}"; where="\${where%%/home/*}" ;; *) where=here ;; esac
report=
for arg; do case "$arg" in --outputFile=*) report="\${arg#--outputFile=}" ;; esac; done
tree=head; [ "\${PWD##*/}" = repo ] || tree=base
printf '{"where":"%s","report":"%s","tree":"%s"}\\n' "$where" "$report" "$tree" >> ${JSON.stringify(answers)}
case "$report" in /tmp/*) ;; *) echo "vitest: cannot write $report: the container has no such directory" >&2; exit 1 ;; esac
if grep -q 'fixed = true' src.mjs; then verdict='<testcase name="${title}"/>'
else verdict='<testcase name="${title}"><failure>fixed is false</failure></testcase>'; fi
printf '<testsuite name="tests/verify-runner.test.mjs">%s</testsuite>\\n' "$verdict" > "$report"
`, { mode: 0o755 });
  const runVerify = world.runVerify<{ where: string; report: string; tree: string }>;
  // A vitest file names the proof: the TAP run counts none of its cases, so the repository's own runner counts them.
  mkdirSync(join(repository, 'tests'), { recursive: true });
  await writeFile(join(repository, 'src.mjs'), 'export const fixed = true;\n');
  await writeFile(join(repository, 'tests/verify-runner.test.mjs'), `import { test, expect } from 'vitest';
import { fixed } from '../src.mjs';
test('${title}', () => { expect(fixed).toBe(true); });
`);
  const passingHead = world.commit('fix and proof');

  // Above cores (64 on 24) with ready test machine (1 of 16): the runner runs there for HEAD and for the base, and its report is counted here.
  const remote = await runVerify(64, 1);
  assert.equal(remote.status, 0, JSON.stringify(remote.record));
  assert.equal(remote.record.head, passingHead);
  const counted = remote.record.ran[0]!;
  assert.equal(counted.result, 'pass', JSON.stringify(counted));
  assert.equal(counted.abnormal, undefined, 'the report the test machine wrote is counted here');
  assert.deepEqual([counted.executed, counted.failed, counted.skipped, counted.files], [1, 0, 0, ['tests/verify-runner.test.mjs']]);
  assert.deepEqual([counted.exercise?.result, counted.exercise?.executed, counted.exercise?.reverted], ['fail', 1, ['src.mjs']], 'the base exercise ran there and failed without the change');
  assert.deepEqual(remote.ran.map(entry => [entry.tree, entry.where, entry.report]), [['head', 'host-a', '/tmp/vitest-report.xml'], ['base', 'host-a', '/tmp/vitest-report.xml']], 'the runner ran on host-a for HEAD and the base, writing in the container');
  assert.deepEqual(heldSlots(slots), [], 'slot is released after verify');

  // Above cores with the proof failing on HEAD: the runner's failure is counted, verify exits 1 and frees the slot.
  await writeFile(join(repository, 'src.mjs'), 'export const fixed = false;\n');
  const failingHead = world.commit('undo the fix');
  const failed = await runVerify(64, 1);
  assert.equal(failed.status, 1);
  assert.equal(failed.record.head, failingHead);
  assert.deepEqual([failed.record.ran[0]!.result, failed.record.ran[0]!.executed, failed.record.ran[0]!.failed, failed.record.ran[0]!.abnormal], ['fail', 1, 1, undefined], JSON.stringify(failed.record));
  assert.deepEqual(failed.ran.map(entry => [entry.tree, entry.where]), [['head', 'host-a']], `only HEAD runs, on host-a: ${JSON.stringify(failed.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'slot is released after failing verify');
});

test('e2e:verification-uses-remote-hosts — Builder session npm run test:affected runs on a ready test machine whatever the lead host load and here without a free test machine (GY-5187, GY-5749)', { timeout: 600_000 }, async t => {
  const warmTag = warmImageTag(imageDigest, warmLockHash(lockText), '0'.repeat(40));
  const images = { [image]: imageDigest, [warmTag]: `sha256:${'7187'.repeat(16)}` };
  const hosts = await shardHosts('session-affected-machine', ['host-a'], images);
  const root = await temporaryDirectory('session-affected-world', process.cwd());
  const slots = join(root, 'heavy-jobs'), answers = join(hosts.root, 'answers.jsonl');
  mkdirSync(slots, { recursive: true });
  await seedHostImages(hosts.state('host-a'), images);
  const restoreEnv = patchEnv({ [slotsDirectoryVariable]: slots, MAINWORKS_TRIAL_IMAGE: image });
  t.after(() => restoreEnv());

  const repository = await temporaryDirectory('session-repo', root);
  const runner = `import { readFileSync, readdirSync, appendFileSync } from 'node:fs';
const argv = process.argv.slice(2), at = name => argv[argv.indexOf(name) + 1];
const files = argv.includes('--files-from') ? readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean) : argv.filter(arg => !arg.startsWith('-'));
const where = process.cwd().match(/\\/hosts\\/([^/]+)\\/home\\//)?.[1] ?? 'here';
const holders = readdirSync(${JSON.stringify(slots)}).filter(name => /^slot-\\d+$/.test(name)).flatMap(name => {
  try { const owner = JSON.parse(readFileSync(${JSON.stringify(slots)} + '/' + name + '/owner.json', 'utf8')); return [owner.label + '@' + (owner.host ?? 'here')]; } catch { return []; }
});
let failed = 0;
for (const file of files) {
  const passed = !file.includes('fails'); if (!passed) failed++;
  appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ file, where, holders }) + '\\n');
  if (argv.includes('--durations')) appendFileSync(at('--durations'), JSON.stringify({ file, passed, durationMs: 1 }) + '\\n');
  console.log((passed ? 'ok ' : 'not ok ') + file);
}
process.exit(failed ? 1 : 0);
`;
  const testAffectedScript = `import { runHere, runOnComputeHosts } from ${JSON.stringify(computeHostTests)};
const root = process.cwd(), files = process.argv.slice(2), command = ['node', 'scripts/tests.mjs'];
process.exitCode = await runOnComputeHosts({ root, files, command }) ?? await runHere(root, files, command);
`;
  await gitRepo({
    root: repository,
    files: {
      'package.json': JSON.stringify({ name: 'fixture', type: 'module', scripts: { 'test:affected': 'node --import tsx scripts/test-affected.mjs' } }),
      'package-lock.json': lockText,
      'scripts/tests.mjs': runner,
      'scripts/test-affected.mjs': testAffectedScript,
      'tests/pass.test.ts': 'export const ok = true;\n',
      'tests/fails.test.ts': 'export const ok = false;\n',
    },
  });

  const baseEnv = { ...process.env, PATH: `${hosts.bin}${delimiter}${process.env.PATH}` };
  const sessionEnv = { ...baseEnv, ...verificationEnvironment('acme/app', baseEnv) };

  const runAffected = async (busy: number, hostBusy: number | null, files: string[], env: Record<string, string> = sessionEnv) => {
    machines(slots, busy, hostBusy);
    await rm(answers, { force: true });
    let status = 0, out = '';
    try { out = String(await defaultChildRun('npm', ['run', 'test:affected', '--', ...files], { cwd: repository, env, timeoutMs: 240_000 })); }
    catch (error: any) { status = error.status ?? 1; out = `${error.stdout ?? ''}${error.stderr ?? ''}`; }
    const ran = (await readFile(answers, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string; where: string; holders: string[] });
    return { status, out, ran };
  };

  // Above cores (64 on 24) with ready test machine (1 of 16): test:affected runs on host-a under a host trial slot.
  const remote = await runAffected(64, 1, ['tests/pass.test.ts']);
  assert.equal(remote.status, 0, remote.out);
  assert.match(remote.out, /ok tests\/pass\.test\.ts/);
  assert.deepEqual(remote.ran.map(entry => [entry.file, entry.where]), [['tests/pass.test.ts', 'host-a']], `above cores test:affected runs on host-a: ${JSON.stringify(remote.ran)}\n${remote.out}`);
  assert.ok(remote.ran[0]!.holders.some(holder => holder.endsWith(`@${build}`)), `holds test machine slot while running: ${JSON.stringify(remote.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'slot is released when npm exits');

  // The same with the session's settings under their MAINWORKS_ names: the wrapper still names the test machine the slot holds.
  const plainEnv = Object.fromEntries(Object.entries(baseEnv).filter(([name]) => !/^MAINWORKS_(VERIFICATION_SLOTS_DIR|HEAVY_JOB_PROJECT)$/.test(name)));
  const modern = await runAffected(64, 1, ['tests/pass.test.ts'], { ...plainEnv, PATH: sessionEnv.PATH!, MAINWORKS_VERIFICATION_SLOTS_DIR: slots, MAINWORKS_HEAVY_JOB_PROJECT: 'acme/app' });
  assert.equal(modern.status, 0, modern.out);
  assert.deepEqual(modern.ran.map(entry => [entry.file, entry.where]), [['tests/pass.test.ts', 'host-a']], `above cores test:affected runs on host-a under MAINWORKS_* settings: ${JSON.stringify(modern.ran)}\n${modern.out}`);
  assert.deepEqual(heldSlots(slots), [], 'slot is released when npm exits');

  // Failing test on host-a propagates exit code 1 and frees slot.
  const failed = await runAffected(64, 1, ['tests/fails.test.ts']);
  assert.equal(failed.status, 1, failed.out);
  assert.match(failed.out, /not ok tests\/fails\.test\.ts/);
  assert.deepEqual(failed.ran.map(entry => [entry.file, entry.where]), [['tests/fails.test.ts', 'host-a']]);
  assert.deepEqual(heldSlots(slots), [], 'slot is released on failure');

  // Below cores (4 on 24): GY-5749 still sends it to the free test machine.
  const cool = await runAffected(4, 1, ['tests/pass.test.ts']);
  assert.equal(cool.status, 0, cool.out);
  assert.match(cool.out, /ok tests\/pass\.test\.ts/);
  assert.deepEqual(cool.ran.map(entry => [entry.file, entry.where]), [['tests/pass.test.ts', 'host-a']], `below cores test:affected still runs on host-a: ${JSON.stringify(cool.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'slot is released when npm exits');

  // Above cores with test machine full (16 of 16) or away: runs here, taking no test machine slot.
  const full = await runAffected(64, 16, ['tests/pass.test.ts']);
  assert.equal(full.status, 0, full.out);
  assert.deepEqual(full.ran.map(entry => [entry.file, entry.where]), [['tests/pass.test.ts', 'here']], `with no free test machine test:affected runs here: ${JSON.stringify(full.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'no slot left held');
});

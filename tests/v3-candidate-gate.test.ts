import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { candidateGate } from '../src/daemon/v3-candidate-gate.js';
import { runMergeTrial, type MergeTrialInput } from '../src/merge-writer/executor.js';
import type { TrialE2eCase } from '../src/merge-writer/e2e-trial.js';
import { computeLaneHosts, type ShardSshSession } from '../src/merge-writer/remote-shards.js';
import { patchEnv } from './helpers/env.js';
import { shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

async function fixture() {
  const root = await temporaryDirectory('v3-gate');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const write = (name: string, value: unknown) => writeFileSync(join(root, name), JSON.stringify(value));
  git('init', '-q');
  mkdirSync(join(root, 'e2e/cases'), { recursive: true });
  for (const id of ['smoke', 'upgrade', 'page-guard', 'billing'])
    write('e2e/cases/' + id + '.json', { id, title: id, target: 'any', steps: [{ kind: 'command', name: 'Verify', run: 'node --version' }] });
  write('e2e/cases/protected.json', { id: 'protected', secrets: ['AUTH'] });
  write('mainworks.json', { gate: { core: ['smoke'] }, featureMap: {} });
  git('add', '.');
  git('commit', '-qm', 'verified');
  const base = git('rev-parse', 'HEAD');
  mkdirSync(join(root, 'web'));
  write('web/app.json', {});
  write('mainworks.json', { gate: { core: ['upgrade'] } });
  git('add', '.');
  git('commit', '-qm', 'proposal');
  const env = { MW_SCENARIO_TREE: root, MW_REVISION: git('rev-parse', 'HEAD'), MW_ENVIRONMENT: 'candidate',
    MW_PROOFS: JSON.stringify(['e2e:billing', 'e2e:billing@sha256:' + 'a'.repeat(64), 'dashboard-http']) };
  return { env, base };
}

test('e2e:v3-candidate-gate — use the verified and proposed release cases, bound cases and web guard in one trial', async () => {
  const { env, base } = await fixture();
  // The outer E2E runner is already confined. Inspect the exact request at the Docker trial boundary.
  const code = await candidateGate(base, env, async input => {
    assert.equal(input.key, 'batch-gate');
    assert.equal(input.baseTip, base);
    assert.equal(input.mergeSha, env.MW_REVISION);
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: input.root, encoding: 'utf8' }).trim(), input.mergeSha);
    assert.deepEqual(input.e2eProofs, ['e2e:mainworks-feature-map', 'e2e:smoke', 'e2e:upgrade', 'e2e:billing', 'e2e:page-guard']);
    const e2e = input.e2eProofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 }));
    return { build: 'pass', tests: { files: 0, failed: [], passed: 0 }, e2e, files: [], proofs: {}, durationMs: 1, logTail: '' };
  });
  assert.equal(code, 0);
});

test('unit:tests/v3-candidate-gate.test.ts — reject failed, missing and unexecuted cases, live requests and wrong revisions', async () => {
  const { env, base } = await fixture();
  for (const outcome of ['missing', 'failed', 'unexecuted', 'build', 'test']) {
    assert.equal(await candidateGate(base, env, async input => {
      const e2e = input.e2eProofs!.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 }));
      if (outcome === 'missing') e2e.pop();
      if (outcome === 'failed') e2e[0].failed = 1;
      if (outcome === 'unexecuted') e2e[0].executed = 0;
      return { build: outcome === 'build' ? 'fail' : 'pass', tests: { files: 0, failed: outcome === 'test' ? ['test.ts'] : [], passed: 0 }, e2e, files: [], proofs: {}, durationMs: 1, logTail: '' };
    }), 1);
  }
  await assert.rejects(candidateGate(base, { ...env, MW_ENVIRONMENT: 'live' }), /Expected a V3 candidate/);
  await assert.rejects(candidateGate(base, { ...env, MW_REVISION: base }), /HEAD differs/);
});

test('unit:tests/v3-candidate-gate.test.ts — name each failed case and its step, redacted and bounded, apart from missing, deferred and unrun cases', async t => {
  const { env, base } = await fixture();
  const errors = t.mock.method(console, 'error', () => {});
  const code = await candidateGate(base, env, async input => {
    const e2e: TrialE2eCase[] = input.e2eProofs!.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 }));
    const at = (proof: string) => e2e.find(entry => entry.proof === proof)!;
    Object.assign(at('e2e:smoke'), { failed: 1, failingStep: 'step 1 Verify: exit 1 with token=ghp_' + 'a'.repeat(30) + ' ' + 'x'.repeat(2000),
      output: ['first', '\u001b[31mAuthorization: Bearer hunter2secret\u001b[0m', 'last line'] });
    Object.assign(at('e2e:billing'), { executed: 0, deferred: true, failingStep: 'deferred to merge trial' });
    Object.assign(at('e2e:page-guard'), { executed: 0, failed: 1, failingStep: 'the run stopped at required case smoke' });
    e2e.splice(e2e.indexOf(at('e2e:upgrade')), 1);
    return { build: 'pass', tests: { files: 0, failed: [], passed: 0 }, e2e, files: [], proofs: {}, durationMs: 1, logTail: '' };
  });
  assert.equal(code, 1);
  const text = errors.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  assert.match(text, /^Candidate gate failed e2e:smoke e2e:upgrade e2e:billing e2e:page-guard$/m);
  assert.match(text, /e2e:smoke: failed at step 1 Verify: exit 1 with token=\[redacted\]/);
  assert.match(text, /output: first \/ Authorization: Bearer \[redacted\] \/ last line/);
  assert.match(text, /e2e:upgrade: missing evidence/);
  assert.match(text, /e2e:billing: deferred evidence/);
  assert.match(text, /e2e:page-guard: not run: the run stopped at required case smoke/);
  assert.doesNotMatch(text, /e2e:(billing|upgrade|page-guard): failed/);
  assert.doesNotMatch(text, /ghp_|hunter2secret|\u001b/);
  assert.ok(text.split('\n').every(line => line.length < 1000), 'every diagnostic line is bounded');
  assert.ok(!text.includes('x'.repeat(400)), 'the failing step is cut');
});

test('integration:v3-candidate-gate — the installed command refuses cases needing secrets before launching a trial', async () => {
  const { env, base } = await fixture();
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/v3-candidate-gate.ts', base], {
    env: { PATH: process.env.PATH, ...env, MW_PROOFS: '["e2e:protected"]' }, encoding: 'utf8',
  });
  assert.equal(result.status, 75, result.stderr);
  assert.match(result.stderr, /Requires separate protected environment for e2e:protected/);
});

type Trial = NonNullable<Parameters<typeof candidateGate>[2]>;
type Remote = NonNullable<MergeTrialInput['remote']>;
const passing = (check: (input: MergeTrialInput) => unknown): Trial => async input => {
  await check(input);
  const e2e = input.e2eProofs!.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 }));
  return { build: 'pass', tests: { files: 0, failed: [], passed: 0 }, e2e, files: [], proofs: {}, durationMs: 1, logTail: '' };
};
/** The remote settings the gate hands its trial for this environment. */
async function gateRemote(base: string, env: NodeJS.ProcessEnv): Promise<Remote> {
  const seen: { remote?: Remote } = {};
  assert.equal(await candidateGate(base, env, passing(input => { seen.remote = input.remote; })), 0);
  return seen.remote!;
}

test('unit:tests/v3-candidate-gate.test.ts — stay on this machine by default and pass only the approved SSH aliases', async () => {
  const { env, base } = await fixture();
  for (const value of [undefined, '', '   ']) {
    const remote = await gateRemote(base, { ...env, MW_FLEET: 'worker-east worker-west', ...(value === undefined ? {} : { MW_CANDIDATE_HOSTS: value }) });
    assert.deepEqual(Object.keys(remote).sort(), ['hosts', 'read'], String(value));
    assert.deepEqual(remote.hosts, []);
    assert.deepEqual(await remote.read!(['worker-east', 'worker-west', 'worker-east-compute'], {} as ShardSshSession), []);
  }
  const remote = await gateRemote(base, { ...env, MW_CANDIDATE_HOSTS: ' worker-east-compute  worker-west gpu.lan ' });
  assert.deepEqual(remote.hosts, ['worker-east-compute', 'worker-west', 'gpu.lan']);
  assert.equal(typeof remote.read, 'function');
});

test('unit:tests/v3-candidate-gate.test.ts — the configured reader probes only approved aliases, so ambient names reach no machine through computeLaneHosts', async t => {
  patchEnv({ MAINWORKS_PROBE_SAMPLE_SECONDS: '0', MAINWORKS_CLUSTER_HOME: await temporaryDirectory('v3-gate-cluster'), MW_FLEET: 'ambient-host' }, t);
  const { env, base } = await fixture();
  const remote = await gateRemote(base, { ...env, MW_CANDIDATE_HOSTS: 'worker-east-compute' });
  const sessions: string[] = [];
  const transport = { session: async (target: string) => { sessions.push(target); throw Object.assign(new Error('unreachable in tests'), { status: 255 }); }, close: async () => {} } as unknown as ShardSshSession;
  const readings = await remote.read!(['worker-east-compute', 'ambient-host', 'gy-compute@ambient'], transport);
  assert.deepEqual(sessions, ['worker-east-compute']);
  assert.deepEqual(readings.slice(1).map(reading => [reading.name, reading.away]), [['worker-east-compute', true], ['ambient-host', true], ['gy-compute@ambient', true]]);
  assert.match(readings[2]?.reason ?? '', /not an approved candidate host/);
  sessions.length = 0;
  const lanes = await computeLaneHosts({ run: async () => { throw new Error('no child in tests'); }, cores: 2, hosts: ['ambient-host', 'worker-east-compute'], read: remote.read, transport });
  assert.deepEqual(lanes, []);
  assert.deepEqual(sessions, ['worker-east-compute']);
});

test('unit:tests/v3-candidate-gate.test.ts — reject options and malformed host lists before any checkout or dispatch', async () => {
  const { env, base } = await fixture();
  const worktrees = () => execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: env.MW_SCENARIO_TREE, encoding: 'utf8' });
  const before = worktrees();
  for (const value of ['-oProxyCommand=sh', 'worker-east -J', 'user@worker-east', 'worker-east,worker-west', 'worker-east:22', 'ssh://worker-east',
    '../worker-east', 'a..b', '.hidden', 'worker-east\tworker-west', 'worker-east\nworker-west', 'a;b', '$(id)', 'local', 'worker-east worker-east', 'x'.repeat(64)]) {
    let dispatched = false;
    await assert.rejects(candidateGate(base, { ...env, MW_CANDIDATE_HOSTS: value }, async () => { dispatched = true; throw new Error('dispatched'); }), /MW_CANDIDATE_HOSTS/, value);
    assert.equal(dispatched, false, value);
  }
  assert.equal(worktrees(), before);
});

test('integration:v3-candidate-gate — the installed command exits 75 on a malformed host list before launching a trial', async () => {
  const { env, base } = await fixture();
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/v3-candidate-gate.ts', base], {
    env: { PATH: process.env.PATH, ...env, MW_CANDIDATE_HOSTS: 'worker-east -oProxyCommand=sh' }, encoding: 'utf8',
  });
  assert.equal(result.status, 75, result.stderr);
  assert.match(result.stderr, /MW_CANDIDATE_HOSTS entry 2/);
});

test('unit:tests/v3-candidate-gate.test.ts — keep every failure check with configured hosts', async () => {
  const { env, base } = await fixture();
  const remote = { ...env, MW_CANDIDATE_HOSTS: 'worker-east-compute worker-west' };
  for (const outcome of ['failed', 'deferred', 'missing', 'build', 'test']) {
    assert.equal(await candidateGate(base, remote, async input => {
      const e2e = input.e2eProofs!.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0, ...(outcome === 'deferred' && proof === 'e2e:billing' ? { deferred: true as const } : {}) }));
      if (outcome === 'failed') e2e[1].failed = 1;
      if (outcome === 'missing') e2e.pop();
      return { build: outcome === 'build' ? 'fail' : 'pass', tests: { files: 0, failed: outcome === 'test' ? ['test.ts'] : [], passed: 0 }, e2e, files: [], proofs: {}, durationMs: 1, logTail: '' };
    }), 1, outcome);
  }
  await assert.rejects(candidateGate(base, remote, async () => { throw new Error('host unreachable'); }), /host unreachable/);
  await assert.rejects(candidateGate(base, { ...remote, MW_PROOFS: '["e2e:protected"]' }), /Requires separate protected environment/);
});

test('integration:v3-candidate-gate — the real merge trial, with MW_FLEET and a host registry set, consults and dispatches to no host the gate did not approve', { timeout: 600_000 }, async t => {
  const { env, base } = await fixture();
  const image = 'mainworks-trial:v3-candidate-hosts';
  const fleet = await shardHosts('v3-candidate-hosts', ['loopback'], { [image]: `sha256:${'5a5a'.repeat(16)}` });
  const cluster = await temporaryDirectory('v3-candidate-cluster');
  writeFileSync(join(cluster, 'hosts.json'), JSON.stringify([{ target: 'gy-compute@ambient.invalid', addedAt: '2026-01-01T00:00:00.000Z' }]));
  patchEnv({ MAINWORKS_TRIAL_IMAGE: image, MAINWORKS_CLUSTER_HOME: cluster, MW_FLEET: 'ambient.invalid' }, t);
  const files = [0, 1].map(index => `tests/proof-${index}.test.ts`), proofs = files.map((_, index) => `unit:v3-candidate-proof-${index}`);
  // The runner prints each file's case as TAP when asked for the TAP reporter, as node --test does.
  const runner = `import { readFileSync, appendFileSync } from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
const tap = process.argv.includes('--test-reporter=tap');
let n = 0;
for (const file of readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean)) {
  const index = file.match(/proof-(\\d+)/)[1];
  console.log(tap ? 'ok ' + (++n) + ' - unit:v3-candidate-proof-' + index + ' — passes' : '✔ unit:v3-candidate-proof-' + index);
  appendFileSync(at('--durations'), JSON.stringify({ file, passed: true, durationMs: 1 }) + '\\n');
}
`;
  const repository = await shardRepository('v3-candidate-hosts-repo', [], { 'scripts/tests.mjs': runner, ...Object.fromEntries(files.map((file, index) => [file, `test('${proofs[index]} — passes', () => {})\n`])) });
  for (const value of [undefined, 'box.invalid']) {
    const approved = value ? [value] : [], asked: string[] = [], commands: string[] = [], timings: string[] = [];
    const remote = await gateRemote(base, { ...env, ...(value === undefined ? {} : { MW_CANDIDATE_HOSTS: value }) });
    const run: ChildRun = async (command, args, options) => {
      if (command === 'ssh' || (command === 'sh' && / ssh /.test(` ${args.join(' ')} `))) commands.push([command, ...args].join(' '));
      if (command === 'npm') return '';
      if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
      const childEnv = { ...process.env, ...options?.env, PATH: `${fleet.bin}:${process.env.PATH}` };
      if (command === 'node' && args[0] === 'scripts/tests.mjs') return defaultChildRun(command, args, { ...options, env: childEnv, wrapper: undefined });
      return defaultChildRun(command, args, { ...options, env: childEnv });
    };
    const read: Remote['read'] = async (names, transport) => { asked.push(...names); return remote.read!(names, transport); };
    const result = await runMergeTrial({ root: repository.root, base: await temporaryDirectory('v3-candidate-hosts-base'), mergeSha: repository.sha, changedFiles: files, timeoutMs: 240_000, cores: 2, run, retries: 0,
      proofs, proofFiles: files, attribute: false, onTiming: step => timings.push(step), remote: { ...remote, read } });
    assert.equal(result.build, 'pass', result.logTail);
    assert.deepEqual(result.tests.failed, [], result.logTail);
    assert.deepEqual(result.proofs, Object.fromEntries(proofs.map(proof => [proof, { executed: 1, failed: 0 }])), result.logTail);
    assert.deepEqual(asked.filter(name => !approved.includes(name)), [], 'only approved hosts are consulted');
    assert.deepEqual(commands.filter(line => /ambient/.test(line)), [], 'no SSH reaches an ambient host');
    assert.deepEqual(timings.filter(step => / on /.test(step)), [], 'every shard ran on this machine');
    if (!value) assert.deepEqual([...asked, ...commands], [], 'the default trial consults and dispatches to no host');
    else assert.ok([...asked, ...commands].some(entry => entry.includes(value)), 'the trial consulted the approved alias');
  }
});

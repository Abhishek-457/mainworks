import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { legacyPrefix } from '../bin/legacy-names.mjs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bootstrapGate, runGate } from '../src/batch-gate.js';
import { defaultChildRun } from '../src/child-runner.js';
import { batchGatePorts, deployAdvancedBranches } from '../src/daemon/cycle-batch-gate.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle, mergeWriterReads, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { deployBranch, deployEnvFile, deployProject, readBranchDeploys, type BranchDeployRecord } from '../src/deploy-commands.js';
import type { Engine } from '../src/engine.js';
import { mergeRecordKey, type MergeRecordEvent, type MergeTrialRun } from '../src/merge-writer/executor.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import type { Principal, Work } from '../src/model.js';
import { deliveryPolicySchema } from '../src/model-boundary/delivery-policy.js';
import { deliveryStatus } from '../src/model/delivery-status.js';
import { recordMergeEvent } from '../src/server/merge-record.js';
import type { Services } from '../src/server/routes.js';
import type { Store } from '../src/store.js';
import { apiOk } from './helpers/api.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { cycleConfig, mergeTrialRunFixture } from './helpers/merge-writer-cycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { listen } from './helpers/http-server.js';
import { lifecycle } from './helpers/work-lifecycle.js';

const repository = 'owner/project';
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'worker-1', role: 'worker', runtime: 'claude' };
const writer: Principal = { id: 'merge-writer', role: 'coordinator', sessionKind: 'ai' };

let store: Store, engine: Engine;
useTestStore('integration-branch-green-main', { repository, principals: [operator, worker, writer] }, ctx => { ({ store, engine } = ctx); });

function baseFiles(integrationBranch?: string, deploy?: Record<string, unknown>) {
  const delivery = {
    ...(integrationBranch ? { mode: 'local', integrationBranch } : {}),
    ...(deploy ? { mode: 'local', deploy } : {}),
  };
  return {
    'mainworks.json': JSON.stringify({
      featureMap: [],
      gate: { core: [] },
      ...(Object.keys(delivery).length ? { delivery } : {}),
    }),
    '.gitignore': '.mainworks/\n',
    'e2e/cases/case-a.json': '{}',
    'e2e/cases/case-b.json': '{}',
    'src/shared.ts': 'export const value = 1;\n',
  };
}

async function world(label: string, integrationBranch?: string, deploy?: Record<string, unknown>) {
  const directory = await temporaryDirectory(label);
  const { root: checkout, origin, head: baseTip } = await gitRepo({
    root: join(directory, 'checkout'),
    files: baseFiles(integrationBranch, deploy),
    origin: true,
  });
  engine.gitRunner = gitRunnerFor(checkout);

  const approved = async (name: string, fromSha: string, files: Record<string, string>) => {
    const created = await lifecycle(
      engine,
      operator,
      { type: 'bug', title: `Change ${name} (${label})`, criteria: [{ id: 'AC-1', text: `${name} works`, proofs: [`e2e:case-${name}`] }] },
      { claim: worker, submit: {} },
    );
    git(checkout, 'checkout', '-qb', `mainworks/${created.key.toLowerCase()}-1`, fromSha);
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(checkout, path)), { recursive: true });
      await writeFile(join(checkout, path), text);
    }
    git(checkout, 'add', '.');
    git(checkout, 'commit', '-qm', `${created.key} change`);
    const head = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'checkout', '-q', '--detach', fromSha);
    await engine.observe(created.id, created.revision, itemObservation(created, head, fromSha, {
      source: 'control-plane',
      files: Object.keys(files),
      scopeFiles: Object.keys(files).map(path => ({ path, status: 'added' as const, sha: null, additions: 1, deletions: 0, binary: false })),
      reviews: [{ id: 1, reviewer: 'reviewer-1', state: 'APPROVED', sha: head, baseSha: fromSha, submittedAt: new Date().toISOString() }],
    }));
    return { id: created.id, key: created.key, head };
  };

  const config = cycleConfig({ run: { mergeWriter: { deployKeyFile: join(directory, 'unused-key') } } });
  const record: MergeWriterReads['record'] = (item, event: MergeRecordEvent) =>
    recordMergeEvent({ engine } as unknown as Services, writer, item.id, event, mergeRecordKey(item, event));
  const reads = mergeWriterReads(config, checkout, defaultChildRun, {
    base: join(directory, 'managed'),
    record,
    trial: async () => { throw new Error('a head lands without a trial'); },
  });
  reads.itemPreviews = undefined;
  const state = emptyDaemonState(config);
  const rework = (target: Work, reason: string, binding?: string) =>
    engine.execute(operator, 'rework', target.id, { reason, previousWorkerStopped: true, ...(binding ? { binding } : {}) }, randomUUID());

  const cycle = async (ids: string[]) => {
    const work = await Promise.all(ids.map(async id => (await store.workItem(id))!));
    await mergeWriterStep({ state, config, effects: { mergeWriter: reads, persist: async () => {}, rework }, now: Date.now, snapshot: { work }, performed: [] } as unknown as Cycle);
    await mergeWriterIdle(state);
    return Promise.all(ids.map(async id => (await store.workItem(id))!));
  };

  const gateTrial: MergeWriterReads['trial'] = async (commit, _files, item) => {
    const proofs = item.criteria.flatMap(criterion => criterion.proofs);
    const broke = (await reads.git!(['ls-tree', '-r', '--name-only', commit, 'src'])).split('\n').filter(Boolean)
      .filter(file => /^src\/[a-z]\.ts$/.test(file))
      .filter(file => git(checkout, 'show', `${commit}:${file}`) === 'broken')
      .map(file => `e2e:case-${file.slice(4, 5)}`);
    return mergeTrialRunFixture({
      e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: broke.includes(proof) ? 1 : 0 })),
    } as unknown as MergeTrialRun);
  };

  // GY-5368: the batch-gate step's beside-the-cycle branch deploys, as the daemon runs them.
  const notes: string[] = [];
  const deployBranches = () => deployAdvancedBranches(state, checkout, reads.git!, (branch, commit) => deployBranch(checkout, join(directory, 'install'), branch, commit), (key, outcome, detail) => { notes.push(`${key} ${outcome} ${detail}`); });

  return { directory, checkout, origin, baseTip, reads, approved, cycle, gateTrial, deployBranches, notes };
}

/** GY-5368: what the real control plane's /api/status lists as branch deploys for the checkout it serves. */
async function servedBranchRows(checkout: string) {
  const restore = pointRepositoryRoot(checkout), token = `branch-deploys-${randomUUID()}`;
  const { server } = await import('../src/server.js');
  const plane = await listen(server(engine, [{ ...operator, token }]));
  try {
    const { deliveryStatus } = await apiOk(plane.url, token, 'status');
    return (deliveryStatus.branches as BranchDeployRecord[]).map(({ branch, commit, url, exitCode, problem }) => ({ branch, commit, url, exitCode, problem }));
  } finally { await plane.close(); restore(); }
}

test('e2e:integration-branch-green-main — approved work merges to integration while main stays at last verified SHA, fast-forwards main on pass, and reverts culprits on integration without breaking main', { timeout: 120_000 }, async () => {
  const w = await world('green-main', 'integration');

  // 1. Approved good item merges to integration while main stays at baseTip.
  const good = await w.approved('a', w.baseTip, { 'src/a.ts': 'ok\n' });
  const [a] = await w.cycle([good.id]);
  assert.equal(a!.stage, 'done', 'approved item reaches done after landing on integration');
  assert.equal(a!.mergeLedger?.state, 'reconciled');

  const integrationAfterA = git(w.origin, 'rev-parse', 'integration');
  assert.notEqual(integrationAfterA, w.baseTip, 'integration advanced with the merged item');
  assert.deepEqual(git(w.origin, 'ls-tree', '--name-only', integrationAfterA, 'src/').split('\n').sort(), ['src/a.ts', 'src/shared.ts']);
  assert.equal(git(w.origin, 'rev-parse', 'main'), w.baseTip, 'main stays at the last verified SHA before the batch gate passes');

  // 2. Batch gate passes on integration -> main fast-forwards to the verified SHA.
  const filed: { title: string; description: string; key: string }[] = [];
  const gateReads = {
    ...w.reads,
    git: w.reads.git!,
    trial: w.gateTrial,
    createWork: async (input: { title: string; description: string }, key: string) => {
      filed.push({ title: input.title, description: input.description, key });
      return { key: `GY-${900 + filed.length}` };
    },
  };
  const record = bootstrapGate(repository, w.baseTip);
  const firstPass = await runGate(batchGatePorts(gateReads, [a!]), record);
  assert.equal(firstPass.outcome, 'verified', 'batch gate verifies the green integration tip');
  assert.equal(record.verified, integrationAfterA);
  assert.equal(git(w.origin, 'rev-parse', 'main'), integrationAfterA, 'main fast-forwards to the verified SHA');
  assert.deepEqual(git(w.origin, 'ls-tree', '--name-only', 'main', 'src/').split('\n').sort(), ['src/a.ts', 'src/shared.ts']);

  // 3. Approved broken item merges to integration -> main stays at integrationAfterA.
  const broken = await w.approved('b', integrationAfterA, { 'src/b.ts': 'broken\n' });
  const [b] = await w.cycle([broken.id]);
  assert.equal(b!.stage, 'done');
  const integrationAfterB = git(w.origin, 'rev-parse', 'integration');
  assert.notEqual(integrationAfterB, integrationAfterA, 'integration advanced with the broken item');
  assert.equal(git(w.origin, 'rev-parse', 'main'), integrationAfterA, 'main stays at the last verified SHA while broken commit is on integration');

  // 4. Batch gate fails on integration and reverts the culprit on integration; main never receives the broken commit.
  const failOutcome = await runGate(batchGatePorts(gateReads, [a!, b!]), record);
  assert.equal(failOutcome.outcome, 'reverted', 'batch gate reverts the broken culprit on integration');
  assert.equal(failOutcome.outcome === 'reverted' && failOutcome.culprit, broken.key);
  const integrationAfterRevert = git(w.origin, 'rev-parse', 'integration');
  assert.notEqual(integrationAfterRevert, integrationAfterB, 'integration received the revert commit');
  assert.match(git(w.checkout, 'log', '-1', '--format=%s', integrationAfterRevert), new RegExp(`^Revert "(?:Merge )?${broken.key}`));
  assert.deepEqual(git(w.origin, 'ls-tree', '--name-only', integrationAfterRevert, 'src/').split('\n').sort(), ['src/a.ts', 'src/shared.ts']);
  assert.equal(git(w.origin, 'rev-parse', 'main'), integrationAfterA, 'main never receives the broken commit');

  // 5. Next batch gate pass on the reverted integration tip fast-forwards main cleanly (still without broken code).
  const secondPass = await runGate(batchGatePorts(gateReads, [a!, b!]), record);
  assert.equal(secondPass.outcome, 'verified');
  assert.equal(git(w.origin, 'rev-parse', 'main'), integrationAfterRevert, 'main fast-forwards to the green reverted tip');
  assert.deepEqual(git(w.origin, 'ls-tree', '--name-only', 'main', 'src/').split('\n').sort(), ['src/a.ts', 'src/shared.ts'], 'main never carries the broken file');
});

test('integrationBranch unset keeps direct-to-main behavior', { timeout: 60_000 }, async () => {
  const w = await world('direct-main');
  const good = await w.approved('a', w.baseTip, { 'src/a.ts': 'ok\n' });
  const [a] = await w.cycle([good.id]);
  assert.equal(a!.stage, 'done');
  assert.notEqual(git(w.origin, 'rev-parse', 'main'), w.baseTip, 'without integrationBranch, approved work merges directly to main');
  assert.equal(w.reads.fastForwardBase, undefined, 'no fastForwardBase port when integrationBranch is unset');
});

test('fastForwardBase refuses non-fast-forward main divergence', { timeout: 60_000 }, async () => {
  const w = await world('ff-refusal', 'integration');
  const good = await w.approved('a', w.baseTip, { 'src/a.ts': 'ok\n' });
  await w.cycle([good.id]);
  const integrationTip = git(w.origin, 'rev-parse', 'integration');

  // Push an unrelated commit directly to main so main diverges from integration.
  const other = join(w.directory, 'other');
  git(w.directory, 'clone', '-q', w.origin, other);
  git(other, 'config', 'user.name', 't');
  git(other, 'config', 'user.email', 't@t');
  await writeFile(join(other, 'src/diverged.ts'), 'export const x = 1;\n');
  git(other, 'add', '.');
  git(other, 'commit', '-qm', 'out-of-band main commit');
  git(other, 'push', '-q', 'origin', 'main');
  const divergedMain = git(w.origin, 'rev-parse', 'main');

  assert.ok(w.reads.fastForwardBase, 'fastForwardBase is wired when integrationBranch is set');
  await assert.rejects(
    () => w.reads.fastForwardBase!(integrationTip),
    /Cannot fast-forward main/,
    'refuses to force-push main when main diverged',
  );
  assert.equal(git(w.origin, 'rev-parse', 'main'), divergedMain, 'main is untouched on non-fast-forward refusal');
});

test('e2e:integration-branch-green-main — per-branch deploy targets run when integration and main advance, record SHA and URL, and preserve delivery.deploy.uat compatibility', { timeout: 120_000 }, async () => {
  const w = await world('branch-deploys', 'integration', {
    adapter: 'command',
    branches: {
      integration: {
        command: `echo "integration $MAINWORKS_CANDIDATE_SHA $${legacyPrefix}_CANDIDATE_SHA $MAINWORKS_DEPLOY_BRANCH" >> ../branch-deploys.log`,
        url: 'https://staging.example.com',
      },
      main: {
        command: `echo "main $MAINWORKS_CANDIDATE_SHA $${legacyPrefix}_CANDIDATE_SHA $MAINWORKS_DEPLOY_BRANCH" >> ../branch-deploys.log`,
        url: 'https://app.example.com',
      },
    },
  });
  const logFile = join(w.directory, 'branch-deploys.log');

  // 0. The first cycle deploys each configured branch that exists at its current tip; integration does not exist yet.
  await w.deployBranches();
  const first = `main ${w.baseTip} ${w.baseTip} main\n`;
  assert.equal(await readFile(logFile, 'utf8'), first);

  // 1. Merging an approved item to integration runs integration's deploy command beside the merge and records its SHA and URL; main does not redeploy.
  const good = await w.approved('a', w.baseTip, { 'src/a.ts': 'ok\n' });
  const [a] = await w.cycle([good.id]);
  assert.equal(a!.stage, 'done');
  const integrationAfterA = git(w.origin, 'rev-parse', 'integration');
  assert.equal(await readFile(logFile, 'utf8'), first, 'the merge push never waits on a branch deploy');
  await w.deployBranches();
  assert.equal(await readFile(logFile, 'utf8'), `${first}integration ${integrationAfterA} ${integrationAfterA} integration\n`);

  const afterIntegration = readBranchDeploys(w.checkout);
  assert.equal(afterIntegration.integration?.commit, integrationAfterA);
  assert.equal(afterIntegration.integration?.url, 'https://staging.example.com');
  assert.equal(afterIntegration.integration?.exitCode, 0);
  assert.equal(afterIntegration.integration?.problem, null);
  assert.equal(afterIntegration.main?.commit, w.baseTip, 'main does not deploy again before main advances');

  const statusAfterIntegration = deliveryStatus({ main: w.baseTip, pending: 1 }, null, null, afterIntegration);
  assert.deepEqual(
    statusAfterIntegration.branches.map(entry => ({ branch: entry.branch, commit: entry.commit, url: entry.url, exitCode: entry.exitCode })),
    [{ branch: 'integration', commit: integrationAfterA, url: 'https://staging.example.com', exitCode: 0 }, { branch: 'main', commit: w.baseTip, url: 'https://app.example.com', exitCode: 0 }],
  );

  // 2. Passing the batch gate fast-forwards main and runs main's deploy target.
  const gateReads = { ...w.reads, git: w.reads.git!, trial: w.gateTrial };
  const record = bootstrapGate(repository, w.baseTip);
  const firstPass = await runGate(batchGatePorts(gateReads, [a!]), record);
  assert.equal(firstPass.outcome, 'verified');
  assert.equal(git(w.origin, 'rev-parse', 'main'), integrationAfterA);
  await w.deployBranches();
  await w.deployBranches();
  assert.equal(
    await readFile(logFile, 'utf8'),
    `${first}integration ${integrationAfterA} ${integrationAfterA} integration\nmain ${integrationAfterA} ${integrationAfterA} main\n`,
  );
  const afterMain = readBranchDeploys(w.checkout);
  assert.equal(afterMain.main?.commit, integrationAfterA);
  assert.equal(afterMain.main?.url, 'https://app.example.com');
  assert.equal(afterMain.main?.exitCode, 0);
  // The real /api/status reads those records from the checkout it serves: each branch with its SHA and URL, sorted by name.
  assert.deepEqual(await servedBranchRows(w.checkout), [
    { branch: 'integration', commit: integrationAfterA, url: 'https://staging.example.com', exitCode: 0, problem: null },
    { branch: 'main', commit: integrationAfterA, url: 'https://app.example.com', exitCode: 0, problem: null },
  ], 'Delivery lists each branch deploy with its SHA and URL');

  // 3. A failing branch deploy command records the failure without blocking the git push.
  const failWorld = await world('branch-deploy-fail', 'integration', {
    adapter: 'command',
    branches: {
      integration: { command: 'echo "staging broke" >&2; exit 4', url: 'https://staging.example.com' },
    },
  });
  assert.deepEqual(await servedBranchRows(failWorld.checkout), [], 'a checkout that has deployed no configured branch lists none');
  const item = await failWorld.approved('a', failWorld.baseTip, { 'src/a.ts': 'ok\n' });
  const [landed] = await failWorld.cycle([item.id]);
  assert.equal(landed!.stage, 'done', 'a failing branch deploy never blocks a completed merge push');
  await failWorld.deployBranches();
  const failedRecord = readBranchDeploys(failWorld.checkout).integration;
  assert.equal(failedRecord?.commit, git(failWorld.origin, 'rev-parse', 'integration'));
  assert.equal(failedRecord?.url, 'https://staging.example.com');
  assert.equal(failedRecord?.exitCode, 4);
  assert.equal(failedRecord?.problem, null, 'a command that ran needs no second line: its exit code says its outcome');
  assert.match(failWorld.notes.join('\n'), /deploy:integration:[0-9a-f]{40} failed integration deploy of [0-9a-f]{12}: failed \(exit 4\) \(https:\/\/staging\.example\.com\)/, 'the standing line names the branch, commit, exit code and URL');
  assert.deepEqual(await servedBranchRows(failWorld.checkout), [
    { branch: 'integration', commit: failedRecord!.commit, url: 'https://staging.example.com', exitCode: 4, problem: null },
  ], 'Delivery lists a failed branch deploy with its exit code');

  // 4. Existing delivery.deploy.uat / production compatibility is preserved alongside delivery.deploy.branches.
  const compatRoot = await temporaryDirectory('deploy-compat-root');
  const compatInstall = await temporaryDirectory('deploy-compat-install');
  const sha = 'b'.repeat(40);
  await writeFile(join(compatRoot, 'mainworks.json'), JSON.stringify({
    delivery: {
      deploy: {
        adapter: 'command',
        uat: `echo "uat $${legacyPrefix}_CANDIDATE_SHA $MAINWORKS_CANDIDATE_SHA" >> legacy.log`,
        production: `echo "prod $${legacyPrefix}_CANDIDATE_SHA" >> legacy.log`,
        branches: { integration: { command: 'echo "integration"', url: 'https://staging.example.com' } },
      },
    },
  }));
  await writeFile(deployEnvFile(compatInstall), 'DEPLOY_TOKEN=secret-value\n');
  await chmod(deployEnvFile(compatInstall), 0o600);
  const legacyAttempt = await deployProject(compatRoot, compatInstall, sha);
  assert.equal(legacyAttempt.problem, null);
  assert.deepEqual(legacyAttempt.runs.map(run => [run.stage, run.exitCode]), [['uat', 0], ['production', 0]]);
  assert.equal(await readFile(join(compatRoot, 'legacy.log'), 'utf8'), `uat ${sha} ${sha}\nprod ${sha}\n`);
  // A deploy env file others can read stops a branch deploy before its command runs, and the record says what to do.
  const looseInstall = await temporaryDirectory('deploy-loose-install');
  await writeFile(deployEnvFile(looseInstall), 'DEPLOY_TOKEN=secret-value\n');
  await chmod(deployEnvFile(looseInstall), 0o644);
  const stopped = await deployBranch(compatRoot, looseInstall, 'integration', sha);
  assert.equal(stopped?.exitCode, null);
  assert.deepEqual(stopped?.tail, [], 'the branch command never ran');
  assert.equal(stopped?.problem, `Run chmod 600 ${deployEnvFile(looseInstall)}: the deploy env file holds secrets.`);
  assert.equal(readBranchDeploys(compatRoot).integration?.problem, stopped?.problem, 'the record on disk keeps what to do');

  // 5. deliveryPolicySchema accepts delivery.deploy.branches and rejects non-http(s) URLs.
  const parsed = deliveryPolicySchema.parse({
    mode: 'local',
    mergeGate: { preMerge: [], perCandidate: [] },
    candidateSchedule: null,
    integrationBranch: 'integration',
    deploy: {
      adapter: 'command',
      uat: null,
      production: null,
      branches: { integration: { command: './deploy-staging.sh', url: 'https://staging.example.com' } },
    },
  });
  assert.equal(parsed.deploy.branches?.integration?.url, 'https://staging.example.com');
  assert.throws(() => deliveryPolicySchema.parse({
    mode: 'local',
    mergeGate: { preMerge: [], perCandidate: [] },
    candidateSchedule: null,
    deploy: {
      adapter: 'command',
      branches: { integration: { command: './deploy.sh', url: 'ftp://bad.example.com' } },
    },
  }), /http or https/);
});

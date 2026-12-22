import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { bootstrapGate, diagnosticsIntervalMs, gateCauses, gateHoldAttention, gateLimitMs, gateRecordPath, gateSummary, readGateRecord, revertRate, runDiagnostics, runGate, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import { timeoutHold } from '../src/batch-gate-status.js';
import { appendReleaseNote, latestReleaseNote, readReleaseNotes, releaseNote, releaseNotesPath } from '../src/release-notes.js';
import { RefusedResponse } from '../src/model/refusal.js';
import { batchGateStep, noteBatchGateStopping } from '../src/daemon/cycle-batch-gate.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { deployOnce, deployRecordPath } from '../src/deploy-watch.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import { checkoutRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import type { Work } from '../src/model.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { bisectWorld } from './helpers/bisect-world.js';
import { gatePortsFixture } from './helpers/gate-world.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { workFixture } from './helpers/work-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git } from './helpers/git-repo.js';
const execFileAsync = promisify(execFile);
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } as NodeJS.ProcessEnv;
const gitAsync = (cwd: string, args: string[], extra?: NodeJS.ProcessEnv) =>
  execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: extra ? { ...env, ...extra } : env })
    .then(result => result.stdout, error => { if (typeof error?.code === 'number') error.status = error.code; throw error; });
const gitTrim = async (cwd: string, ...args: string[]) => (await gitAsync(cwd, args)).trim();
const cpDir = async (from: string, to: string) => { await mkdir(to, { recursive: true }); await execFileAsync('cp', ['-a', `${from}/.`, to]); };

// GY-3119: the batch gate on main. Merged work is verified together, one batch at a time, in the
// private trial container; only verified commits serve; a confirmed failure reverts the culprit.

const repository = 'owner/project';

function item(key: string, proofs: string[]): Work {
  return workFixture({ id: `work-${key}`, key, title: `${key} change`, description: `${key} change`, criteria: [{ id: 'AC-1', text: `${key} works`, proofs }], mergeLedger: null });
}

type FixtureVariant = 'clean' | 'broken-GY-2' | 'delete-case-1';
interface FixtureTemplate { base: string; pusher: string; origin: string; verified: string; merges: string[]; tip: string }
const fixtureTemplates: Partial<Record<FixtureVariant, FixtureTemplate>> = {};

async function rewriteRemoteOrigin(repo: string, from: string, to: string) {
  const config = join(repo, '.git', 'config');
  await writeFile(config, (await readFile(config, 'utf8')).replaceAll(from, to));
}

async function buildFixtureTemplates() {
  const seedBase = await temporaryDirectory('batch-gate-seed');
  const seedOrigin = join(seedBase, 'origin.git');
  const seedPusher = join(seedBase, 'pusher');
  const baseFiles: Record<string, string> = {
    'mainworks.json': JSON.stringify({ featureMap: [], gate: { core: ['create-work-item', 'smoke'] } }),
    'e2e/cases/create-work-item.json': '{}', 'e2e/cases/smoke.json': '{}', 'e2e/cases/other.json': '{}',
    'e2e/cases/case-1.json': '{}', 'e2e/cases/case-2.json': '{}', 'e2e/cases/case-3.json': '{}',
  };
  await mkdir(seedPusher, { recursive: true });
  await Promise.all([
    gitTrim(seedPusher, 'init', '-q', '-b', 'main'),
    gitTrim(seedBase, 'init', '-q', '--bare', '-b', 'main', seedOrigin),
    ...Object.entries(baseFiles).map(async ([name, text]) => {
      await mkdir(dirname(join(seedPusher, name)), { recursive: true });
      await writeFile(join(seedPusher, name), text);
    }),
  ]);
  await Promise.all([
    appendFile(join(seedPusher, '.git', 'config'), `[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = false\n[remote "origin"]\n\turl = ${seedOrigin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`),
    rm(join(seedPusher, '.git', 'hooks'), { recursive: true, force: true }),
    rm(join(seedOrigin, 'hooks'), { recursive: true, force: true }),
  ]);
  await gitTrim(seedPusher, 'add', '-A');
  await gitTrim(seedPusher, 'commit', '-q', '--allow-empty', '-m', 'base');
  const verified = await gitTrim(seedPusher, 'rev-parse', 'HEAD');
  // First merge (GY-1) is identical across every variant.
  await gitTrim(seedPusher, 'checkout', '-q', '-b', 'item-1');
  await mkdir(join(seedPusher, 'src'), { recursive: true });
  await writeFile(join(seedPusher, 'src/f1.ts'), 'ok\n');
  await gitTrim(seedPusher, 'add', '.');
  await gitTrim(seedPusher, 'commit', '-q', '-m', 'change 1');
  await gitTrim(seedPusher, 'checkout', '-q', 'main');
  await gitTrim(seedPusher, 'merge', '-q', '--no-ff', '-m', 'Merge GY-1: change 1', 'item-1');
  const merge1 = await gitTrim(seedPusher, 'rev-parse', 'HEAD');

  const variants: [FixtureVariant, string | null, boolean][] = [
    ['clean', null, false],
    ['broken-GY-2', 'GY-2', false],
    ['delete-case-1', null, true],
  ];
  await Promise.all(variants.map(async ([variant, broken, deleteEarlierCase]) => {
    const dir = await temporaryDirectory(`batch-gate-tpl-${variant}`);
    const base = join(dir, 'base');
    const pusher = join(dir, 'pusher');
    const origin = join(base, 'origin.git');
    const coordinator = join(base, 'coordinator');
    await Promise.all([
      cpDir(seedOrigin, origin),
      cpDir(seedPusher, pusher),
    ]);
    await rewriteRemoteOrigin(pusher, seedOrigin, origin);
    const merges = [merge1];
    for (const n of [2, 3]) {
      await gitTrim(pusher, 'checkout', '-q', '-b', `item-${n}`);
      await writeFile(join(pusher, `src/f${n}.ts`), `GY-${n}` === broken ? 'broken\n' : 'ok\n');
      await gitTrim(pusher, 'add', '.');
      if (deleteEarlierCase && n === 3) await gitTrim(pusher, 'rm', '-q', 'e2e/cases/case-1.json');
      await gitTrim(pusher, 'commit', '-q', '-m', `change ${n}`);
      await gitTrim(pusher, 'checkout', '-q', 'main');
      await gitTrim(pusher, 'merge', '-q', '--no-ff', '-m', `Merge GY-${n}: change ${n}`, `item-${n}`);
      merges.push(await gitTrim(pusher, 'rev-parse', 'HEAD'));
    }
    await gitTrim(pusher, 'push', '-q', 'origin', 'HEAD:main');
    await gitTrim(base, 'clone', '-q', origin, coordinator);
    await rm(join(coordinator, '.git', 'hooks'), { recursive: true, force: true });
    fixtureTemplates[variant] = { base, pusher, origin, verified, merges, tip: merges[2]! };
  }));
}

/** An origin whose main holds a verified base and three merges (GY-1, GY-2, GY-3), and the coordinator checkout. */
async function fixture(label: string, broken: string | null = null, deleteEarlierCase = false, withPusher = false) {
  const variant: FixtureVariant = deleteEarlierCase ? 'delete-case-1' : broken === 'GY-2' ? 'broken-GY-2' : 'clean';
  const template = fixtureTemplates[variant]!;
  const base = await temporaryDirectory(label);
  await cpDir(template.base, base);
  const origin = join(base, 'origin.git');
  const coordinator = join(base, 'coordinator');
  await rewriteRemoteOrigin(coordinator, template.origin, origin);
  if (withPusher) {
    const pusher = join(base, 'pusher');
    await cpDir(template.pusher, pusher);
    await rewriteRemoteOrigin(pusher, template.origin, origin);
  }
  const work = [item('GY-1', ['e2e:case-1']), item('GY-2', ['e2e:case-2', 'unit:x']), item('GY-3', ['e2e:case-3'])];
  return { base, coordinator, verified: template.verified, merges: [...template.merges], tip: template.tip, work };
}

/**
 * The merge writer's reads over the coordinator checkout, with a trial that judges a commit by its
 * tree: a `broken` source fails the case its item binds. Every trial call is recorded.
 */
function reads(coordinator: string, options: { gate?: { root: string; repository: string }; hold?: Promise<void>; failing?: (commit: string) => string[] } = {}) {
  const trials: { commit: string; files: readonly string[]; proofs: string[] }[] = [], filed: { title: string; key: string }[] = [];
  const run = (...args: string[]) => gitTrim(coordinator, ...args);
  const brokenCases = async (commit: string) => {
    const files = (await run('ls-tree', '-r', '--name-only', commit, 'src')).split('\n').filter(Boolean);
    const contents = await Promise.all(files.map(file => run('show', `${commit}:${file}`)));
    return files.filter((_, index) => contents[index] === 'broken').map(file => `e2e:case-${/f(\d+)/.exec(file)![1]}`);
  };
  const value: MergeWriterReads = mergeWriterReadsFixture({
    fetch: async () => { await run('fetch', '-q', 'origin', 'main'); return run('rev-parse', 'origin/main'); },
    git: (args, extra) => gitAsync(coordinator, args, extra),
    trial: async (commit, files, trialItem) => {
      await options.hold;
      const proofs = trialItem.criteria.flatMap(criterion => criterion.proofs);
      trials.push({ commit, files, proofs });
      const failing = [...await brokenCases(commit), ...(options.failing?.(commit) ?? [])];
      return mergeTrialRunFixture({ tests: { passed: 1, failed: failing.filter(id => id.startsWith('test:')).map(id => id.slice(5)), files: 1 }, e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: failing.includes(proof) ? 1 : 0 })) } as unknown as MergeTrialRun);
    },
    push: async (sha, baseTip) => { await run('push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${sha}:main`); return 'pushed'; },
    holds: async () => true,
    createWork: async (input, key) => { filed.push({ title: input.title, key }); return { key: `GY-${100 + filed.length}` }; },
    ...(options.gate ? { gate: options.gate } : {}),
  });
  return { value, trials, filed };
}

const cycleWith = (mergeWriter: MergeWriterReads, work: Work[], state = emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as any), log: (line: string) => void = () => {}) =>
  ({ state, effects: { mergeWriter } as any, snapshot: { work, now: new Date().toISOString() } as any, performed: [], now: Date.now, log });

describe('main-batch-gate', { concurrency: true }, () => {
before(buildFixtureTemplates);

test('integration:main-batch-gate — at rollout the served commit is the first verified commit; one gate at a time runs build, the bound and core cases and the affected tests on the main tip, records it verified, and the deploy watch serves only the verified commit', async () => {
  const { coordinator, verified, tip, merges, work } = await fixture('batch-gate-pass');
  // Rollout: the deploy record serving the last commit before the batch makes it the first verified commit.
  await mkdir(join(coordinator, '.mainworks'), { recursive: true });
  await writeFile(deployRecordPath(coordinator), JSON.stringify({ tip: verified, failed: null, reason: null, at: new Date().toISOString(), repository }));
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const loop = reads(coordinator, { gate: { root: coordinator, repository }, hold });
  const cycle = cycleWith(loop.value, work);
  const first = await batchGateStep(cycle);
  assert.equal(readGateRecord(gateRecordPath(coordinator))!.verified, verified, 'the currently served commit is the first verified commit');
  // A second cycle while the gate is in flight starts no second gate.
  const second = await batchGateStep(cycle);
  assert.equal(second!.gate, first!.gate, 'one gate at a time');
  release();
  await first!.gate;
  // The diagnostics, due at rollout, run beside it on the verified commit; the gate's own trials are on the tip.
  await first!.diagnostics;
  const gated = loop.trials.filter(entry => entry.commit === tip);
  assert.equal(gated.length, 1, 'one trial judged the whole batch');
  assert.ok(loop.trials.filter(entry => entry.commit !== tip).every(entry => entry.commit === verified));
  const [trial] = gated;
  assert.equal(trial!.commit, tip, 'the gate runs on the main tip');
  assert.deepEqual(trial!.proofs.sort(), ['e2e:case-1', 'e2e:case-2', 'e2e:case-3', 'e2e:create-work-item', 'e2e:mainworks-feature-map', 'e2e:smoke'], 'the bound cases of every merged item and the gate.core cases (create-work-item and the smoke)');
  assert.deepEqual([...trial!.files], [], 'no test file blocks the verdict: the post-verify sweep runs the affected tests');
  const record = readGateRecord(gateRecordPath(coordinator))!;
  assert.equal(record.verified, tip, 'a passing gate records the tip verified');
  assert.deepEqual(record.merges.map(merge => merge.item), ['GY-1', 'GY-2', 'GY-3']);
  assert.equal(record.inFlight, null);
  // Mainworks's own mainworks.json names the core set: the area cases (GY-5754), the smoke and the upgrade from the live release (GY-5663).
  assert.deepEqual(checkoutRepositoryPolicy(process.cwd()).gate.core, ['work-item-intake', 'slots-and-hosts', 'planner', 'release-gate', 'reviews', 'accounts', 'loop-and-status', 'sre-and-faults', 'install-and-deploy', 'worktrees', 'knowledge-and-guides', 'ui', 'trial-and-e2e', 'smoke', 'upgrade-from-live-release']);


  // The deploy watch serves the verified commit, never the fetched main tip.
  const deployed: string[] = [];
  const file = deployRecordPath(coordinator);
  await writeGateRecord(gateRecordPath(coordinator), { ...record, verified: merges[1]! });
  const ports = deployPorts(tip, verified, { build: async commit => { deployed.push(commit); } });
  assert.equal(await deployOnce(file, ports, () => {}, repository), 'deployed');
  assert.deepEqual(deployed, [merges[1]], 'the latest verified commit is deployed, not the main tip');
  assert.equal(await deployOnce(file, ports, () => {}, repository), 'unchanged', 'an unverified main tip deploys nothing');
  assert.equal(await deployOnce(file, ports, () => {}, 'owner/other'), 'deployed', 'a record gating another repository never pins this one');
});

test('e2e:gate-skips-deleted-bound-cases — a later merge deletes an earlier binding and the batch verifies', async () => {
  const { coordinator, verified, tip, work } = await fixture('gate-deleted-bound-case', null, true);
  const loop = reads(coordinator);
  const { batchGatePorts } = await import('../src/daemon/cycle-batch-gate.js');
  const record = bootstrapGate(repository, verified);
  const outcome = await runGate(batchGatePorts({ ...loop.value, git: loop.value.git! }, work), record);
  assert.equal(outcome.outcome, 'verified');
  assert.equal(record.verified, tip);
  assert.deepEqual(loop.trials[0]!.proofs.sort(), ['e2e:case-2', 'e2e:case-3', 'e2e:create-work-item', 'e2e:mainworks-feature-map', 'e2e:smoke']);
  assert.equal(record.notes!.length, 1);
  assert.match(record.notes![0]!, /case-1.*GY-1/);
});

test('integration:batch-gate-survives-restart — a batch in flight when the loop restarts is adopted and finished by the next loop on the same candidate tip, without a new run of its finished steps or a fetch, and a merge that lands meanwhile is verified by the following batch', async () => {
  const { base, coordinator, verified, tip, work } = await fixture('batch-gate-restart', 'GY-2', false, true);
  // Rollout: the deploy record's commit is the first verified one, so the first gate cuts verified..tip.
  await mkdir(join(coordinator, '.mainworks'), { recursive: true });
  await writeFile(deployRecordPath(coordinator), JSON.stringify({ tip: verified, failed: null, reason: null, at: new Date().toISOString(), repository }));
  const loop = reads(coordinator, { gate: { root: coordinator, repository } });
  let fetches = 0;
  const realFetch = loop.value.fetch!;
  loop.value.fetch = async () => { fetches++; return realFetch(); };
  // The first loop dies between the whole batch's run and its failing check's re-run — its flight
  // ends unresolved, exactly as a process the restart kills leaves the record standing.
  let loops = 1;
  const onTip: { proofs: string[] }[] = [];
  const trial = loop.value.trial!;
  let diagnostics: Promise<unknown> | null = null;
  loop.value.trial = async (commit, files, trialItem) => {
    const proofs = trialItem.criteria.flatMap(criterion => criterion.proofs);
    if (commit !== tip) return trial(commit, files, trialItem); // the diagnostics run on the verified commit
    onTip.push({ proofs });
    if (loops === 1 && proofs.length > 1) return trial(commit, files, trialItem); // the cut's one whole run
    if (loops === 1) { await diagnostics; noteBatchGateStopping(firstCycle.state); throw new Error('the loop restarted mid-gate'); } // the failing check's re-run, killed by the stopping loop
    return trial(commit, files, { ...trialItem, criteria: [] }); // the next loop: the re-run passes, a flake
  };
  const firstCycle = cycleWith(loop.value, work);
  const first = await batchGateStep(firstCycle);
  diagnostics = first!.diagnostics;
  await first!.gate;
  assert.equal(fetches, 1, 'the first loop fetched the tip it cut its batch on');
  const mid = readGateRecord(gateRecordPath(coordinator))!;
  assert.equal(mid.verified, verified, 'nothing is verified yet');
  assert.equal(mid.inFlight?.tip, tip, 'the cut batch stands on disk for the next loop to adopt');
  assert.deepEqual(Object.values(mid.inFlight!.results ?? {}), [['e2e:case-2']], 'the whole run is a recorded finished step with its one failing check');

  // A merge lands on main while the gate was in flight: it rides the next batch. (It repairs the
  // broken file, so the following batch's whole-catalog gate — the diagnostics measured the catalog
  // fast — passes; the phase-1 flake was the fake trial's pass, not the tree's.)
  const pusher = join(base, 'pusher');
  git(pusher, 'checkout', '-q', '-b', 'item-4');
  await mkdir(join(pusher, 'src'), { recursive: true });
  await writeFile(join(pusher, 'src/f2.ts'), 'ok\n');
  git(pusher, 'add', 'src');
  git(pusher, 'commit', '-q', '-m', 'change 4');
  git(pusher, 'checkout', '-q', 'main');
  git(pusher, 'merge', '-q', '--no-ff', '-m', 'Merge GY-4: change 4', 'item-4');
  git(pusher, 'push', '-q', 'origin', 'HEAD:main');
  const later = git(pusher, 'rev-parse', 'HEAD');

  // The next loop — a fresh cycle state, as a restart builds — adopts the batch and finishes it.
  loops = 2;
  const work4 = [...work, item('GY-4', ['e2e:case-4'])];
  const second = await batchGateStep(cycleWith(loop.value, work4));
  await second!.gate;
  await second!.diagnostics;
  assert.equal(fetches, 1, 'the adopted batch fetches nothing: no new run is cut on the newer main');
  assert.deepEqual(onTip.map(entry => entry.proofs.length), [6, 1, 1], 'the batch\'s whole run ran once, then only the interrupted re-run of the failing check');
  const adopted = readGateRecord(gateRecordPath(coordinator))!;
  assert.equal(adopted.verified, tip, 'the adopted batch verifies its own candidate tip, not the newer main');
  assert.equal(adopted.inFlight, null);
  assert.ok(loop.filed.some(entry => entry.key === 'flake:e2e:case-2'), 'the passing re-run files its flake');
  assert.equal(readGateRecord(gateRecordPath(coordinator))!.filed!['flake:e2e:case-2']!.item, 'GY-101', 'the filed case binding survives on disk for a later run to reuse (GY-3147)');

  // The following batch gates the merge that landed meanwhile.
  const third = await batchGateStep(cycleWith(loop.value, work4));
  await third!.gate;
  await third!.diagnostics;
  assert.equal(fetches, 2, 'the following batch is cut on the fetched main tip');
  const following = readGateRecord(gateRecordPath(coordinator))!;
  assert.equal(following.verified, later, 'the merge that landed while the gate ran is verified by the following batch');
  assert.deepEqual(following.merges.map(merge => merge.item), ['GY-1', 'GY-2', 'GY-3', 'GY-4']);
});

/** Pure gate ports: `fails(commit, check)` decides each check's result on each commit. */
function gatePorts(landings: ServeLanding[], fails: (commit: string, check: string, call: number) => boolean, options: { slow?: boolean; clock?: number } = {}) {
  let clock = options.clock ?? 0, calls = 0;
  const runs: { commit: string; checks: string[] }[] = [], filed: string[] = [], reverted: string[] = [];
  const tip = landings.at(-1)!.sha;
  const ports = gatePortsFixture({
    now: () => clock, fetch: async () => reverted.length ? `${'f'.repeat(39)}${reverted.length}` : tip, landings: async () => landings,
    catalog: async () => ['create-work-item', 'smoke', ...landings.flatMap(landing => landing.item!.criteria.flatMap(criterion => criterion.proofs.filter(proof => proof.startsWith('e2e:')).map(proof => proof.slice(4))))],
    core: async () => ['create-work-item', 'smoke'],
    run: async (commit, checks) => {
      runs.push({ commit, checks: [...checks] });
      if (options.slow) clock += gateLimitMs + 1;
      const call = calls++;
      const expanded = checks.flatMap(check => check === 'affected' ? ['test:tests/a.test.ts'] : [check]);
      return expanded.filter(check => fails(commit, check, call));
    },
    revert: async landing => { reverted.push(landing.item.key); return { revertSha: `${'e'.repeat(39)}${reverted.length}` }; },
    file: async input => { filed.push(input.key); },
  });
  return { ports, runs, filed, reverted };
}
const sha = (n: number) => `${n}`.repeat(40).slice(0, 40);
const landing = (n: number): ServeLanding => ({ sha: sha(n), before: sha(n - 1), subject: `Merge GY-${n}`, item: item(`GY-${n}`, [`e2e:case-${n}`]) });

test('integration:main-batch-gate-failures — a check red on tip and verified tip is a base break (GY-5071); an affected test never blocks the verdict; a smoke step failing on the verified commit too is a filed known red (GY-4900); a re-run pass is a filed flake; a tip-only failure reverts the smallest failing prefix\'s last item and recuts; a second timeout never holds', async () => {
  const verified = sha(1), batch = [landing(2), landing(3), landing(4)], tip = sha(4);
  const fresh = () => bootstrapGate(repository, verified);

  // A failing affected test never blocks the verdict: the post-verify sweep runs and files it.
  {
    const { ports, filed, runs } = gatePorts(batch, (_, check) => check === 'test:tests/a.test.ts');
    const outcome = await runGate(ports, fresh());
    assert.equal(outcome.outcome, 'verified');
    assert.deepEqual(filed, []);
    assert.ok(!runs.some(entry => entry.checks.includes('affected')), 'the gate runs no test file');
  }
  // GY-4900: a smoke step failing on both commits is a known red — filed for an owner, nothing reverted — and a smoke the batch broke is judged against the verified commit, passes there and blames its culprit.
  {
    const { ports, filed, reverted, runs } = gatePorts(batch, (_, check) => check === 'e2e:smoke');
    const outcome = await runGate(ports, fresh());
    assert.equal(outcome.outcome, 'verified');
    assert.deepEqual(filed, ['known-red:e2e:smoke']);
    assert.ok(runs.some(entry => entry.commit === verified && entry.checks.join() === 'e2e:smoke'), 'a smoke failure is judged against the verified commit');
    assert.deepEqual(reverted, [], 'a smoke step already failing on the verified commit reverts nothing');
  }
  {
    const { ports, reverted } = gatePorts(batch, (commit, check) => check === 'e2e:smoke' && commit !== verified);
    assert.equal((await runGate(ports, fresh())).outcome, 'reverted');
    assert.deepEqual(reverted, ['GY-2'], 'it fails from the first prefix on, so the first item is the culprit');
  }
  // Only the whole batch failing names its last item.
  {
    const { ports, reverted } = gatePorts(batch, (commit, check) => check === 'e2e:case-2' && commit === tip);
    assert.equal((await runGate(ports, fresh())).outcome, 'reverted');
    assert.deepEqual(reverted, ['GY-4']);
  }
  // A check that passes on its re-run is a filed flake, and nothing reverts.
  {
    const { ports, filed, reverted } = gatePorts(batch, (_, check, call) => check === 'e2e:case-3' && call === 0);
    const record = fresh();
    const outcome = await runGate(ports, record);
    assert.equal(outcome.outcome, 'verified');
    assert.deepEqual(filed, ['flake:e2e:case-3']);
    assert.deepEqual(reverted, []);
    assert.equal(record.verified, tip);
  }
  // A tip-only failure re-runs only that check on the prefixes in merge order; the smallest failing prefix names the culprit.
  {
    const { ports, reverted, runs } = gatePorts(batch, (commit, check) => check === 'e2e:case-3' && commit !== verified && commit !== sha(2));
    const record = fresh();
    const outcome = await runGate(ports, record);
    assert.deepEqual(outcome, { outcome: 'reverted', tip, check: 'e2e:case-3', culprit: 'GY-3', revertSha: `${'e'.repeat(39)}1` });
    assert.deepEqual(runs.filter(entry => entry.checks.join() === 'e2e:case-3' && entry.commit !== tip && entry.commit !== verified).map(entry => [entry.commit, entry.checks]), [[sha(2), ['e2e:case-3']], [sha(3), ['e2e:case-3']]], 'only the failing check, on the prefixes in merge order');
    assert.deepEqual(reverted, ['GY-3']);
    assert.deepEqual(record.reverts?.map(entry => entry.item), ['GY-3'], 'the revert is kept with its time for the week\'s count (GY-3399)');
    assert.equal(record.verified, verified, 'nothing is verified yet');
    // The recut (main now holds the revert) passing verifies it, so the other items ship.
    const recut = gatePorts(batch, () => false);
    recut.ports.fetch = async () => `${'f'.repeat(39)}1`;
    assert.equal((await runGate(recut.ports, record)).outcome, 'verified');
    assert.equal(record.verified, `${'f'.repeat(39)}1`);
    assert.deepEqual(record.merges.map(merge => [merge.item, merge.reverted]), [['GY-3', true], ['GY-2', false], ['GY-4', false]]);
  }
  // GY-5071: a core/bound check red on tip and verified tip is a base break — filed once, batch verifies, no hold.
  {
    const { ports, filed, reverted } = gatePorts(batch, (_, check) => check === 'e2e:case-4');
    const record = fresh();
    const outcome = await runGate(ports, record);
    assert.equal(outcome.outcome, 'verified', JSON.stringify(outcome));
    assert.deepEqual(outcome.outcome === 'verified' && outcome.knownRed, ['e2e:case-4']);
    assert.deepEqual(filed, ['known-red:e2e:case-4']);
    assert.deepEqual(reverted, []);
    assert.equal(record.held, null);
    assert.equal(record.verified, tip);
  }
  // A gate past 45 minutes is a timeout: no culprit search, and a timeout never holds (GY-3444): every one recuts.
  {
    const { ports, reverted, runs } = gatePorts(batch, () => false, { slow: true });
    const record = fresh();
    assert.equal((await runGate(ports, record)).outcome, 'timeout');
    assert.equal(runs.length, 1, 'no re-run and no culprit search');
    assert.equal((await runGate(ports, record)).outcome, 'timeout');
    assert.deepEqual(reverted, []);
    assert.equal(record.verified, verified, 'the last verified commit stays served');
    assert.equal(record.held, null, 'two timeouts hold nothing');
    assert.deepEqual(gateCauses(record).map(cause => cause.key), ['release-timeouts'], 'two timeouts in a row wake the Lead with the step that ran long (GY-5610)');
  }
});

test('e2e:batch-gate-timeout-retry — a timeout hold an older loop wrote clears on the next gate run, which gates main\'s newest tip and verifies it, and while held master status attention names the hold and its reason; a gate held for a failing case still waits for main to move (GY-3383, GY-3444)', async () => {
  const verified = sha(1), batch = [landing(2), landing(3)], tip = sha(3);
  let clock = Date.parse('2026-11-15T06:00:00Z');

  // A hold for two timeouts, as a loop before GY-3444 wrote it.
  {
    const world = gatePorts(batch, () => false, { clock });
    world.ports.now = () => clock;
    const record = bootstrapGate(repository, verified);
    record.held = { tip, reason: `the batch gate timed out twice (past 45 minutes) on ${tip.slice(0, 12)}; ${verified.slice(0, 12)} stays served`, at: new Date(clock).toISOString() };
    record.attempt = { recuts: 0, timeouts: 2 };
    assert.ok(timeoutHold(record.held), 'the hold says it timed out twice');
    const attention = gateHoldAttention(record, clock + 60_000);
    assert.equal(attention.length, 1, 'one attention line while the gate is held');
    assert.equal(attention[0]!.subject, 'the batch gate');
    assert.match(attention[0]!.text, new RegExp(`held on ${tip.slice(0, 12)} \\(for 1m\\)`));
    assert.match(attention[0]!.text, /timed out twice/, 'the line carries the hold\'s reason');
    assert.match(attention[0]!.next, /newest main within one cycle/);

    // The next gate run, with main unmoved and no cool-off waited, reruns the tip and verifies it.
    clock += 60_000;
    const runs = world.runs.length;
    const outcome = await runGate(world.ports, record);
    assert.equal(outcome.outcome, 'verified');
    assert.equal(record.verified, tip, 'the held tip is verified on the next run');
    assert.equal(record.held, null, 'the timeout hold is cleared');
    assert.equal(record.attempt.timeouts, 0, 'the rerun starts with a fresh attempt');
    assert.ok(world.runs.length > runs, 'the gate reran its checks');
    assert.deepEqual(gateHoldAttention(record, clock), [], 'a cleared hold raises no attention');
  }

  // A hold for a failing case never reruns its tip: it waits for main to move.
  {
    const world = gatePorts(batch, (commit, check) => check === 'e2e:case-3' && commit !== verified, { clock });
    world.ports.now = () => clock;
    const record = bootstrapGate(repository, verified);
    assert.equal((await runGate(world.ports, record)).outcome, 'reverted');
    // After the tip-only revert, pin fetch and a hold on that tip as a recut would.
    const heldTip = `${'f'.repeat(39)}1`;
    world.ports.fetch = async () => heldTip;
    record.held = { tip: heldTip, reason: `the recut batch ${heldTip.slice(0, 12)} still fails e2e:case-3; ${verified.slice(0, 12)} stays served`, at: new Date(clock).toISOString() };
    assert.ok(!timeoutHold(record.held), 'a failing-case hold is not a timeout hold');
    clock += 2 * 60 * 60_000;
    assert.equal((await runGate(world.ports, record)).outcome, 'idle', 'hours later, a failing-case hold still waits for main');
    const attention = gateHoldAttention(record, clock);
    assert.equal(attention.length, 1);
    assert.match(attention[0]!.text, /still fails e2e:case-3/, 'the line carries the failing check');
    assert.match(attention[0]!.next, /moves main off the held tip/);
    // Main moves: the hold clears and the new tip is gated.
    world.ports.fetch = async () => sha(9);
    world.ports.landings = async () => [landing(9)];
    assert.equal((await runGate(world.ports, record)).outcome, 'verified');
    assert.equal(record.verified, sha(9), 'the moved tip is gated and verified');
  }
});

test('e2e:batch-gate-timeout-retry — release checks that time out mid-bisect while main gains landings resume the bisect each time: no case runs twice on a commit, the third check reverts the culprit and master status says what it reused (GY-5607)', async () => {
  const world = await bisectWorld('batch-gate-timeout-retry-bisect', { tip: 9, breaks: 7 });
  world.slowAt(n => n === 7);
  const first = await world.gate();
  assert.equal(first.outcome.outcome, 'timeout', 'the first check ran past its bound at its second bisect step');

  world.land();
  world.slowAt(n => n === 6);
  const second = await world.gate();
  assert.deepEqual([second.outcome.outcome, second.outcome.resumed], ['timeout', 'bisect steps'], 'the second check, on newer main, resumed the bisect and timed out at its next step');

  world.land();
  const third = await world.gate();
  assert.deepEqual([third.outcome.outcome, world.reverts], ['reverted', ['GY-7']], 'the third check, on newer main again, finished the bisect and reverted the culprit');
  const judged = [...first.ran.slice(0, -1), ...second.ran.slice(0, -1), ...third.ran];
  assert.equal(new Set(judged).size, judged.length, `no case ran twice on a commit across the three checks: ${judged.join(', ')}`);
  assert.equal(judged.filter(entry => entry === '1 e2e:journey').length, 1, 'the verified commit was probed once');
  assert.match(gateSummary(world.record())!.lastOutcome!.reason ?? '', /reused bisect steps from the previous check/, 'master status names what the check reused');
  assert.equal(world.record().kept, undefined, 'the revert ends the kept steps');
});

test('integration:batch-gate-revert-fallback — a case a batch landing added is searched from that landing, since earlier prefixes lack it, and when the culprit\'s revert does not apply the gate reverts the landing that added the case instead of holding, and master status says so (GY-3409)', async () => {
  const verified = sha(1), batch = [landing(2), landing(3), landing(4)];
  // GY-3 adds case-3; GY-4 breaks it. The trial fails a case a commit does not hold, so sha(2) fails it too; the verified tip still passes.
  const { ports, reverted } = gatePorts(batch, (commit, check) => check === 'e2e:case-3' && commit !== verified && commit !== sha(3));
  ports.catalog = async commit => [sha(3), sha(4)].includes(commit) ? ['case-3'] : [];
  const revert = ports.revert;
  ports.revert = async (culprit, gated, check) => culprit.item.key === 'GY-4'
    ? { held: `the revert of GY-4's merge ${culprit.sha.slice(0, 12)} does not apply cleanly` }
    : revert(culprit, gated, check);
  const record = bootstrapGate(repository, verified);
  const outcome = await runGate(ports, record);
  assert.equal(outcome.outcome, 'reverted', JSON.stringify(outcome));
  assert.deepEqual(reverted, ['GY-3'], 'GY-2, before the case existed, is never blamed; GY-3, which added it, is reverted when GY-4\'s revert does not apply');
  assert.equal(record.held, null, 'no hold');
  const reason = gateSummary(record)!.lastOutcome!.reason!;
  assert.match(reason, /^reverted GY-3 for failing e2e:case-3 \(the revert of GY-4's merge .* does not apply cleanly; reverted GY-3, which added e2e:case-3, instead\)$/);
});

test('integration:main-batch-gate-failures — on real git, the culprit\'s merge is reverted on main through the revert-and-reland path and its re-land filed, the other merges stay', async () => {
  const { coordinator, verified, tip, merges, work } = await fixture('batch-gate-revert', 'GY-2');
  const loop = reads(coordinator);
  const { batchGatePorts } = await import('../src/daemon/cycle-batch-gate.js');
  const ports = batchGatePorts({ ...loop.value, git: loop.value.git! }, work);
  const record = bootstrapGate(repository, verified);
  const outcome = await runGate(ports, record);
  assert.equal(outcome.outcome, 'reverted');
  assert.equal(outcome.outcome === 'reverted' && outcome.culprit, 'GY-2');
  const main = git(coordinator, 'rev-parse', 'origin/main');
  assert.notEqual(main, tip);
  assert.match(git(coordinator, 'log', '-1', '--format=%s', main), /^Revert "Merge GY-2/);
  assert.deepEqual(git(coordinator, 'ls-tree', '--name-only', main, 'src/').split('\n').sort(), ['src/f1.ts', 'src/f3.ts'], 'only the culprit came back out');
  assert.ok(loop.filed.some(entry => entry.key === `gate-reland:${merges[1]}` && /^Re-land GY-2/.test(entry.title)), 'the re-land is filed');
  // The recut verifies the batch without the culprit.
  assert.equal((await runGate(ports, record)).outcome, 'verified');
  assert.equal(record.verified, main);
});

test('integration:gate-skips-known-flaky — when the only failing batch check has an open flaky-check item, the gate reverts nothing, records the failure on that item and verifies the batch on its other checks; a failing check with no open flaky item still bisects and reverts (GY-3431)', async () => {
  const { batchGatePorts } = await import('../src/daemon/cycle-batch-gate.js');
  const flakyItem = (stage: string) => ({ ...item('GY-50', ['unit:case-2-pinned']), title: 'Flaky check on main: e2e:case-2', stage }) as unknown as Work;
  // GY-2 fails e2e:case-2 on every run, and e2e:case-2 has an open flaky-check item.
  const open = await fixture('gate-known-flaky', 'GY-2');
  const loop = reads(open.coordinator);
  const record = bootstrapGate(repository, open.verified);
  const outcome = await runGate(batchGatePorts({ ...loop.value, git: loop.value.git! }, [...open.work, flakyItem('backlog')]), record);
  assert.equal(outcome.outcome, 'verified', 'the batch is kept');
  assert.equal(record.verified, open.tip);
  assert.equal(git(open.coordinator, 'rev-parse', 'origin/main'), open.tip, 'nothing is reverted');
  assert.deepEqual(record.merges.map(merge => merge.reverted), [false, false, false]);
  assert.equal(loop.trials.filter(trial => trial.commit !== open.tip).length, 0, 'no bisection runs');
  assert.deepEqual(loop.trials[0]!.proofs.sort(), ['e2e:case-1', 'e2e:case-2', 'e2e:case-3', 'e2e:create-work-item', 'e2e:mainworks-feature-map', 'e2e:smoke'], 'the batch is verified on its other checks');
  assert.deepEqual(record.flaky?.['GY-50']?.map(failure => [failure.check, failure.tip]), [['e2e:case-2', open.tip]], 'the failure is recorded on the flaky item');
  assert.equal(record.lastOutcome?.reason, 'kept the batch: e2e:case-2 failed and has the open flaky item GY-50');
  assert.deepEqual(gateSummary(record)!.knownFlaky.map(flaky => [flaky.item, flaky.check, flaky.failures]), [['GY-50', 'e2e:case-2', 1]], 'master status names the flaky item');

  // A closed flaky item exempts nothing: the failure bisects and reverts its culprit as before.
  const closed = await fixture('gate-closed-flaky', 'GY-2');
  const strict = reads(closed.coordinator);
  const reverted = await runGate(batchGatePorts({ ...strict.value, git: strict.value.git! }, [...closed.work, flakyItem('done')]), bootstrapGate(repository, closed.verified));
  assert.equal(reverted.outcome, 'reverted');
  assert.equal(reverted.outcome === 'reverted' && reverted.culprit, 'GY-2');
});

test('integration:batch-gate-diagnostics-and-revert-rate — the scheduled full suite and catalog against the verified commit file items and never block; master status shows the revert rate over the last 20 merges and above 1 in 5 wakes the master', async () => {
  const verified = sha(1);
  const record: GateRecord = bootstrapGate(repository, verified);
  let clock = Date.parse('2026-11-05T00:00:00Z');
  const filed: string[] = [], diagnosed: string[] = [];
  const ports = { now: () => clock, file: async (input: { key: string }) => { filed.push(input.key); }, diagnose: async (commit: string) => { diagnosed.push(commit); return { failed: ['test:tests/slow.test.ts', 'e2e:board'], catalogMs: 20 * 60_000 }; } };
  assert.deepEqual(await runDiagnostics(ports, record), ['test:tests/slow.test.ts', 'e2e:board']);
  assert.deepEqual(diagnosed, [verified], 'the diagnostics run against the latest verified commit');
  assert.deepEqual(filed, ['diagnostic:test:tests/slow.test.ts', 'diagnostic:e2e:board'], 'each failure files an item');
  assert.equal(record.verified, verified); assert.equal(record.held, null); assert.equal(record.catalogMs, 20 * 60_000, 'the catalog\'s measured time');
  clock += 60 * 60_000;
  assert.equal(await runDiagnostics(ports, record), null, 'not due again within the day');
  clock += 24 * 60 * 60_000;
  assert.ok(await runDiagnostics(ports, record), 'due again a day later');
  // A diagnostic failure never blocks the gate: the next batch is verified on its own checks.
  const batch = [landing(2)];
  const { ports: gate } = gatePorts(batch, () => false);
  assert.equal((await runGate(gate, record)).outcome, 'verified');

  // The revert rate reads the last 20 merges; above 1 in 5 wakes the master.
  const merges = (reverted: number) => Array.from({ length: 25 }, (_, index) => ({ sha: sha(index % 9), item: `GY-${index}`, reverted: index >= 25 - reverted }));
  assert.deepEqual(revertRate({ merges: merges(4) }), { reverted: 4, merges: 20, rate: 0.2 });
  assert.deepEqual(gateCauses({ ...record, merges: merges(4) }), [], '4 in 20 is not above 1 in 5');
  const high = { ...record, merges: merges(5) };
  assert.deepEqual(gateCauses(high).map(cause => cause.key), ['revert-rate']);
  assert.match(gateCauses(high)[0]!.detail, /5\/20/);
  assert.equal(gateSummary(high)!.revertRate, '5/20', 'master status shows the revert rate');
});

test('unit:batch-gate-own-deadline — a gate run is bounded by its own 45-minute limit, not the 20-minute merge-trial deadline: a 25-minute run records its verdict, only a run past 45 minutes is a timeout, and the trial it runs carries the gate\'s remaining time', async () => {
  const { trialTimeoutMinutes } = await import('../src/master/merge-writer-settings.js');
  const { mergeWriterReads } = await import('../src/daemon/cycle-merge-writer.js');
  const { batchGatePorts } = await import('../src/daemon/cycle-batch-gate.js');
  const verified = sha(1), batch = [landing(2), landing(3)], tip = sha(3);
  assert.ok(gateLimitMs === 45 * 60_000 && gateLimitMs > trialTimeoutMinutes * 60_000);

  // A run needing 25 minutes completes and records its verdict; the run was handed the gate's own time left.
  {
    const { ports } = gatePorts(batch, () => false);
    let clock = 0;
    const limits: number[] = [];
    ports.now = () => clock;
    ports.run = async (_commit, _checks, _files, timeoutMs) => { limits.push(timeoutMs); clock += 25 * 60_000; return []; };
    const record = bootstrapGate(repository, verified);
    assert.equal((await runGate(ports, record)).outcome, 'verified');
    assert.equal(record.verified, tip);
    assert.deepEqual(limits, [gateLimitMs], 'the trial gets the gate\'s 45 minutes left, never a multiple (GY-3444, GY-3509)');
  }
  // Only a run past 45 minutes counts as a gate timeout.
  {
    const { ports } = gatePorts(batch, () => false);
    let clock = 0;
    ports.now = () => clock;
    ports.run = async () => { clock += gateLimitMs + 1; return []; };
    const record = bootstrapGate(repository, verified);
    assert.equal((await runGate(ports, record)).outcome, 'timeout');
    assert.equal(record.attempt.timeouts, 1);
  }
  // The gate's trial port passes that bound down to the trial, which otherwise keeps the merge-trial deadline.
  {
    const seen: (number | undefined)[] = [];
    const base = mergeWriterReadsFixture({ git: async () => '', trial: async (...args) => { seen.push(args[9]); return { build: 'pass', tests: { passed: 0, failed: [], files: 0 }, e2e: [] } as unknown as MergeTrialRun; } });
    await batchGatePorts(base, []).run(tip, ['build', 'affected'], ['src/a.ts'], 30 * 60_000);
    assert.deepEqual(seen, [30 * 60_000]);
    const timeouts: number[] = [];
    const writer = mergeWriterReads({ baseBranch: 'main', run: {}, repository } as never, '/unused', async () => '', { base: '/unused', record: async () => undefined,
      trial: async input => { timeouts.push(input.timeoutMs); return {} as never; } });
    const gateItem = { key: 'batch-gate', criteria: [] } as unknown as Work;
    await writer.trial(tip, [], gateItem, undefined, undefined, undefined, undefined, undefined, undefined, gateLimitMs);
    await writer.trial(tip, [], gateItem);
    assert.deepEqual(timeouts, [gateLimitMs, trialTimeoutMinutes * 60_000]);
  }
});

test('unit:batch-gate-catalog-by-measured-time — the gate\'s verdict waits only for the build, the bound cases and gate.core (smoke among them), whatever the catalog measured; the full catalog runs as the daily diagnostic and the post-verify sweep, which adds the tests the change affects', async () => {
  const verified = sha(1), batch = [landing(2), landing(3)];
  const catalog = ['create-work-item', 'smoke', 'case-2', 'case-3', 'other'];
  const blocking = ['build', 'e2e:case-2', 'e2e:case-3', 'e2e:create-work-item', 'e2e:smoke'];
  for (const catalogMs of [null, 60_000, 60 * 60_000]) {
    const { ports, runs } = gatePorts(batch, () => false);
    ports.catalog = async () => catalog;
    assert.equal((await runGate(ports, { ...bootstrapGate(repository, verified), catalogMs })).outcome, 'verified');
    assert.deepEqual(runs[0]!.checks, blocking, 'no affected tests and no whole catalog block the verdict');
  }

  const { batchGatePorts } = await import('../src/daemon/cycle-batch-gate.js');
  const seen: { proofs: string[]; files: string[] }[] = [];
  const base = mergeWriterReadsFixture({ git: async args => args[0] === 'ls-tree' ? catalog.map(id => `${id}.json`).join('\n') : args[0] === 'diff' ? 'src/changed.ts\n' : '',
    trial: async (_commit, files, trialItem) => { seen.push({ proofs: trialItem.criteria.flatMap(criterion => criterion.proofs), files: [...files] }); return { build: 'pass', tests: { passed: 0, failed: [], files: 0 }, e2e: [] } as unknown as MergeTrialRun; } });
  await batchGatePorts(base, []).diagnose(verified);
  assert.deepEqual(seen[0]!.files, ['package.json'], 'the daily run selects every test');
  assert.deepEqual(seen.at(-1)!.proofs.sort(), catalog.map(id => `e2e:${id}`).sort(), 'the diagnostic runs the whole catalog');
  seen.length = 0;
  await batchGatePorts(base, []).diagnose(verified, sha(0));
  assert.deepEqual(seen[0]!.files, ['src/changed.ts'], 'the sweep runs the tests the verified change affects');
  assert.deepEqual(seen.at(-1)!.proofs.sort(), catalog.map(id => `e2e:${id}`).sort(), 'and the whole catalog');
});

test('unit:batch-gate-outcome-visible — every settled run is the record\'s lastOutcome with its tip, outcome, reason or failing check and end time, the run in flight names its current step, and each outcome is one journal line (GY-3141)', async () => {
  const verified = sha(1), batch = [landing(2), landing(3)], tip = sha(3);
  const at = '2026-11-05T10:00:00.000Z';

  // A passing run records a plain verified outcome with no reason.
  {
    const { ports } = gatePorts(batch, () => false, { clock: Date.parse(at) });
    const record = bootstrapGate(repository, verified);
    assert.equal((await runGate(ports, record)).outcome, 'verified');
    const { cases, ...outcome } = record.lastOutcome!;
    assert.deepEqual(outcome, { tip, outcome: 'verified', reason: null, finishedAt: at });
    // GY-3278: each gated E2E case's result stays on the outcome, for the Tests page's Main column.
    assert.deepEqual(cases, { 'case-2': 'pass', 'case-3': 'pass', 'create-work-item': 'pass', smoke: 'pass' });
  }
  // A reverted run names its failing check and the culprit it reverted.
  {
    const { ports } = gatePorts(batch, (commit, check) => check === 'e2e:case-3' && commit !== verified && commit !== sha(2), { clock: Date.parse(at) });
    const record = bootstrapGate(repository, verified);
    await runGate(ports, record);
    assert.deepEqual([record.lastOutcome!.outcome, record.lastOutcome!.reason], ['reverted', 'reverted GY-3 for failing e2e:case-3']);
    assert.equal(record.lastOutcome!.cases!['case-3'], 'fail', 'a case failing its re-run reads failed on main');
    assert.equal(record.lastOutcome!.cases!['case-2'], 'pass');
    assert.ok(Date.parse(record.lastOutcome!.finishedAt!) > 0, 'the end time is recorded');
  }
  // A timeout names the limit, and a second timeout is a timeout again, never a hold (GY-3444).
  {
    const { ports } = gatePorts(batch, () => false, { slow: true });
    const record = bootstrapGate(repository, verified);
    await runGate(ports, record);
    assert.deepEqual([record.lastOutcome!.outcome, record.lastOutcome!.reason], ['timeout', 'past 45 minutes']);
    await runGate(ports, record);
    assert.deepEqual([record.lastOutcome!.outcome, record.lastOutcome!.reason], ['timeout', 'past 45 minutes']);
    // master status shows the last outcome with its tip cut to the summary's 12 characters.
    assert.equal(gateSummary(record)!.lastOutcome!.tip, tip.slice(0, 12));
    assert.equal(gateSummary(record)!.lastOutcome!.reason, record.lastOutcome!.reason);
  }
  // A run that throws records an error outcome with the message, and settles its batch (GY-3567).
  {
    const { ports } = gatePorts(batch, () => false, { clock: Date.parse(at) });
    ports.run = async () => { throw new Error('the trial container is gone'); };
    const record = bootstrapGate(repository, verified);
    await assert.rejects(runGate(ports, record), /the trial container is gone/);
    assert.deepEqual([record.lastOutcome!.tip, record.lastOutcome!.outcome, record.lastOutcome!.reason, record.lastOutcome!.finishedAt], [tip, 'error', 'the trial container is gone', at]);
    assert.equal(record.inFlight, null, 'the thrown gate settles its batch');
  }

  // End to end on real git: the run in flight names its current step, and the settled outcome is one journal line.
  {
    const { coordinator, verified: realVerified, tip: realTip, work } = await fixture('batch-gate-outcome');
    await mkdir(join(coordinator, '.mainworks'), { recursive: true });
    await writeFile(deployRecordPath(coordinator), JSON.stringify({ tip: realVerified, failed: null, reason: null, at: new Date().toISOString(), repository }));
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const loop = reads(coordinator, { gate: { root: coordinator, repository }, hold });
    // The tip's own trial starting is the signal that the step label before it has landed on disk (the gate awaits that write before it runs).
    let reached!: () => void;
    const entered = new Promise<void>(resolve => { reached = resolve; });
    const realTrial = loop.value.trial!;
    loop.value.trial = async (commit: string, files: readonly string[], trialItem: any) => { if (commit === realTip) reached(); await hold; return realTrial(commit, files, trialItem); };
    const lines: string[] = [];
    const first = await batchGateStep(cycleWith(loop.value, work, undefined, line => lines.push(line)));
    await entered;
    // While the whole batch's run is in flight, the record and master status name the current step.
    const mid = readGateRecord(gateRecordPath(coordinator))!;
    assert.equal(mid.inFlight!.tip, realTip);
    assert.match(mid.inFlight!.step!, /^running \d+ check\(s\) on \w{12}$/);
    assert.equal(gateSummary(mid)!.inFlight!.step, mid.inFlight!.step);
    release();
    await first!.gate;
    await first!.diagnostics;
    const done = readGateRecord(gateRecordPath(coordinator))!;
    assert.equal(done.lastOutcome!.outcome, 'verified');
    assert.equal(done.lastOutcome!.tip, realTip);
    assert.ok(Date.parse(done.lastOutcome!.finishedAt!) > 0);
    const outcomeLines = lines.filter(line => line.includes('Batch gate on'));
    assert.equal(outcomeLines.length, 1, 'one journal line names the outcome');
    assert.match(outcomeLines[0]!, new RegExp(`^\\[mainworks-master\\] cycle \\d+ merge done: Batch gate on ${realTip.slice(0, 12)}: verified$`));
  }

  // A failing run end to end: the error outcome reaches the record on disk and the journal in one line.
  {
    const { coordinator, verified: realVerified, tip: realTip, work } = await fixture('batch-gate-error');
    await mkdir(join(coordinator, '.mainworks'), { recursive: true });
    await writeFile(deployRecordPath(coordinator), JSON.stringify({ tip: realVerified, failed: null, reason: null, at: new Date().toISOString(), repository }));
    const loop = reads(coordinator, { gate: { root: coordinator, repository } });
    const realTrial = loop.value.trial!;
    loop.value.trial = async (commit, files, trialItem) => {
      if (commit !== realVerified) throw new Error('the trial container is gone');
      return realTrial(commit, files, trialItem);
    };
    const lines: string[] = [];
    const gate = await batchGateStep(cycleWith(loop.value, work, undefined, line => lines.push(line)));
    await gate!.gate;
    await gate!.diagnostics;
    const record = readGateRecord(gateRecordPath(coordinator))!;
    assert.deepEqual([record.lastOutcome!.tip, record.lastOutcome!.outcome], [realTip, 'error']);
    assert.match(record.lastOutcome!.reason!, /the trial container is gone/);
    assert.equal(record.inFlight, null, 'the failed run settles its batch, so the next cycle runs afresh');
    assert.ok(lines.some(line => line.includes('The batch gate failed and runs again next cycle') && line.includes('the trial container is gone')), 'the journal names the error outcome');
  }
});

test('unit:verified-batch-release-note — a verified batch appends a release note of its items with their summaries and bound cases, the reverted listed apart, the latest 20 kept', async () => {
  const { coordinator, verified, tip, work } = await fixture('batch-gate-release-note', 'GY-2');
  await mkdir(join(coordinator, '.mainworks'), { recursive: true });
  await writeFile(deployRecordPath(coordinator), JSON.stringify({ tip: verified, failed: null, reason: null, at: new Date().toISOString(), repository }));
  work[0]!.summary = 'GY-1 summary';
  work[0]!.description = 'First sentence. Second sentence.';
  work[2]!.criteria = [{ id: 'AC-1', text: 'works', proofs: ['unit:y'] }] as Work['criteria'];
  const loop = reads(coordinator, { gate: { root: coordinator, repository }, failing: commit => (commit === tip ? ['e2e:case-2'] : []) });
  const first = await batchGateStep(cycleWith(loop.value, work));
  await first!.gate; await first!.diagnostics;
  assert.equal(readGateRecord(gateRecordPath(coordinator))!.lastOutcome?.outcome, 'reverted');
  await (await batchGateStep(cycleWith(loop.value, work)))!.gate; // the recut batch verifies
  const notes = readReleaseNotes(releaseNotesPath(coordinator));
  const note = notes.at(-1)!;
  assert.equal(note.commit, readGateRecord(gateRecordPath(coordinator))!.verified);
  assert.ok(note.reverted.some(entry => entry.key === 'GY-2'));
  assert.equal(note.items.find(entry => entry.key === 'GY-1')?.summary, 'GY-1 summary');
  assert.deepEqual(note.items.find(entry => entry.key === 'GY-1')?.cases, ['e2e:case-1']);
  assert.equal(releaseNote('c', 'now', [{ sha: 'a', item: work[0]! }], new Set()).items.length, 1);
  assert.equal(releaseNote('c', 'now', [{ sha: 'a', item: { ...work[0]!, summary: '' } }], new Set()).items[0]!.summary, 'First sentence.');
  assert.equal(releaseNote('c', 'now', [{ sha: 'a', item: work[2]! }], new Set()).items[0]!.cases.length, 0);
  for (let n = 0; n < 25; n++) await appendReleaseNote(releaseNotesPath(coordinator), note);
  assert.equal(readReleaseNotes(releaseNotesPath(coordinator)).length, 20);
  assert.match(latestReleaseNote(releaseNotesPath(coordinator))!.items.join('\n'), /GY-3.*no E2E case/);
});

test('unit:batch-gate-filing-idempotent — a known red or diagnostic failure whose item is already filed — the same case under different wording, as a later tip makes — is reused and never re-filed; a refused or failed filing is a gate note and never aborts the verdict (GY-3147)', async () => {
  const verified = sha(1), batch = [landing(2)];
  const refused = () => new RefusedResponse('Mainworks refused work (409): Idempotency key reused with different input', 409, { error: 'Idempotency key reused with different input' });

  // The gate: a known red filed on one batch, then the same case on the next batch — its filing would name the new tip, so its wording differs.
  {
    const world = gatePorts(batch, (_, check) => check === 'e2e:smoke');
    const filings: string[] = [];
    world.ports.file = async input => { filings.push(input.key); return { item: `GY-${100 + filings.length}` }; };
    const record = bootstrapGate(repository, verified);
    assert.equal((await runGate(world.ports, record)).outcome, 'verified', 'the first batch files its known red');
    assert.deepEqual(filings, ['known-red:e2e:smoke']);
    const next = [landing(3)];
    world.ports.landings = async () => next;
    world.ports.fetch = async () => next[0]!.sha;
    assert.equal((await runGate(world.ports, record)).outcome, 'verified');
    assert.equal(filings.length, 1, 'the case already has its item: reused, never re-filed');
    assert.equal(record.filed!['known-red:e2e:smoke']!.item, 'GY-101', 'the binding names the filed item');
  }
  // A filing the control plane refuses — its key was filed before with different input — is already filed: the verdict stands.
  {
    const world = gatePorts(batch, (_, check) => check === 'e2e:smoke');
    world.ports.file = async () => { throw refused(); };
    const record = bootstrapGate(repository, verified);
    assert.equal((await runGate(world.ports, record)).outcome, 'verified');
    assert.equal(record.lastOutcome!.outcome, 'verified', 'the run records its verdict');
    assert.equal(record.filed!['known-red:e2e:smoke']!.item, null, 'the refused key is treated as already filed');
    assert.deepEqual(record.notes, [], 'a refused key is already filed, not a failure');
  }
  // A filing that fails outright never aborts the run: it is a gate note, and the verdict stands.
  {
    const world = gatePorts(batch, (_, check) => check === 'e2e:smoke');
    world.ports.file = async () => { throw new Error('the control plane is unreachable'); };
    const record = bootstrapGate(repository, verified);
    assert.equal((await runGate(world.ports, record)).outcome, 'verified');
    assert.deepEqual(record.notes, ['known-red:e2e:smoke: the control plane is unreachable']);
    assert.deepEqual(record.filed, {}, 'nothing was filed: the next run tries again');
    assert.ok(gateSummary(record)!.notes.includes('known-red:e2e:smoke: the control plane is unreachable'), 'master status shows the note');
  }
  // The diagnostics file idempotently too: each case is filed once and reused a day later.
  {
    const record = bootstrapGate(repository, verified);
    let clock = Date.parse('2026-11-05T00:00:00Z');
    const diagnose = { failed: ['test:tests/slow.test.ts', 'e2e:board'], catalogMs: 20 * 60_000 };
    const filings: string[] = [];
    const ports = { now: () => clock, file: async (input: { key: string }) => { filings.push(input.key); return { item: `GY-${100 + filings.length}` }; }, diagnose: async () => diagnose };
    assert.deepEqual(await runDiagnostics(ports, record), diagnose.failed);
    clock += diagnosticsIntervalMs;
    assert.deepEqual(await runDiagnostics(ports, record), diagnose.failed, 'due again a day later');
    assert.equal(filings.length, 2, 'each case is filed once, then reused');
    assert.deepEqual(Object.keys(record.filed!), ['diagnostic:test:tests/slow.test.ts', 'diagnostic:e2e:board']);
  }
  // A refused diagnostic filing is already filed, and a failed one is a note: neither aborts the run's own records.
  {
    let clock = Date.parse('2026-11-05T00:00:00Z');
    const diagnose = { failed: ['e2e:board'], catalogMs: 5 * 60_000 };
    const refusedRecord = bootstrapGate(repository, verified);
    assert.deepEqual(await runDiagnostics({ now: () => clock, file: async () => { throw refused(); }, diagnose: async () => diagnose }, refusedRecord), diagnose.failed);
    assert.equal(refusedRecord.filed!['diagnostic:e2e:board']!.item, null);
    assert.equal(refusedRecord.diagnosticsAt, new Date(clock).toISOString(), 'the run still records its verdict');
    const down = bootstrapGate(repository, verified);
    assert.deepEqual(await runDiagnostics({ now: () => clock, file: async () => { throw new Error('the control plane is down'); }, diagnose: async () => diagnose }, down), diagnose.failed);
    assert.deepEqual(down.notes, ['diagnostic:e2e:board: the control plane is down']);
    assert.deepEqual(down.filed, {});
    assert.equal(down.catalogMs, diagnose.catalogMs, 'the run still records its own fields');
  }
});

test('unit:gate-catalog-known-red — a catalog-only e2e case (not smoke, not gate.core, not bound by a batch item) is no gate check, while gate.core and bound cases red on the verified tip are base breaks (GY-5071) and tip-only fails still blame their culprit; smoke is judged by its failing step against the verified commit (GY-3147, GY-4900)', async () => {
  const verified = sha(1), batch = [landing(2), landing(3)];
  const catalog = ['create-work-item', 'smoke', 'case-2', 'case-3', 'other'];
  // 'other' is catalog-only.
  const wholeWorld = (fails: (commit: string, check: string, call: number) => boolean) => {
    const world = gatePorts(batch, fails);
    world.ports.catalog = async () => catalog;
    return world;
  };
  const measured = () => ({ ...bootstrapGate(repository, verified), catalogMs: 60_000 });

  // A catalog-only case never runs in the gate: red on every commit, the batch verifies and the post-verify sweep files it.
  {
    const world = wholeWorld((_, check) => check === 'e2e:other');
    assert.equal((await runGate(world.ports, measured())).outcome, 'verified');
    assert.ok(!world.runs.some(entry => entry.checks.includes('e2e:other')), 'the catalog-only case is not a gate check');
    assert.deepEqual(world.filed, []);
  }
  // GY-5071: gate.core and bound cases red on every commit are base breaks — probed, filed once, batch verifies.
  for (const check of ['e2e:create-work-item', 'e2e:case-3']) {
    const world = wholeWorld((_, failing) => failing === check);
    assert.equal((await runGate(world.ports, measured())).outcome, 'verified', `${check} red on the verified tip is a base break`);
    assert.ok(world.runs.some(entry => entry.commit === verified && entry.checks.includes(check)), `${check} is probed on the verified commit`);
    assert.deepEqual(world.filed, [`known-red:${check}`]);
    assert.deepEqual(world.reverted, []);
  }
  // Tip-only core/bound fails still blame their culprit.
  for (const check of ['e2e:create-work-item', 'e2e:case-3']) {
    const world = wholeWorld((commit, failing) => failing === check && commit !== verified);
    assert.equal((await runGate(world.ports, measured())).outcome, 'reverted', `${check} tip-only still blames its culprit`);
    assert.deepEqual(world.reverted, ['GY-2']);
  }
  // GY-4900: smoke is judged against the verified commit. Red on every commit, it is a filed known red and reverts nothing; red on the batch alone, it blames its culprit.
  for (const [redOnVerified, outcome] of [[true, 'verified'], [false, 'reverted']] as const) {
    const world = wholeWorld((commit, failing) => failing === 'e2e:smoke' && (redOnVerified || commit !== verified));
    assert.equal((await runGate(world.ports, measured())).outcome, outcome, `smoke red on every commit is ${outcome}`);
    assert.ok(world.runs.some(entry => entry.commit === verified && entry.checks.join() === 'e2e:smoke'), 'smoke is probed on the verified commit before any culprit search');
    assert.deepEqual(world.filed, outcome === 'verified' ? ['known-red:e2e:smoke'] : [], 'a step red on the verified commit is filed once; a smoke the batch broke files nothing');
    assert.deepEqual(world.reverted, outcome === 'reverted' ? ['GY-2'] : [], 'a smoke the batch broke blames its culprit; a step already red reverts nothing');
  }
});

test('unit:gate-results-saved-before-filing — every check result is on the gate record before anything is filed — the run and re-run steps, and each probe verdict, for a flake and a known-red smoke — so a filing failure or crash cannot lose them; a ports.file failure is logged as a note and the run still reaches its verdict (GY-3147)', async () => {
  const verified = sha(1), batch = [landing(2)];
  // The flake passes its re-run; smoke fails on every commit.
  const record = bootstrapGate(repository, verified);
  const world = gatePorts(batch, (_commit, check, call) => (check === 'e2e:case-2' && call === 0) || check === 'e2e:smoke');
  const file = gateRecordPath(await temporaryDirectory('gate-results-before-filing'));
  world.ports.checkpoint = async () => { await writeGateRecord(file, record); };
  const filed: string[] = [];
  world.ports.file = async input => {
    const onDisk = readGateRecord(file)!;
    if (input.key === 'flake:e2e:case-2')
      assert.ok(Object.entries(onDisk.inFlight?.results ?? {}).some(([step, failed]) => step.includes('e2e:case-2') && !failed.includes('e2e:case-2')),
        'the re-run the flake passed is saved before the flake is filed');
    else assert.equal(onDisk.results[verified]?.[input.key.slice('known-red:'.length)], true, `the probe verdict for ${input.key.slice('known-red:'.length)} is saved before it is filed`);
    filed.push(input.key);
    return { item: `GY-${100 + filed.length}` };
  };
  assert.equal((await runGate(world.ports, record)).outcome, 'verified');
  assert.deepEqual(filed, ['flake:e2e:case-2', 'known-red:e2e:smoke'], 'two filings, each after its result was saved');

  // A filing that fails outright is logged as a note and loses nothing: the verdict stands and the results are already on disk.
  {
    const record2 = bootstrapGate(repository, verified);
    const world2 = gatePorts(batch, (_, check) => check === 'e2e:smoke');
    const file2 = gateRecordPath(await temporaryDirectory('gate-results-before-filing-2'));
    world2.ports.checkpoint = async () => { await writeGateRecord(file2, record2); };
    world2.ports.file = async () => { throw new Error('the control plane is unreachable'); };
    assert.equal((await runGate(world2.ports, record2)).outcome, 'verified', 'the run continues to its verdict');
    assert.deepEqual(record2.notes, ['known-red:e2e:smoke: the control plane is unreachable'], 'the failure is logged');
    assert.equal(readGateRecord(file2)!.results[verified]!['e2e:smoke'], true, 'the probe verdict was saved before the filing failed, so the crash lost nothing');
  }
});

test('e2e:diagnostic-failure-details — a scheduled diagnostic through batchGatePorts files the proof, the exact tested commit and the trial\'s failing step; the gate record keeps the latest details across a reload, a repeated failure keeps its item and shows its newer commit and step in master status, and a record without details still reads (GY-3264)', async () => {
  const { batchGatePorts } = await import('../src/daemon/cycle-batch-gate.js');
  const steps: Record<string, string> = { 'e2e:hard-math-smoke': 'step 2 solve the fixture: expected 42, received 41' };
  const filed: { key: string; description: string }[] = [];
  const base = mergeWriterReadsFixture({
    git: async args => args[0] === 'ls-tree' ? 'hard-math-smoke.json\nsmoke.json\nother.json' : '',
    trial: async (_commit, _files, trialItem) => {
      const proofs = trialItem.criteria.flatMap(criterion => criterion.proofs);
      return mergeTrialRunFixture({ e2e: proofs.map(proof => proof === 'e2e:smoke' ? { proof, case: 'smoke', executed: 1, failed: 0 } : { proof, case: proof.slice(4), executed: 1, failed: 1, ...(steps[proof] ? { failingStep: steps[proof] } : {}) }) } as unknown as MergeTrialRun);
    },
    createWork: async (input, key) => { filed.push({ key, description: input.description }); return { key: `GY-${3262 + filed.length}` }; } });
  let clock = Date.parse('2026-11-10T00:00:00Z');
  const ports = { ...batchGatePorts(base, []), now: () => clock };
  const file = gateRecordPath(await temporaryDirectory('diagnostic-details'));

  // The first run files each failure with its proof, the exact commit and the trial's own failing step; none is invented.
  const first = sha(1);
  await writeGateRecord(file, bootstrapGate(repository, first));
  const record = readGateRecord(file)!;
  assert.deepEqual((await runDiagnostics(ports, record))!.sort(), ['e2e:hard-math-smoke', 'e2e:other']);
  const hardMath = filed.find(entry => entry.key === 'diagnostic:e2e:hard-math-smoke')!;
  assert.match(hardMath.description, new RegExp(`verified commit ${first} failed e2e:hard-math-smoke: step 2 solve the fixture: expected 42, received 41\\.`));
  assert.match(filed.find(entry => entry.key === 'diagnostic:e2e:other')!.description, new RegExp(`${first} failed e2e:other\\. It never blocks`), 'no detail, no invented cause');
  await writeGateRecord(file, record);
  assert.deepEqual(readGateRecord(file)!.diagnosticFailures!['e2e:hard-math-smoke'], { commit: first, detail: steps['e2e:hard-math-smoke'], at: new Date(clock).toISOString() });
  assert.equal(readGateRecord(file)!.diagnosticFailures!['e2e:other']!.detail, null);

  // A day later the same case fails on a newer commit with a newer step: its item is reused, and the newer detail survives a reload.
  clock += diagnosticsIntervalMs;
  const second = sha(2);
  steps['e2e:hard-math-smoke'] = 'step 3 check the answer: the run timed out after 600 seconds';
  const reloaded = readGateRecord(file)!;
  reloaded.verified = second;
  await runDiagnostics(ports, reloaded);
  assert.equal(filed.length, 2, 'an already-filed key files no duplicate');
  await writeGateRecord(file, reloaded);
  const status = gateSummary(readGateRecord(file))!.diagnosticFailures.find(failure => failure.check === 'e2e:hard-math-smoke');
  assert.deepEqual(status, { check: 'e2e:hard-math-smoke', commit: second, detail: steps['e2e:hard-math-smoke'], at: new Date(clock).toISOString(), item: 'GY-3263' },
    'master status batchGate names the newer commit, its failing step and the existing item');

  // A record an older loop wrote, with no details, still reads.
  const older = bootstrapGate(repository, first);
  delete older.diagnosticFailures;
  await writeGateRecord(file, older);
  assert.deepEqual(gateSummary(readGateRecord(file))!.diagnosticFailures, []);
});

// GY-5594: a failing test, its -pinned and -pinned-pinned copies and its e2e case are one item, whichever of them the Lead
// or a Builder meets first; master status links each check to it, and a repeat run after a reload files nothing new.
test('e2e:diagnostic-failure-details — a failing test, its -pinned and -pinned-pinned copies and its e2e case file one item naming all four; master status links each check to it, and a repeat after a reload files nothing new (GY-5594)', async () => {
  const { batchGatePorts } = await import('../src/daemon/cycle-batch-gate.js');
  const files = ['tests/hard-math-smoke.test.ts', 'tests/hard-math-smoke-pinned.test.ts', 'tests/hard-math-smoke-pinned-pinned.test.ts'], checks = [...files.map(file => `test:${file}`), 'e2e:hard-math-smoke'];
  const filed: { key: string; title: string; description: string }[] = [];
  const base = mergeWriterReadsFixture({
    git: async args => args[0] === 'ls-tree' ? 'hard-math-smoke.json' : '',
    trial: async (_commit, tests, trialItem) => mergeTrialRunFixture({
      tests: { passed: 1, failed: tests.includes('package.json') ? files : tests, files: files.length + 1 }, failingCase: 'hard-math-smoke: expected 42, received 41',
      assertions: Object.fromEntries(files.map(file => [file, `${file}: expected 42, received 41`])),
      e2e: trialItem.criteria.flatMap(criterion => criterion.proofs).map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 1, failingStep: 'step 2 solve the fixture: expected 42, received 41' })),
    } as unknown as MergeTrialRun),
    createWork: async (input, key) => { filed.push({ key, title: input.title, description: input.description }); return { key: 'GY-5594' }; } });
  let clock = Date.parse('2026-11-10T00:00:00Z');
  const ports = { ...batchGatePorts(base, []), now: () => clock }, first = sha(1);
  const record = bootstrapGate(repository, first);
  assert.deepEqual((await runDiagnostics(ports, record))!.sort(), checks.sort(), 'the three files and the case fail their rerun');
  assert.equal(filed.length, 1, 'the four checks file one item, not one each');
  assert.equal(filed[0]!.key, 'diagnostic:test:hard-math-smoke');
  assert.equal(filed[0]!.title, 'Diagnostic failure on main: hard-math-smoke (4 checks)');
  for (const check of checks) assert.ok(filed[0]!.description.includes(check), `the item names ${check}`);
  const status = gateSummary(record)!.diagnosticFailures;
  for (const check of checks) assert.equal(status.find(failure => failure.check === check)!.item, 'GY-5594', `master status links ${check} to the one item`);

  // A day later, after the record went to disk and back, the same four fail: nothing is filed again.
  const file = gateRecordPath(await temporaryDirectory('diagnostic-copies'));
  await writeGateRecord(file, record);
  clock += diagnosticsIntervalMs;
  await runDiagnostics(ports, readGateRecord(file)!);
  assert.equal(filed.length, 1, 'nothing is filed twice');
});

test('unit:gate-flake-filing-names-failure — a gate case that fails, then passes its re-run, files a flaky item naming the failing step and the tail of its output, as the trial reported them', async () => {
  const { batchGatePorts } = await import('../src/daemon/cycle-batch-gate.js');
  const filed: { key: string; description: string }[] = [];
  let calls = 0;
  const base = mergeWriterReadsFixture({
    git: async () => '',
    trial: async (_commit, _files, trialItem) => mergeTrialRunFixture({ e2e: trialItem.criteria.flatMap(criterion => criterion.proofs).map(proof => calls++ === 0
      ? { proof, case: proof.slice(4), executed: 1, failed: 1, failingStep: 'step 14 sign-in reads compact open work: the command did not finish within 120 s', output: ['Running 15 tests', '✘ work-list.spec.ts:68:1 › Timeout 30000ms exceeded'] }
      : { proof, case: proof.slice(4), executed: 1, failed: 0 }) } as unknown as MergeTrialRun),
    createWork: async (input, key) => { filed.push({ key, description: input.description }); return { key: `GY-${5012 + filed.length}` }; } });
  const tip = sha(2);
  const ports = { ...batchGatePorts(base, []), now: () => 0, fetch: async () => tip, landings: async () => [], files: async () => [], core: async () => ['flaky-core'] };
  assert.equal((await runGate(ports, bootstrapGate(repository, sha(1)))).outcome, 'verified');
  const flake = filed.find(entry => entry.key === 'flake:e2e:flaky-core')!;
  assert.match(flake.description, /passed on its re-run\. Make it deterministic\. The failing run reported: step 14 sign-in reads compact open work: the command did not finish within 120 s\./);
  assert.match(flake.description, /The last lines of its output:\n\n```\nRunning 15 tests\n✘ work-list\.spec\.ts:68:1 › Timeout 30000ms exceeded\n```/);
});

// GY-5071: a pre-existing feature-map fault is a base break (verify + file); a new regression reverts.
test('integration:real-app-onboarding — a pre-existing feature-map fault verifies as a base break; a new regression reverts', async () => {
  const verified = sha(1), check = 'e2e:mainworks-feature-map';
  for (const alreadyBroken of [true, false]) {
    const { ports, reverted, filed } = gatePorts([landing(2)], (commit, name) => name === check && (alreadyBroken || commit !== verified));
    ports.core = async () => ['mainworks-feature-map'];
    const record = bootstrapGate(repository, verified);
    const result = await runGate(ports, record);
    if (alreadyBroken) {
      assert.equal(result.outcome, 'verified');
      assert.equal(record.verified, landing(2).sha);
      assert.deepEqual(reverted, []);
      assert.deepEqual(result.outcome === 'verified' && result.knownRed, [check]);
      assert.deepEqual(filed, [`known-red:${check}`]);
      assert.equal(record.held, null);
    } else {
      assert.equal(result.outcome, 'reverted');
      assert.equal(record.verified, verified);
      assert.deepEqual(reverted, ['GY-2']);
    }
  }
});
});

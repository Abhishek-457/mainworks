import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrapGate,gateRecordPath,readGateRecord,runGate,servedVerified,writeGateRecord } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import { gatePortsFixture } from './helpers/gate-world.js';
import { workFixture } from './helpers/work-fixture.js';
import { loadCase } from '../src/e2e/case.js';
import { deployRecordPath,readDeployRecord } from '../src/deploy-watch.js';
import { noRelease } from '../src/model/release.js';
import { plainStage } from '../src/model/plain-stage.js';
import { adminToken,cycleUntil,deployPass,git,pipelineWorld,repository,worldLoop,type World } from './helpers/pipeline-world.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4900: the shared smoke case runs once on the merged batch at the batch gate. The real loop over
// a real plane, remote and gate trials: an item binding e2e:smoke lands with no trial; the gate runs
// smoke on the batch, finds the item that broke it by re-running smoke on the batch's prefixes, and
// reverts that item only, filing its re-land; a step already failing on the verified commit reverts
// nothing and is filed once.

/** The fixture's smoke with two named steps, each of `broken` / `broken-2` failing one; the first logs the commit it runs on. */
const smokeCase = (log: string) => JSON.stringify({ id: 'smoke', title: 'The deploy smoke', target: 'any', required: false, steps: [
  { kind: 'command', name: 'smoke-health', run: `git rev-parse HEAD >> ${log}; test ! -e broken` },
  { kind: 'command', name: 'smoke-second', run: 'test ! -e broken-2' },
] });
const revertsOf = (world: World) => git(world.origin, 'log', '--format=%s', 'main').split('\n').filter(subject => subject.startsWith('Revert'));
const filed = (world: World, key: string) => world.filings.filter(entry => entry.key === key);

test('integration:smoke-runs-at-batch-gate — an approved head lands with no trial and leaves smoke to the gate, which runs it on the batch, bisects its prefixes and reverts only the item that broke it, filing a re-land that asks for smoke', { timeout: 280_000 }, async () => {
  const log = join(await temporaryDirectory('smoke-runs-at-batch-gate-log'), 'ran');
  const ranAt = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const world = await pipelineWorld('smoke-runs-at-batch-gate', { 'e2e/cases/smoke.json': smokeCase(log) });
  const gateFile = gateRecordPath(world.checkout), gate = () => readGateRecord(gateFile)!;
  try {
    // The rollout serves the base commit, which the daily diagnostics have already measured.
    await writeGateRecord(gateFile, { ...bootstrapGate(repository, world.base), diagnosticsAt: new Date().toISOString() });
    const clean = await world.submit('A clean change binding smoke', { 'clean.txt': 'clean\n' }, { proofs: ['e2e:smoke'] });
    const breaker = await world.submit('A change that breaks smoke', { broken: 'yes\n' }, { proofs: ['e2e:smoke'] });
    const loop = worldLoop(world, { gate: false });

    // AC-1: both land with no trial, so nothing runs smoke before the gate; a change that breaks smoke lands.
    await cycleUntil(loop, 'both changes land', async () => (await world.work()).filter(item => [clean.id, breaker.id].includes(item.id)).every(item => item.stage === 'done'));
    const landed = await world.work(), cleanItem = landed.find(item => item.id === clean.id)!, breakerItem = landed.find(item => item.id === breaker.id)!;
    assert.deepEqual(await ranAt(), [], 'nothing ran smoke before the gate');

    // AC-2: both are merged and wait for the gate; nothing serves them until it verifies a commit holding their merges.
    assert.equal(plainStage(cleanItem, Date.now(), noRelease, { serves: true, commit: world.base, check: null }), 'Merged, not live yet');
    assert.equal(servedVerified(gateFile, repository), world.base, 'the served commit is still the one before the batch');
    assert.equal(await deployPass(world), 'unchanged', 'the deploy watch serves nothing of the unverified batch');

    // AC-3: the gate runs smoke on the batch, again on the verified commit and on the batch's first prefix, and reverts only the breaker.
    const tipBeforeGate = world.main();
    loop.gating(true);
    await cycleUntil(loop, 'the gate reverts the change that broke smoke', () => gate().lastOutcome?.outcome === 'reverted');
    const record = gate();
    assert.equal(record.lastOutcome!.reason, `reverted ${breaker.key} for failing e2e:smoke (step 1 smoke-health)`);
    assert.deepEqual(record.merges.map(merge => [merge.item, merge.reverted]), [[breaker.key, true]], 'only the breaker is reverted; a landing is recorded as kept when its batch verifies');
    const ran = new Set(await ranAt()), landings = [cleanItem.mergeLedger!.mergeSha!, breakerItem.mergeLedger!.mergeSha!];
    assert.ok(ran.has(world.base), 'smoke ran on the verified commit to judge the failure against it');
    assert.ok(ran.has(world.main()) || landings.some(sha => ran.has(sha)), 'smoke ran on the batch tip');
    assert.ok(landings.some(sha => sha !== tipBeforeGate && ran.has(sha)), `smoke re-ran on a batch prefix: ${[...ran].join(', ')}`);
    assert.equal(revertsOf(world).length, 1, 'one revert lands on main');
    assert.throws(() => git(world.origin, 'cat-file', '-e', `${world.main()}:broken`), 'main no longer holds the breaker\'s change');
    assert.equal(git(world.origin, 'cat-file', '-e', `${world.main()}:clean.txt`), '', 'the clean landing stays');

    // The recut batch passes smoke, so a commit holding the clean change's merge is verified and served: its smoke criterion is met.
    const tip = world.main();
    await cycleUntil(loop, 'the recut batch verifies', () => gate().verified === tip);
    assert.equal(git(world.checkout, 'merge-base', '--is-ancestor', cleanItem.mergeLedger!.mergeSha!, gate().verified!), '', 'the verified commit contains the clean merge');
    assert.deepEqual(gate().merges.map(merge => [merge.item, merge.reverted]), [[breaker.key, true], [clean.key, false]], 'the clean landing is kept');
    assert.equal(await deployPass(world), 'deployed');
    assert.equal(readDeployRecord(deployRecordPath(world.checkout))?.tip, tip);

    // The revert files the re-land, which asks for smoke from its head.
    const reland = (await world.work()).find(item => item.title.startsWith(`Re-land ${breaker.key}`))!;
    assert.ok(reland, 'the revert filed the re-land');
    assert.ok(reland.criteria.some(criterion => criterion.proofs.includes('e2e:smoke') && /from this head/i.test(criterion.text)), 'the re-land asks for smoke from its head');
  } finally { await world.close(); }
});

test('integration:smoke-runs-at-batch-gate — a smoke step already failing on the verified commit reverts nothing and is filed once, and an open flaky item never keeps a batch whose smoke newly fails', { timeout: 280_000 }, async () => {
  const log = join(await temporaryDirectory('smoke-known-red-log'), 'ran');
  // The base commit already fails smoke's second step.
  const world = await pipelineWorld('smoke-known-red', { 'e2e/cases/smoke.json': smokeCase(log), 'broken-2': 'yes\n' });
  const gateFile = gateRecordPath(world.checkout), gate = () => readGateRecord(gateFile)!;
  try {
    await writeGateRecord(gateFile, { ...bootstrapGate(repository, world.base), diagnosticsAt: new Date().toISOString() });
    const flaky = await apiOk(world.url, adminToken, 'work', { key: 'flake:e2e:smoke',
      body: { title: 'Flaky check on main: e2e:smoke', why: 'w', simplest: 's', type: 'bug', criteria: [{ id: 'AC-1', text: 'Deterministic', proofs: ['unit:smoke-pinned', 'e2e:fixture'] }] } }) as { key: string };
    const loop = worldLoop(world, { gate: true });

    // AC-3: the step already fails on the verified commit: nothing is reverted, the batch verifies, and the step is filed once.
    const first = await world.submit('A clean change', { 'first.txt': 'first\n' }, { proofs: ['e2e:smoke'] });
    await cycleUntil(loop, 'the first batch verifies with the step already red', async () => (await world.work()).find(item => item.id === first.id)?.stage === 'done' && gate().verified === world.main());
    assert.equal(gate().lastOutcome?.outcome, 'verified');
    assert.equal(gate().lastOutcome?.reason, null, 'the batch is verified on the known red, not kept as flaky');
    assert.deepEqual(revertsOf(world), [], 'nothing is reverted');
    assert.equal(filed(world, 'known-red:e2e:smoke').length, 1, 'the step is filed');
    assert.ok(gate().filed?.['known-red:e2e:smoke']?.item, 'and its item is recorded');
    assert.deepEqual(gate().flaky?.[flaky.key]?.map(failure => failure.check), ['e2e:smoke'], 'GY-4950: the failure is recorded on the flaky item instead of re-running smoke');

    const second = await world.submit('Another clean change', { 'second.txt': 'second\n' }, { proofs: ['e2e:smoke'] });
    await cycleUntil(loop, 'the second batch verifies', async () => (await world.work()).find(item => item.id === second.id)?.stage === 'done' && gate().verified === world.main());
    assert.equal(filed(world, 'known-red:e2e:smoke').length, 1, 'a step already filed is not filed again');
    assert.deepEqual(revertsOf(world), []);

    // A step the batch breaks, here one ahead of the known one, is new: the culprit is reverted, and the open flaky item keeps nothing.
    const breaking = await world.submit('A change that breaks the first smoke step', { broken: 'yes\n' }, { proofs: ['e2e:smoke'] });
    await cycleUntil(loop, 'the gate reverts the change that broke a new smoke step', () => gate().lastOutcome?.outcome === 'reverted');
    assert.equal(gate().lastOutcome!.reason, `reverted ${breaking.key} for failing e2e:smoke (step 1 smoke-health; step 2 smoke-second)`);
    assert.equal(revertsOf(world).length, 1, 'one revert lands on main');
    assert.deepEqual(gate().merges.map(merge => [merge.item, merge.reverted]), [[first.key, false], [second.key, false], [breaking.key, true]], 'only the breaker is reverted');

    // The recut batch fails the known step alone again and verifies: it is not held on a step that already fails on the verified commit.
    const tip = world.main();
    await cycleUntil(loop, 'the recut batch verifies', () => gate().verified === tip);
    assert.equal(gate().held, null);
    assert.equal(filed(world, 'known-red:e2e:smoke').length, 1);
  } finally { await world.close(); }
});

test('integration:smoke-runs-at-batch-gate — a batch adopted across a restart keeps smoke\'s results and not their steps, so a cached smoke failure runs again before it is judged', async () => {
  // The daemon restarted mid-batch: the adopted record holds smoke failing on the tip, its re-run, the verified commit and a prefix, with no failing step kept.
  const [verified, prefix, tip] = ['a', 'b', 'c'].map(letter => letter.repeat(40)) as [string, string, string];
  const checks = ['e2e:other', 'e2e:smoke'], key = (commit: string, run: readonly string[]) => `${commit} ${[...run].sort().join(' ')}`;
  const landing = (sha: string, before: string, itemKey: string): ServeLanding => ({ sha, before, subject: `Merge ${itemKey}`, item: workFixture({ id: itemKey, key: itemKey, title: itemKey }) });
  const gateAfterRestart = async (steps: Record<string, string | null>) => {
    const record = { ...bootstrapGate(repository, verified), inFlight: { tip, startedAt: new Date().toISOString(), files: ['src/a.ts'], checks, whole: false, results: {
      [key(tip, checks)]: ['e2e:smoke'], [key(tip, ['e2e:smoke'])]: ['e2e:smoke'], [key(verified, ['e2e:smoke'])]: ['e2e:smoke'], [key(prefix, ['e2e:smoke'])]: ['e2e:smoke'],
    } } };
    const seen = { assertions: {}, flaked: new Set<string>(), steps: {} as Record<string, string | null> }, ran: string[] = [], reverted: string[] = [];
    const outcome = await runGate(gatePortsFixture({
      seen, fetch: async () => tip, catalog: async () => ['other', 'smoke'], landings: async () => [landing(prefix, verified, 'GY-1'), landing(tip, prefix, 'GY-2')],
      run: async (commit, run) => { ran.push(key(commit, run)); for (const check of run) seen.steps[`${commit} ${check}`] = check === 'e2e:smoke' ? steps[commit]! : null; return run.filter(check => check === 'e2e:smoke' && steps[commit]); },
      revert: async target => { reverted.push(target.item.key); return { revertSha: 'd'.repeat(40) }; },
    }), record);
    assert.ok(!ran.includes(key(tip, checks)), 'the whole batch run is not repeated');
    return { outcome, reverted };
  };
  // Every commit fails the step already failing on the verified commit: a known red, nothing is reverted.
  const known = await gateAfterRestart({ [verified]: 'step 2 smoke-second: exit 1', [prefix]: 'step 2 smoke-second: exit 1', [tip]: 'step 2 smoke-second: exit 1' });
  assert.equal(known.outcome.outcome, 'verified');
  assert.deepEqual(known.reverted, [], 'a known red step reverts nothing after a restart');
  // The tip's merge newly breaks the first step; the prefix fails only the known step, so its merge is not the culprit.
  const broken = await gateAfterRestart({ [verified]: 'step 2 smoke-second: exit 1', [prefix]: 'step 2 smoke-second: exit 1', [tip]: 'step 1 smoke-health: exit 1' });
  assert.equal(broken.outcome.outcome, 'reverted');
  assert.deepEqual(broken.reverted, ['GY-2'], 'the bisect reverts the merge that broke the new step');
});

test('integration:smoke-runs-at-batch-gate — the release-gate case carries a step that runs this proof against the candidate', async () => {
  // A feature adds or changes the e2e case its criteria name: the bound proof is a step of release-gate, so the merge trial and the batch gate run it.
  const { definition } = await loadCase(process.cwd(), 'e2e/cases/release-gate.json');
  const step = definition.steps.find(entry => entry.kind === 'command' && entry.run.includes('tests/smoke-runs-at-batch-gate.test.ts'));
  assert.ok(step, `release-gate has ${definition.steps.length} steps and none runs the bound proof`);
  assert.equal(step.kind === 'command' && step.run, "test ! -e tests/smoke-runs-at-batch-gate.test.ts || node --import tsx tests/helpers/run-tests.ts tests/smoke-runs-at-batch-gate.test.ts");
  assert.ok(step.kind === 'command' && (step.timeoutSeconds ?? 0) >= 300, 'the step has time for the real loop it runs');
});


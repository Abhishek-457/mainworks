import { test } from 'node:test';
import assert from 'node:assert/strict';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { gitRepo } from './helpers/git-repo.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { acquireVerificationSlot, heldSlots, hostSlot, hostTrialSlot, slotHolders, testMergeLabel, writeMachines, type HeldSlot } from '../src/master/verification-slots.js';
import type { runMergeTrial } from '../src/merge-writer/executor.js';

const build = 'gy-compute@build-a';

test('integration:builder-check-slots-yield — on a 4-slot build machine, 5 Builder checks hold at most 2 host slots, none while reporting waiting, merge trials start there at once, and every check still reports its result', { timeout: 60_000 }, async () => {
  const root = await temporaryDirectory('builder-check-slots-yield', process.cwd());
  const slots = await temporaryDirectory('slots', root);
  // The Builder's checkout: a head one commit past main, as a real branch is.
  const repo = await gitRepo({ root: `${root}/repo`, files: { 'a.txt': 'a\n' } });
  repo.git('commit', '-q', '--allow-empty', '-m', 'head');
  const head = repo.git('rev-parse', 'HEAD');
  writeMachines(slots, [
    { name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 },
    { name: build, away: false, cores: 24, busy: 0, celsius: 40 },
  ]);
  const onHost = () => heldSlots(slots).filter(entry => entry.slot >= hostTrialSlot && entry.slot < hostSlot && entry.owner?.host === build);
  const builderLabels = () => onHost().filter(entry => entry.owner?.label.startsWith('builder trial check ')).map(entry => entry.owner!.label);
  const lastLine = new Map<string, string>(), violations: string[] = [];
  const sample = () => {
    const held = builderLabels();
    if (held.length > 2) violations.push(`${held.length} host slots held by Builder checks: ${held.join(', ')}`);
    // A slot past its take (held 200 ms) belongs to a running check; its status must not read waiting.
    const settled = onHost().filter(entry => Date.now() - Date.parse(entry.owner!.at) > 200).map(entry => entry.owner!.label);
    for (const label of settled) if (/^waiting/.test(lastLine.get(label) ?? '')) violations.push(`${label} holds a host slot while it reports "${lastLine.get(label)}"`);
  };
  const sampler = setInterval(sample, 5);
  sampler.unref();

  // The Lead is full: a Builder check's local part (its image build) waits here, and must not keep the build machine meanwhile.
  const leadBusy: HeldSlot[] = [await acquireVerificationSlot({ directory: slots, label: 'session suite A', pollMs: 10 }), await acquireVerificationSlot({ directory: slots, label: 'session suite B', pollMs: 10 })];
  const finish = new Map<string, () => void>();
  const merges: HeldSlot[] = [];
  let yielded = false, stopped = false;
  const trial = (async (input: Parameters<typeof runMergeTrial>[0]) => {
    const label = `builder trial check ${input.key}`;
    if (input.key === 'GY-1') {
      // The real trial's local fallback: it yields the host slot while it waits for this machine, and takes it back after.
      input.yieldHost!.release('waiting for a free trial slot: merge trials go first');
      yielded = true;
      await until(() => leadBusy.length === 0, 'the Lead frees', 20_000);
      await input.yieldHost!.retake();
    }
    assert.ok(onHost().some(entry => entry.owner?.label === label), `${label} runs holding its host slot`);
    if (!stopped) await new Promise<void>(done => finish.set(input.key!, done));
    return { build: 'pass', tests: { passed: ['a.test.ts'], failed: input.key === 'GY-3' ? ['b.test.ts'] : [], files: 2 }, logTail: `log ${input.key}` };
  }) as unknown as typeof runMergeTrial;

  const keys = ['GY-1', 'GY-2', 'GY-3', 'GY-4', 'GY-5'];
  const results = keys.map(key => runBuilderTrial({
    root: repo.root, base: root, baseBranch: 'main', head, work: { key, criteria: [] }, trial, slots, pollMs: 10,
    onWait: line => { lastLine.set(`builder trial check ${key}`, line); sample(); },
  }));
  try {
  // A check that throws ends the test with its error instead of leaving the others waiting.
  let failed: unknown = null;
  for (const result of results) result.catch(error => { failed ??= error; });
  const alive = () => { if (failed) throw failed; return true; };
  // Settled: two checks run there, and GY-1 has either given its slot back or waits without one.
  const gy1Waits = () => yielded || (!builderLabels().includes('builder trial check GY-1') && /^waiting/.test(lastLine.get('builder trial check GY-1') ?? ''));
  await until(() => alive() && builderLabels().length === 2 && gy1Waits(), 'Builder checks start');
  assert.equal(builderLabels().length, 2, 'Builder checks hold half the build machine');

  // Three merge trials arrive: two start on the build machine within one cycle, the third on this machine.
  for (const key of ['GY-M1', 'GY-M2', 'GY-M3']) {
    if (key === 'GY-M3') leadBusy.splice(0).forEach(held => held.release());
    merges.push(await acquireVerificationSlot({ directory: slots, label: testMergeLabel(key), step: 'merge trial', preferHost: true, pollMs: 10, signal: AbortSignal.timeout(2_000) }));
  }
  // The holders master status serves as heavyJobs.holders: merge trials on the build machine beside at most half its slots in Builder checks.
  const holders = slotHolders(slots).map(({ label, host, step }) => ({ label, host, step }));
  console.log(`heavyJobs.holders ${JSON.stringify(holders)}`);
  const onBuild = holders.filter(holder => holder.host === slotHolders(slots).find(entry => entry.label === 'test merge GY-M1')?.host);
  assert.equal(onBuild.filter(holder => holder.step === 'merge trial').length, 2);
  assert.ok(onBuild.filter(holder => holder.step === 'builder trial check').length <= 2);
  assert.equal(merges.filter(held => held.host === build).length, 2, 'two merge trials run on the build machine beside the Builder checks');

  // Every check runs to completion and reports its result to its Builder.
  const done = new Set<string>();
  while (done.size < keys.length) {
    await until(() => alive() && [...finish.keys()].some(key => !done.has(key)), 'the next check runs', 20_000);
    for (const [key, end] of finish) if (!done.has(key)) { done.add(key); end(); }
  }
  const reported = await Promise.all(results);
  assert.deepEqual(violations, []);
  assert.deepEqual(reported.map(result => [result.passed, result.host, result.output]), keys.map(key => [key !== 'GY-3', build, `log ${key}`]));
  assert.match(reported[2]!.failures.join('\n'), /test b\.test\.ts/);
  merges.splice(0).forEach(held => held.release());
  assert.equal(heldSlots(slots).length, 0, 'no slot outlives its check');
  } finally {
    // On a failure, let every check finish so nothing keeps the test process alive.
    stopped = true;
    clearInterval(sampler);
    finish.forEach(end => end());
    [...merges.splice(0), ...leadBusy.splice(0)].forEach(held => held.release());
    await Promise.allSettled(results);
  }
});

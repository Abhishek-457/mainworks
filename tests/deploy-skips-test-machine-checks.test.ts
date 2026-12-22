// GY-5148: under steady load some Builder trial check is always running on a test machine, so on 12-06
// every verified deploy could wait its full 30 minutes (9d6a7a7 did, 21:19-21:49Z) for a check that records
// no proof and whose Builder asks again after a restart. A gate-verified tip now deploys at once past a
// Builder trial check on a test machine, and past a worker's own check the loop drives there (GY-5147), and
// still waits for work the restart ends on this machine: a product review's build, or a check's part here,
// which nothing adopts after a loop restart.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { controlPlaneRecordPath, deployOnce, deployRecordPath, readControlPlaneRecord } from '../src/deploy-watch.js';
import { restartWouldKill } from '../src/cli/upgrade.js';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { acquireVerificationSlot, heldSlots, projectVariable, takeIdleSlot, tryTakeHostTrialSlot, writeMachines } from '../src/master/verification-slots.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import type { runMergeTrial } from '../src/merge-writer/executor.js';
import { updateReviewLedger, type ReviewRecord } from '../src/reviewer.js';
import { mainworksRepository } from '../src/scenarios.js';
import { setting } from '../src/setting.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { patchEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { test } from './helpers/loop-state.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40), build = 'build';

test('integration:deploy-skips-test-machine-checks — a gate-verified tip deploys at once past a Builder trial check on a test machine, and still waits for a product review\'s launch and for a Builder trial check on this machine', { timeout: 60_000 }, async t => {
  // The loop and the deploy watch both join the host budget as the repository, so each slot names it as its project.
  patchEnv({ [projectVariable]: mainworksRepository }, t);
  const root = await temporaryDirectory('deploy-skips-test-machine-checks'), slots = await temporaryDirectory('deploy-skips-slots', root);
  const verify = (tip: string) => writeGateRecord(gateRecordPath(root), { ...bootstrapGate(mainworksRepository, a), verified: tip });
  await verify(b);
  writeMachines(slots, [
    { name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 },
    { name: build, away: false, cores: 24, busy: 0, celsius: 40 },
  ]);
  const repo = await gitRepo({ root: await temporaryDirectory('repo', root), files: { 'a.txt': 'a\n' } });
  /** Where each heavy slot a label holds runs: a whole trial's slot on the test machine, or one on this machine. */
  const runsOn = (label: string) => heldSlots(slots).filter(entry => entry.owner?.label === label).map(entry => entry.owner?.host ? 'test machine' : 'this machine').sort();

  // A real Builder trial check: it takes its slot on the test machine as the loop's does, and its run there goes on until released.
  let finish!: () => void;
  const trial = (async () => { await new Promise<void>(done => { finish = done; }); return { build: 'pass', tests: { passed: ['a.test.ts'], failed: [] }, files: 1, logTail: 'the check passed' }; }) as unknown as typeof runMergeTrial;
  const check = runBuilderTrial({ root: repo.root, base: root, baseBranch: 'main', head: repo.head, work: { key: 'GY-5104', criteria: [] }, trial, slots, pollMs: 10 });
  await until(() => runsOn('builder trial check GY-5104').length === 1, 'the check holds its slot on the test machine');
  // A product review whose local build is being launched, as the loop's review ledger holds it.
  const review: ReviewRecord = { id: randomUUID(), key: 'GY-1', pr: 1, sha: a, baseSha: a, policyRevision: 1, profile: 'reviewer', agentName: 'reviewer-1', pane: null, sessionDirectory: root,
    requestedAt: new Date().toISOString(), tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), state: 'pending', launching: true, product: true };
  const restarts: string[] = [];
  // The deploy watch's ports, with the settling read `watchPorts` wires.
  const ports = deployPorts(b, a, { settling: () => restartWouldKill(root, mainworksRepository, slots), restart: async commit => { restarts.push(commit); } });
  const pass = () => deployOnce(deployRecordPath(root), ports, () => {}, mainworksRepository);
  const settling = () => restartWouldKill(root, mainworksRepository, slots);
  const waiting = () => readControlPlaneRecord(controlPlaneRecordPath(root))?.waiting?.reason ?? null;

  try {
    // Only a Builder trial check on the test machine runs: the gate-verified tip deploys at once, and the check runs on.
    assert.equal(await settling(), null, 'a Builder trial check on a test machine holds no deploy');
    assert.equal(await pass(), 'deployed');
    assert.deepEqual(restarts, [b]);
    assert.equal(waiting(), null);
    assert.deepEqual(runsOn('builder trial check GY-5104'), ['test machine'], 'the check keeps its slot on the test machine through the deploy');

    // A product review's local build is being launched: the next verified tip waits for it.
    await verify(c);
    await updateReviewLedger(root, ledger => { ledger.reviews.push(review); });
    assert.equal(await pass(), 'unchanged', 'a local product review build still holds the deploy');
    assert.deepEqual(restarts, [b], 'no restart while the review builds');
    assert.match(waiting() ?? '', /^update to c{12} waits up to 30 minutes: a review is being launched$/);
    // The launch settles, as the loop records it: nothing holds the deploy any more.
    await updateReviewLedger(root, ledger => { delete ledger.reviews[0]!.launching; });
    assert.equal(await settling(), null);

    // A Builder trial check's local part runs on this machine: the loop's restart ends it and nothing adopts it, so it still holds the deploy.
    const local = await takeIdleSlot(slots, 'builder trial check GY-5105', setting(projectVariable), undefined, 10);
    try {
      assert.equal(await pass(), 'unchanged', 'a Builder trial check on this machine still holds the deploy');
      assert.deepEqual(restarts, [b]);
      assert.match(waiting() ?? '', /^update to c{12} waits up to 30 minutes: builder trial check GY-5105 is running$/);
    } finally { local.release(); }

    // A worker's own check (GY-5147) runs whole on the test machine while this machine is at its cores: the loop drives it the same way, so it holds no deploy either; its part on this machine does.
    const verification = 'worker verification GY-5106: check test';
    const remote = await tryTakeHostTrialSlot(slots, verification, setting(projectVariable));
    try {
      assert.equal(remote?.host, build, 'the check took the test machine\'s trial slot');
      assert.equal(await settling(), null, 'a worker verification check on a test machine holds no deploy');
      const here = await acquireVerificationSlot({ directory: slots, label: verification, project: setting(projectVariable), step: 'tests' });
      try { assert.equal(await settling(), `${verification} is running`, 'its part on this machine still holds the deploy'); } finally { here.release(); }
    } finally { remote?.release(); }

    // With the local part gone and only the test machine's check left, the tip deploys at once.
    assert.equal(await pass(), 'deployed');
    assert.deepEqual(restarts, [b, c]);
    assert.equal(waiting(), null);
    assert.deepEqual(runsOn('builder trial check GY-5104'), ['test machine'], 'the check on the test machine ran on through both deploys');

    // Ended, the check on the test machine reports its own result and gives its slot back.
    finish();
    const result = await check;
    assert.deepEqual([result.passed, result.host, result.failures], [true, build, []]);
    assert.deepEqual(runsOn('builder trial check GY-5104'), [], 'the check released its slot once it ended');
  } finally { finish(); await check.catch(() => null); }
});

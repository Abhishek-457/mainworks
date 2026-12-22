// GY-5795: at 14:49Z 12-11 the non-blocking post-verify sweep took all 4 heavy-job slots on the only ready build machine for up to
// 45 minutes while 18 Builder trial checks waited "for a free build machine". The sweep and the daily run are now one heavy job at the
// lowest priority: one build-machine slot, taken after every queued merge trial and every waiting Builder check that could take it; their
// suite runs whole on that machine and their catalog in parts on it, taking a free slot more only while nothing waits for one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { gitRepo } from './helpers/git-repo.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { batchGatePorts } from '../src/daemon/batch-gate-ports.js';
import { mergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { acquireVerificationSlot, heldSlots, slotHolders, slotsDirectoryVariable, sweepLabel, takeSweepSlot, testMergeLabel, tryTakeIdleHostTrialSlot, writeMachines, type HeldSlot } from '../src/master/verification-slots.js';
import type { MergeTrialRun, runMergeTrial } from '../src/merge-writer/executor.js';
import type { HostReading } from '../src/merge-writer/remote-shards.js';
import { machineName } from '../src/model/machine-load.js';
import { shardedCatalog } from '../src/daemon/catalog-shards.js';
import { HostDroppedError } from '../src/merge-writer/remote-shards.js';

const build = 'gy-compute@build-a', commit = 'b'.repeat(40), since = 'a'.repeat(40);
const ids = Array.from({ length: 6 }, (_, index) => `case-${index + 1}`);

/** A loop whose slots live in `slots`, a 12-core Lead and a 24-core build machine (4 heavy-job slots), with the catalog `ids`, each case about 3.5 minutes. */
async function world(label: string, options: { caseCount?: number; remoteHosts?: () => HostReading[]; confinedCases?: readonly string[]; dropHost?: string } = {}) {
  const caseIds = options.caseCount ? Array.from({ length: options.caseCount }, (_, index) => `case-${index + 1}`) : ids;
  const root = await temporaryDirectory(label);
  const slots = await temporaryDirectory('slots', root);
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 }, { name: build, away: false, cores: 24, busy: 0, celsius: 40 }]);
  const saved = { slots: process.env[slotsDirectoryVariable], poll: process.env.MAINWORKS_VERIFICATION_POLL_MS };
  process.env[slotsDirectoryVariable] = slots; process.env.MAINWORKS_VERIFICATION_POLL_MS = '10';
  const restore = () => {
    for (const [name, value] of [[slotsDirectoryVariable, saved.slots], ['MAINWORKS_VERIFICATION_POLL_MS', saved.poll]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  };
  const sweepSlots = () => heldSlots(slots).filter(entry => entry.owner?.label === sweepLabel);
  const suites: { trialHost?: string; files: readonly string[] }[] = [], here: string[] = [], onBuild: { host: string; proofs: string[]; sweepSlots: number }[] = [], parts: { host: string; cases: string[]; sweepSlots: number }[] = [], completed: { host: string; cases: string[] }[] = [];
  let open = true, running = 0, mostAtOnce = 0, abortedParts = 0, droppedOnce = false;
  const reading: HostReading = { name: build, cores: 24, busy: 0, steal: 0, celsius: null, limit: 90, away: false };
  const reads = mergeWriterReadsFixture({
    git: async args => {
      if (args[0] === 'diff') return 'src/a.ts\n';
      if (args[0] === 'ls-tree') return caseIds.map(id => `${args.includes('-r') ? 'e2e/cases/' : ''}${id}.json`).join('\n');
      const path = args[0] === 'show' ? args[1]!.slice(args[1]!.indexOf(':') + 1) : '';
      if (path === 'tests/helpers/timing-baseline.json') return JSON.stringify({ files: { 'tests/slow.test.ts': 200_000 } });
      if (path.startsWith('e2e/cases/')) return JSON.stringify({ id: path.slice(10, -5), steps: [{ kind: 'command', name: 'runs', run: `node tests/${options.confinedCases?.includes(path.slice(10, -5)) ? 'confined' : 'slow'}.test.ts` }] });
      if (path === 'tests/slow.test.ts') return 'export const ok = true;\n';
      // A test that starts a nested bubblewrap sandbox: no catalog part on a build machine may run it.
      if (path === 'tests/confined.test.ts') return "spawnSync('bwrap', ['--ro-bind', '/', '/', 'true']);\n";
      return '';
    },
    // The loop's own merge-writer trial, its runMergeTrial substituted: a trial on this machine queues for a heavy-job slot there.
    trial: mergeWriterReads(loopConfig({ repository: 'o/r' }), root, async () => '', { base: `${root}/managed`, record: async () => ({}),
      trial: async input => {
        const proofs = input.e2eProofs ?? [];
        if (proofs.length && input.trialHost) onBuild.push({ host: input.trialHost, proofs: [...proofs], sweepSlots: sweepSlots().length }); else if (proofs.length) here.push(...proofs); else suites.push({ ...(input.trialHost ? { trialHost: input.trialHost } : {}), files: input.changedFiles });
        return mergeTrialRunFixture({ tests: { passed: 1, failed: [], files: input.changedFiles.length }, e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as MergeTrialRun);
      } }).trial,
    gate: {
      root, repository: 'o/r',
      catalogHosts: async () => ({ hosts: options.remoteHosts ? options.remoteHosts() : [reading], close: async () => {},
        run: async (host: string, _index: number, cases: readonly string[], signal?: AbortSignal) => {
          signal?.throwIfAborted();
          if (host === options.dropHost && !droppedOnce) { droppedOnce = true; throw new HostDroppedError(host, 'connection closed'); }
          parts.push({ host, cases: [...cases], sweepSlots: sweepSlots().length });
          mostAtOnce = Math.max(mostAtOnce, ++running);
          try {
            await new Promise<void>((resolve, reject) => {
              if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
              let done = false;
              const onAbort = () => { if (done) return; done = true; clearInterval(poll); reject(signal?.reason ?? new Error('aborted')); };
              signal?.addEventListener('abort', onAbort, { once: true });
              const poll = setInterval(() => {
                if (open && !done) { done = true; clearInterval(poll); signal?.removeEventListener('abort', onAbort); resolve(); }
              }, 10);
              poll.unref();
            });
            await new Promise<void>((resolve, reject) => {
              if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
              const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('aborted')); };
              const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, 30);
              signal?.addEventListener('abort', onAbort, { once: true });
            });
            completed.push({ host, cases: [...cases] });
            return cases.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 }));
          } catch (error) {
            if (signal?.aborted) abortedParts++;
            throw error;
          } finally { running--; }
        } }),
    },
  });
  const diagnose = (daily = false) => batchGatePorts({ ...reads, git: reads.git! }, []).diagnose(commit, daily ? undefined : since);
  return { reads, root, slots, restore, sweepSlots, suites, here, onBuild, parts, completed, diagnose, caseIds, mostAtOnce: () => mostAtOnce, running: () => running, abortedParts: () => abortedParts, hold: () => { open = false; }, open: () => { open = true; } };
}

const batchGatePortsOf = (line: Awaited<ReturnType<typeof world>>) => batchGatePorts({ ...line.reads, git: line.reads.git! }, []);

test('unit:tests/sweep-yields-to-builder-checks.test.ts — with Builder checks and a merge trial queued, the sweep holds at most one build-machine slot and each of them takes a freed slot ahead of it; nothing of the sweep runs on the Lead', { timeout: 90_000 }, async () => {
  const line = await world('sweep-yields');
  const held: HeldSlot[] = [], order: string[] = [], violations: string[] = [];
  const builders = new Map<string, { waiting: boolean; finish?: () => void }>();
  const sampler = setInterval(() => {
    const sweeping = line.sweepSlots().length, waiting = [...builders].filter(([, check]) => check.waiting).map(([key]) => key);
    if (waiting.length && sweeping > 1) violations.push(`the sweep held ${sweeping} slots while ${waiting.join(', ')} waited`);
    // What master status shows as heavyJobs.holders: none of the sweep's on this machine.
    for (const holder of slotHolders(line.slots)) if (holder.label === sweepLabel && holder.host !== machineName(build)) violations.push(`the sweep holds a slot on ${holder.host}`);
  }, 5);
  sampler.unref();
  let sweep: ReturnType<typeof line.diagnose> | null = null;
  const results: Promise<unknown>[] = [], stop = new AbortController();
  let stopped = false;
  try {
    // The Lead is full, and four merge trials hold the build machine's four slots.
    for (const label of ['session suite A', 'session suite B']) held.push(await acquireVerificationSlot({ directory: line.slots, label, pollMs: 10 }));
    for (const key of ['GY-M1', 'GY-M2', 'GY-M3', 'GY-M4']) held.push(await acquireVerificationSlot({ directory: line.slots, label: testMergeLabel(key), step: 'merge trial', preferHost: true, pollMs: 10 }));
    assert.deepEqual(held.slice(2).map(slot => slot.host), [build, build, build, build]);

    // Three Builder checks wait for the build machine; they poll far slower than the sweep, as a real check's 15 s poll does.
    const repo = await gitRepo({ root: `${line.root}/repo`, files: { 'a.txt': 'a\n' } });
    repo.git('commit', '-q', '--allow-empty', '-m', 'head');
    const head = repo.git('rev-parse', 'HEAD');
    const trial = (async (input: Parameters<typeof runMergeTrial>[0]) => {
      const check = builders.get(input.key!)!;
      check.waiting = false; order.push(input.key!);
      if (!stopped) await new Promise<void>(done => { check.finish = done; });
      return { build: 'pass', tests: { passed: ['a.test.ts'], failed: [], files: 1 }, logTail: '' };
    }) as unknown as typeof runMergeTrial;
    for (const key of ['GY-B1', 'GY-B2', 'GY-B3']) {
      builders.set(key, { waiting: true });
      results.push(runBuilderTrial({ root: repo.root, base: line.root, baseBranch: 'main', head, work: { key, criteria: [] }, trial, slots: line.slots, pollMs: 300, signal: stop.signal }));
    }
    // A fifth merge trial queues for a slot, and the sweep of the verified commit starts.
    const merge = acquireVerificationSlot({ directory: line.slots, label: testMergeLabel('GY-M5'), step: 'merge trial', preferHost: true, pollMs: 10 }).then(slot => { order.push('GY-M5'); held.push(slot); return slot; });
    await new Promise(resolve => setTimeout(resolve, 400));
    line.hold();
    sweep = line.diagnose();
    void sweep.then(() => order.push('sweep done'));
    const sweepStarted = () => line.suites.length > 0 || line.sweepSlots().length > 0;
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(sweepStarted(), false, 'the sweep waits while every slot is held');

    // Each freed slot goes first to the queued merge trial, then to the Builder checks while they may hold more, and only then to the sweep.
    const started = () => order.filter(key => key.startsWith('GY-B')).length;
    const free = async (index: number, next: string, taken: () => boolean) => {
      held[index]!.release();
      await until(() => taken() || sweepStarted(), `${next} takes the freed slot`, 10_000);
      assert.equal(sweepStarted(), false, `the sweep leaves the freed slot to ${next}`);
    };
    await free(2, 'the queued merge trial', () => order.includes('GY-M5'));
    await merge;
    await free(3, 'a waiting Builder check', () => started() === 1);
    await free(4, 'another waiting Builder check', () => started() === 2);
    // Two Builder checks hold the half of the machine they may; the third cannot take the next slot, so the sweep does.
    held[5]!.release();
    await until(() => line.suites.length === 1, 'the sweep takes the slot no waiting check could take');
    assert.equal(line.sweepSlots().length, 1, 'the sweep holds one slot');
    assert.deepEqual(line.suites[0], { trialHost: build, files: ['src/a.ts'] }, 'its affected tests run whole on the build machine');
    await until(() => line.parts.length === 1, 'its catalog starts on its slot');

    // A Builder check ends: the waiting one takes its slot ahead of the sweep, whose next part asks for one more at once.
    const [first] = [...builders].find(([, check]) => check.finish)!;
    builders.get(first)!.finish!();
    line.open();
    const third = [...builders.keys()].find(key => !order.includes(key))!;
    await until(() => order.includes(third), `${third} takes the freed slot`, 10_000);
    assert.equal(violations.length, 0, violations.join('; '));

    // Everyone else finishes; the sweep runs its remaining parts and ends.
    for (const check of builders.values()) await until(() => !!check.finish, 'every check runs').then(() => check.finish!());
    held.splice(0).forEach(slot => slot.release());
    await sweep;
    await Promise.all(results);
    assert.deepEqual(violations, []);
    assert.deepEqual(line.here, [], 'no catalog case ran on the Lead');
    assert.ok(line.parts.every(part => part.host === build), 'every catalog part ran on the build machine');
    assert.deepEqual(line.parts.flatMap(part => part.cases).sort(), ids.map(id => `e2e:${id}`).sort(), 'every case ran once');
    assert.equal(line.sweepSlots().length, 0, 'the sweep gives its slots back');
  } finally {
    clearInterval(sampler);
    stopped = true; stop.abort();
    line.open();
    for (const check of builders.values()) check.finish?.();
    held.splice(0).forEach(slot => slot.release());
    await Promise.allSettled([...results, ...sweep ? [sweep] : []]);
    line.restore();
  }
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — with no other heavy job queued, the sweep uses the free build-machine slots and finishes', { timeout: 60_000 }, async () => {
  const line = await world('sweep-free');
  try {
    const result = await line.diagnose();
    assert.deepEqual(result.failed, [], 'the sweep finishes with nothing failing');
    assert.deepEqual(line.suites, [{ trialHost: build, files: ['src/a.ts'] }], 'its affected tests run whole on the build machine');
    assert.ok(line.parts.length >= 3, `the catalog runs in parts (${line.parts.length})`);
    assert.ok(line.mostAtOnce() > 1 && line.parts.some(part => part.sweepSlots > 1), `the free slots run parts at once (${line.mostAtOnce()})`);
    assert.ok(line.parts.every(part => part.sweepSlots <= 4), 'never more than the machine has');
    assert.deepEqual(line.here, [], 'no catalog case ran on the Lead');
    assert.deepEqual(line.parts.flatMap(part => part.cases).sort(), ids.map(id => `e2e:${id}`).sort(), 'every case ran once');
    assert.equal(line.sweepSlots().length, 0, 'the sweep gives its slots back');
  } finally { line.restore(); }
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — the cases no catalog part may run on a build machine (a nested-sandbox test) run as one whole trial on the build machine the sweep holds, on its one slot, never on the Lead', { timeout: 60_000 }, async () => {
  const confined = ['case-2', 'case-5'];
  for (const daily of [false, true]) {
    const line = await world(`sweep-confined-${daily}`, { confinedCases: confined });
    try {
      const result = await line.diagnose(daily);
      assert.deepEqual(result.failed, []);
      assert.deepEqual(line.here, [], 'no catalog case ran on the Lead');
      assert.deepEqual(line.onBuild.map(run => run.host), [build], 'the confined cases ran as one trial on the held build machine');
      assert.deepEqual(line.onBuild.flatMap(run => run.proofs).sort(), confined.map(id => `e2e:${id}`), 'every confined case ran there');
      assert.ok(line.onBuild.every(run => run.sweepSlots === 1), 'on the one slot the sweep holds');
      assert.deepEqual(line.parts.flatMap(part => part.cases).sort(), ids.filter(id => !confined.includes(id)).map(id => `e2e:${id}`).sort(), 'the rest ran in parts on the build machine');
      assert.equal(line.sweepSlots().length, 0, 'the sweep gives its slots back');
    } finally { line.restore(); }
  }
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — parts that extra slots hand back after the held slot finished run to the end, extras grown for them included, before the catalog closes its hosts', { timeout: 30_000 }, async () => {
  const root = await temporaryDirectory('sweep-drain'), caseIds = ['d-1', 'd-2', 'd-3', 'd-4'];
  let yielding = false, aborted = 0, running = 0, closedWhileRunning = 0;
  const finished: string[] = [], local: string[] = [];
  const reads = mergeWriterReadsFixture({
    git: async args => {
      if (args[0] === 'ls-tree') return caseIds.map(id => `e2e/cases/${id}.json`).join('\n');
      const path = args[1]?.slice(args[1].indexOf(':') + 1) ?? '';
      if (path === 'tests/helpers/timing-baseline.json') return JSON.stringify({ files: { 'tests/slow.test.ts': 400_000 } });
      if (path.startsWith('e2e/cases/')) return JSON.stringify({ id: path.slice(10, -5), steps: [{ kind: 'command', name: 'runs', run: 'node tests/slow.test.ts' }] });
      if (path === 'tests/slow.test.ts') return 'export const ok = true;\n';
      return '';
    },
    gate: {
      root, repository: 'o/r',
      catalogHosts: async () => ({ hosts: [{ name: build, cores: 24, busy: 0, steal: 0, celsius: null, limit: 90, away: false }],
        close: async () => { if (running) closedWhileRunning++; },
        run: async (_host: string, _index: number, cases: readonly string[], signal?: AbortSignal) => {
          running++;
          try {
            // The held slot's part ends at once; before the hand-back an extra slot's part runs until it yields, after it a while.
            const handedBack = aborted >= 3;
            await new Promise<void>((resolve, reject) => {
              if (!signal) { setTimeout(resolve, handedBack ? 100 : 20); return; }
              if (handedBack) { setTimeout(resolve, 300); return; }
              // The Builder check that made them yield takes its slot a moment later: only then is a free slot more for the sweep again.
              signal.addEventListener('abort', () => { if (++aborted === 3) setTimeout(() => { yielding = false; }, 50); reject(signal.reason ?? new Error('aborted')); }, { once: true });
            });
            finished.push(...cases);
            return cases.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 }));
          } finally { running--; }
        } }),
    },
  });
  let extras = 0;
  const run = shardedCatalog({ ...reads, git: reads.git! }, commit, caseIds.map(id => `e2e:${id}`), Date.now() + 600_000, async group => { local.push(...group); return { failed: [], details: {}, outputs: {} }; }, () => [],
    { host: build, more: async () => { if (yielding) return null; extras++; return { host: build, release: () => {} }; }, yielding: async () => yielding });
  // Every part is taken: the held slot's ends, the three extra slots' run on; then a Builder check waits and they yield.
  await until(() => extras >= 3 && running === 3, 'three extra slots run a part each after the held slot finished');
  yielding = true;
  const result = await run;
  assert.equal(aborted, 3, 'the three extra parts yielded');
  assert.deepEqual(local, [], 'no handed-back part ran on the Lead');
  assert.deepEqual([...finished].sort(), caseIds.map(id => `e2e:${id}`).sort(), 'every handed-back part ran to the end');
  assert.deepEqual([...result.passed ?? []].sort(), caseIds.map(id => `e2e:${id}`).sort(), 'and its result is kept');
  assert.equal(closedWhileRunning, 0, 'the hosts close only after every part ended');
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — a sweep that grew onto every build-machine slot while idle yields its extra slots at once when a Builder check starts waiting, then finishes every case on the build machine', { timeout: 60_000 }, async () => {
  const line = await world('sweep-yields-after-grow', { caseCount: 8 });
  const builders = new Map<string, { waiting: boolean; finish?: () => void }>();
  const started: string[] = [], results: Promise<unknown>[] = [], stop = new AbortController();
  let sweep: ReturnType<typeof line.diagnose> | null = null, stopped = false;
  try {
    line.hold();
    sweep = line.diagnose();
    // With nothing else queued, the sweep grows onto all 4 build-machine slots.
    await until(() => line.sweepSlots().length === 4 && line.running() === 4, 'the sweep expands onto all four build-machine slots', 10_000);

    // Three Builder checks arrive while all 4 parts are still mid-flight (line.hold() stays closed).
    const repo = await gitRepo({ root: `${line.root}/repo`, files: { 'a.txt': 'a\n' } });
    repo.git('commit', '-q', '--allow-empty', '-m', 'head');
    const head = repo.git('rev-parse', 'HEAD');
    const trial = (async (input: Parameters<typeof runMergeTrial>[0]) => {
      const check = builders.get(input.key!)!;
      check.waiting = false; started.push(input.key!);
      if (!stopped) await new Promise<void>(done => { check.finish = done; });
      return { build: 'pass', tests: { passed: ['a.test.ts'], failed: [], files: 1 }, logTail: '' };
    }) as unknown as typeof runMergeTrial;
    for (const key of ['GY-B1', 'GY-B2', 'GY-B3']) {
      builders.set(key, { waiting: true });
      results.push(runBuilderTrial({ root: repo.root, base: line.root, baseBranch: 'main', head, work: { key, criteria: [] }, trial, slots: line.slots, pollMs: 50, signal: stop.signal }));
    }

    // Extra sweep slots abort and release immediately while the base slot keeps running; two Builder checks take freed slots ahead of the sweep.
    await until(() => line.sweepSlots().length === 1 && line.running() === 1, 'the sweep yields its extra slots down to one while its base part is still held', 5_000);
    assert.ok(line.abortedParts() >= 3, `all three extra parts yielded immediately (${line.abortedParts()})`);
    await until(() => started.length === 2, 'two waiting Builder checks start on the freed slots', 5_000);
    // The third Builder check is still waiting (capped at half the machine): the sweep stays at 1 slot even though slot 4 is free.
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(line.sweepSlots().length, 1, 'the sweep holds at most one slot while the third Builder check waits');

    // Finish all Builder checks and let the sweep finish every case (including the yielded parts) on the build machine.
    const [first] = [...builders].find(([, check]) => check.finish)!;
    builders.get(first)!.finish!();
    await until(() => started.length === 3, 'the third Builder check takes the freed slot ahead of the sweep', 5_000);
    for (const check of builders.values()) await until(() => !!check.finish, 'every check runs').then(() => check.finish!());
    line.open();
    const verdict = await sweep;
    await Promise.all(results);
    assert.deepEqual(verdict.failed, [], 'the sweep finishes with nothing failing after yielding');
    assert.deepEqual(line.here, [], 'no yielded or remaining catalog case ran on the Lead');
    assert.ok(line.completed.every(part => part.host === build), 'every completed part ran on the build machine');
    assert.deepEqual(line.completed.flatMap(part => part.cases).sort(), line.caseIds.map(id => `e2e:${id}`).sort(), 'every case completed once including yielded parts');
    assert.equal(line.sweepSlots().length, 0, 'the sweep gives its slots back');
  } finally {
    stopped = true; stop.abort();
    line.open();
    for (const check of builders.values()) check.finish?.();
    await Promise.allSettled([...results, ...sweep ? [sweep] : []]);
    line.restore();
  }
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — the daily full run stays off the Lead while a build machine is ready, and falls back to the Lead instead of hanging when the build host is hot or has no free cores', { timeout: 30_000 }, async () => {
  // 1. Daily full run (no since, no stop) with a ready build machine stays off the Lead.
  const readyLine = await world('sweep-daily-ready');
  const violations: string[] = [];
  const sampler = setInterval(() => {
    for (const holder of slotHolders(readyLine.slots)) if (holder.label === sweepLabel && holder.host !== machineName(build)) violations.push(`daily run held a slot on ${holder.host}`);
  }, 5);
  sampler.unref();
  try {
    const verdict = await readyLine.diagnose(true);
    assert.deepEqual(verdict.failed, []);
    assert.deepEqual(readyLine.suites, [{ trialHost: build, files: ['package.json'] }], 'the daily full suite runs whole on the build machine');
    assert.deepEqual(readyLine.here, [], 'no daily catalog case runs on the Lead while a build machine is ready');
    assert.deepEqual(violations, []);
    assert.equal(readyLine.sweepSlots().length, 0);
  } finally { clearInterval(sampler); readyLine.restore(); }

  // 2. Configured build host over its heat limit: daily full run (no stop signal) falls back to the Lead instead of sleeping forever.
  const hotLine = await world('sweep-daily-hot', { remoteHosts: () => [] });
  try {
    writeMachines(hotLine.slots, [{ name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 }, { name: build, away: false, cores: 24, busy: 0, celsius: 95, limit: 90 }]);
    const verdict = await Promise.race([
      hotLine.diagnose(true),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('daily run hung while build host was over heat limit')), 3_000)),
    ]);
    assert.deepEqual(verdict.failed, []);
    assert.deepEqual(hotLine.suites, [{ files: ['package.json'] }], 'falls back to the Lead when the build host is over its heat limit');
    assert.deepEqual(hotLine.here.sort(), hotLine.caseIds.map(id => `e2e:${id}`).sort(), 'catalog runs locally when no build host is usable');
  } finally { hotLine.restore(); }

  // 3. A ready build machine with no free cores (its load at its cores): the sweep waits for it, never runs here, and runs there once it frees.
  const saturatedLine = await world('sweep-no-free-cores');
  try {
    writeMachines(saturatedLine.slots, [{ name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 }, { name: build, away: false, cores: 24, busy: 24, celsius: 40 }]);
    const run = saturatedLine.diagnose(false);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual([saturatedLine.suites, saturatedLine.here], [[], []], 'nothing of the sweep runs on the Lead while the build machine is ready but busy');
    writeMachines(saturatedLine.slots, [{ name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 }, { name: build, away: false, cores: 24, busy: 0, celsius: 40 }]);
    const verdict = await run;
    assert.deepEqual(verdict.failed, []);
    assert.deepEqual(saturatedLine.suites, [{ trialHost: build, files: ['src/a.ts'] }], 'it runs on the build machine once a slot frees');
    assert.deepEqual(saturatedLine.here, []);
  } finally { saturatedLine.restore(); }

  // 4. A build machine over its cores is not ready: the sweep runs here at once, and its catalog asks no build machine for a part.
  const overLine = await world('sweep-over-cores');
  try {
    writeMachines(overLine.slots, [{ name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 }, { name: build, away: false, cores: 24, busy: 30, celsius: 40 }]);
    const verdict = await Promise.race([overLine.diagnose(false), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('sweep hung while the build machine was over its cores')), 3_000))]);
    assert.deepEqual(verdict.failed, []);
    assert.deepEqual(overLine.suites, [{ files: ['src/a.ts'] }]);
    assert.deepEqual(overLine.parts, [], 'no catalog part goes to a build machine the sweep holds no slot on');
    assert.deepEqual(overLine.here.sort(), overLine.caseIds.map(id => `e2e:${id}`).sort());
  } finally { overLine.restore(); }
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — a sweep whose build machine drops mid-catalog moves its one slot to the other ready build machine and finishes there, never on the Lead', { timeout: 30_000 }, async () => {
  const other = 'gy-compute@build-b';
  const readingOf = (name: string): HostReading => ({ name, cores: 24, busy: 0, steal: 0, celsius: null, limit: 90, away: false });
  const line = await world('sweep-moves', { remoteHosts: () => [readingOf(build), readingOf(other)], dropHost: build });
  const holders = new Set<string>(), violations: string[] = [];
  const sampler = setInterval(() => {
    const held = line.sweepSlots();
    for (const entry of held) holders.add(entry.owner!.host!);
    if (held.some(entry => entry.owner?.host !== build && entry.owner?.host !== other)) violations.push('a sweep slot off the build machines');
  }, 5);
  sampler.unref();
  try {
    writeMachines(line.slots, [{ name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 }, { name: build, away: false, cores: 24, busy: 0, celsius: 40 }, { name: other, away: false, cores: 16, busy: 0, celsius: 40 }]);
    const verdict = await line.diagnose();
    assert.deepEqual(verdict.failed, []);
    assert.deepEqual(violations, []);
    assert.deepEqual(line.here, [], 'nothing ran on the Lead while a build machine was ready');
    assert.ok(holders.has(other), 'the sweep moved its slot to the other build machine');
    assert.ok(line.onBuild.every(run => run.host === other), 'the dropped part ran whole on the other build machine');
    assert.ok(line.completed.every(part => part.host === other), 'no part ran on the dropped machine after it dropped');
    const ran = [...line.completed.flatMap(part => part.cases), ...line.onBuild.flatMap(run => run.proofs)].sort();
    assert.deepEqual(ran, line.caseIds.map(id => `e2e:${id}`).sort(), 'every case ran once');
    assert.equal(line.sweepSlots().length, 0);
  } finally { clearInterval(sampler); line.restore(); }
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — a sweep superseded mid-catalog starts no further part and gives its slots back', { timeout: 30_000 }, async () => {
  const line = await world('sweep-superseded', { caseCount: 12 });
  const stop = new AbortController();
  try {
    line.hold();
    const run = batchGatePortsOf(line).diagnose(commit, since, stop.signal);
    await until(() => line.running() > 0, 'the catalog runs');
    const started = line.parts.length;
    stop.abort();
    line.open();
    await run;
    assert.equal(line.parts.length, started, 'no part starts after the sweep is superseded');
    assert.equal(line.running(), 0);
    assert.equal(line.sweepSlots().length, 0, 'the sweep gives its slots back');
  } finally { line.restore(); }
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — an extra slot that cannot start a part goes back at once, so the sweep finishes', { timeout: 30_000 }, async () => {
  const root = await temporaryDirectory('sweep-no-part'), caseIds = ['n-1', 'n-2', 'n-3'];
  let more = 0, released = 0;
  const reads = mergeWriterReadsFixture({
    git: async args => {
      if (args[0] === 'ls-tree') return caseIds.map(id => `e2e/cases/${id}.json`).join('\n');
      const path = args[1]?.slice(args[1].indexOf(':') + 1) ?? '';
      if (path === 'tests/helpers/timing-baseline.json') return JSON.stringify({ files: { 'tests/slow.test.ts': 400_000 } });
      if (path.startsWith('e2e/cases/')) return JSON.stringify({ id: path.slice(10, -5), steps: [{ kind: 'command', name: 'runs', run: 'node tests/slow.test.ts' }] });
      if (path === 'tests/slow.test.ts') return 'export const ok = true;\n';
      return '';
    },
    gate: {
      root, repository: 'o/r',
      catalogHosts: async () => ({ hosts: [{ name: build, cores: 24, busy: 0, steal: 0, celsius: null, limit: 90, away: false }], close: async () => {},
        run: async (_host: string, _index: number, cases: readonly string[]) => { await new Promise(resolve => setTimeout(resolve, 20)); return cases.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })); } }),
    },
  });
  // Every extra slot the sweep is offered is on a machine the catalog has no reading of, so it can start no part there.
  const result = await shardedCatalog({ ...reads, git: reads.git! }, commit, caseIds.map(id => `e2e:${id}`), Date.now() + 600_000, async () => ({ failed: [], details: {}, outputs: {} }), () => [],
    { host: build, more: async () => { more++; return { host: 'gy-compute@unknown', release: () => { released++; } }; } });
  assert.deepEqual([...result.passed ?? []].sort(), caseIds.map(id => `e2e:${id}`).sort());
  assert.equal(released, more, 'every extra slot it could not use went back');
  assert.ok(more <= caseIds.length + 1, `it asked for a slot more a bounded number of times (${more})`);
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — a sweep whose catalog finds no build machine to run parts on runs its cases as one whole trial on the build machine it holds, never on the Lead', { timeout: 30_000 }, async () => {
  const line = await world('sweep-no-lanes', { remoteHosts: () => [] });
  try {
    const verdict = await line.diagnose();
    assert.deepEqual(verdict.failed, []);
    assert.deepEqual(line.here, [], 'no catalog case ran on the Lead');
    assert.deepEqual(line.onBuild.map(run => [run.host, run.sweepSlots]), [[build, 1]], 'one trial on the held build machine, on its one slot');
    assert.deepEqual(line.onBuild.flatMap(run => run.proofs).sort(), line.caseIds.map(id => `e2e:${id}`).sort());
    assert.equal(line.sweepSlots().length, 0);
  } finally { line.restore(); }
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — a build machine too small for a trial slot is not waited for: the sweep runs here at once', { timeout: 30_000 }, async () => {
  const line = await world('sweep-small-host');
  try {
    writeMachines(line.slots, [{ name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 }, { name: build, away: false, cores: 4, busy: 0, celsius: 40 }]);
    const verdict = await Promise.race([line.diagnose(true), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the daily run waited for a machine with no trial slot')), 3_000))]);
    assert.deepEqual(verdict.failed, []);
    assert.deepEqual(line.suites, [{ files: ['package.json'] }]);
    assert.deepEqual(line.parts, []);
  } finally { line.restore(); }
});

test('unit:tests/sweep-yields-to-builder-checks.test.ts — builder wait files are scoped by project so one project taking a slot never clears another project\'s waiting check', { timeout: 30_000 }, async () => {
  const line = await world('sweep-wait-project-scope');
  const held: HeldSlot[] = [];
  try {
    // Fill all four slots on the build machine.
    for (const key of ['GY-M1', 'GY-M2', 'GY-M3', 'GY-M4']) held.push(await acquireVerificationSlot({ directory: line.slots, label: testMergeLabel(key), step: 'merge trial', preferHost: true, pollMs: 10 }));
    // Two projects wait with the exact same work key and label.
    assert.equal(await tryTakeIdleHostTrialSlot(line.slots, 'builder trial check GY-1', 'owner/project-a'), null);
    assert.equal(await tryTakeIdleHostTrialSlot(line.slots, 'builder trial check GY-1', 'owner/project-b'), null);
    // Free two slots: project-a takes one, leaving one free slot that project-b can take.
    held.pop()!.release();
    held.pop()!.release();
    const takenA = await tryTakeIdleHostTrialSlot(line.slots, 'builder trial check GY-1', 'owner/project-a');
    assert.ok(takenA, 'project-a takes one freed slot');
    held.push(takenA);
    // The sweep must still yield the remaining free slot to project-b's waiting check.
    assert.equal(await takeSweepSlot(line.slots, 'owner/project-a', { once: true }), null, 'project-a taking its slot must not clear project-b\'s wait file');
  } finally {
    held.splice(0).forEach(slot => slot.release());
    line.restore();
  }
});

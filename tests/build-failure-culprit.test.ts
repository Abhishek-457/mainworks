import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate, type CheckFailure, type GateRecord } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { daemonStateSchema } from '../src/daemon/state.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { baseStillFails, trialAndPushRevert, type ServeLanding } from '../src/merge-writer/serve-revert.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { git } from './helpers/git-repo.js';
import { gatePortsFixture, gateRecord, gateWorld, passingTrial } from './helpers/gate-world.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5589: on 12-09 a build break on main was reverted from the wrong landing and the revert, whose trial failed the build
// with the very error the tip printed, held the gate for an hour. tsc names the files it fails on: a build failure whose
// error paths exactly one landing changed reverts that landing without a bisect, and a revert whose trial fails the build
// with no error line the tip did not print is the base still failing, so the gate bisects on instead of holding.

const sha = (n: number) => `${n}`.repeat(40).slice(0, 40);
const verified = sha(1);
const work = (n: number) => workFixture({ id: `work-${n}`, key: `GY-${n}`, title: `GY-${n}`, description: `GY-${n}`, criteria: [{ id: 'AC-1', text: 'works', proofs: [] }], mergeLedger: null });
const landing = (n: number): ServeLanding => ({ sha: sha(n), before: sha(n - 1), subject: `Merge GY-${n}`, item: work(n) });
const tsError = (file: string, code = 2322) => `${file}(3,7): error TS${code}: Type 'string' is not assignable to type 'number'.`;

/** A batch of landings 2..5 changing `changes[n]`; the build fails from landing `culprit` on, printing `errors` (tsc's lines). */
async function buildGate(changes: Record<number, string[]>, culprit: number, errors: string[]) {
  const batch = [2, 3, 4, 5].map(landing), tip = sha(5), ran: string[] = [], reverted: string[] = [];
  const seen = { assertions: {} as Record<string, string>, flaked: new Set<string>(), failures: {} as Record<string, CheckFailure> };
  const ports = gatePortsFixture({
    fetch: async () => tip,
    landings: async () => batch,
    files: async (from, to) => from === verified && to === tip ? Object.values(changes).flat() : changes[Number(to[0])] ?? [],
    seen,
    run: async commit => {
      if (commit !== tip && commit !== verified) ran.push(`GY-${commit[0]}`);
      const fails = Number(commit[0]) >= culprit && commit !== verified;
      if (fails) seen.failures[`${commit} build`] = { detail: 'the build step npm run build failed', output: ['> tsc --noEmit', ...errors, 'Found errors.'] };
      return fails ? ['build'] : [];
    },
    revert: async (target, _tip, check, prior = []) => {
      assert.equal(check, 'build');
      reverted.push([...prior, target].map(entry => entry.item.key).join('+'));
      return { revertSha: sha(9) };
    },
  });
  const outcome = await runGate(ports, gateRecord(verified));
  return { outcome, ran, reverted };
}

test('unit:build-failure-culprit-from-error-paths — a build failure naming files one landing changed reverts it without bisecting; none or several bisect as before', async () => {
  const one = await buildGate({ 2: ['docs/a.md'], 3: ['src/widget.ts'], 4: ['src/other.ts'], 5: ['README.md'] }, 3, [tsError('src/widget.ts'), tsError('src/widget.ts', 2304)]);
  assert.deepEqual(one.reverted, ['GY-3'], 'the one landing changing the file tsc names is reverted');
  assert.deepEqual(one.ran, [], 'no prefix of the batch runs: the error named the culprit');
  assert.equal(one.outcome.outcome, 'reverted');

  // tsc's pretty format names the file the same way.
  const pretty = await buildGate({ 2: ['docs/a.md'], 3: ['src/other.ts'], 4: ['web/page.tsx'], 5: ['README.md'] }, 4, ['\u001b[96mweb/page.tsx\u001b[0m:\u001b[93m12\u001b[0m:\u001b[93m5\u001b[0m - \u001b[91merror\u001b[0m TS2304: Cannot find name \'x\'.']);
  assert.deepEqual(pretty.reverted, ['GY-4']);
  assert.deepEqual(pretty.ran, []);

  const several = await buildGate({ 2: ['src/widget.ts'], 3: ['src/part.ts'], 4: ['src/other.ts'], 5: ['README.md'] }, 3, [tsError('src/widget.ts'), tsError('src/part.ts')]);
  assert.deepEqual(several.reverted, ['GY-3'], 'two landings changed the named files: the bisect names the culprit');
  assert.ok(several.ran.length > 0, 'several named landings bisect as before');

  const none = await buildGate({ 2: ['a.md'], 3: ['b.md'], 4: ['src/other.ts'], 5: ['d.md'] }, 4, [tsError('src/widget.ts')]);
  assert.deepEqual(none.reverted, ['GY-4'], 'no landing changed the named file: the bisect names the culprit');
  assert.ok(none.ran.length > 0, 'no named landing bisects as before');

  const unnamed = await buildGate({ 2: ['a.md'], 3: ['src/widget.ts'], 4: ['c.md'], 5: ['d.md'] }, 3, ['vite: build failed']);
  assert.deepEqual(unnamed.reverted, ['GY-3']);
  assert.ok(unnamed.ran.length > 0, 'an error naming no file bisects as before');
});

const buildFailure = (logTail: string) => ({ ...passingTrial, build: 'fail', failingCase: 'the build step npm run build failed', logTail }) as unknown as MergeTrialRun;
const revertTrial = async (run: MergeTrialRun, buildErrors: string[]) => {
  const pushes: string[] = [];
  const out = await trialAndPushRevert({ trial: async () => run, push: async sha => { pushes.push(sha); return 'pushed'; } },
    { revertSha: sha(9), baseTip: sha(5), culpritKey: 'GY-3', mergeSha: sha(3), check: 'build', buildErrors });
  return { out, pushes };
};

test('unit:build-revert-same-error-bisects-on — a build revert whose trial fails with the tip\'s own error lines is the base still failing; a new error line holds it', async () => {
  const tipErrors = [tsError('src/a.ts'), tsError('src/b.ts', 2304)];
  const same = await revertTrial(buildFailure(['> tsc --noEmit', ...tipErrors, 'Found 2 errors.'].join('\n')), tipErrors);
  assert.deepEqual(same.out, { retry: baseStillFails }, 'the same error: the base still fails, so the gate bisects the reverted tip');
  assert.deepEqual(same.pushes, [], 'nothing is pushed');

  const fewer = await revertTrial(buildFailure(tipErrors[1]!), tipErrors);
  assert.deepEqual(fewer.out, { retry: baseStillFails }, 'one of the tip\'s errors left: another culprit, so the gate bisects on');

  const added = await revertTrial(buildFailure([tipErrors[0], tsError('src/c.ts')].join('\n')), tipErrors);
  assert.ok('held' in added.out, `an error the tip did not print holds the revert: ${JSON.stringify(added.out)}`);
  assert.deepEqual(added.pushes, []);

  const unnamed = await revertTrial(buildFailure('vite: build failed'), tipErrors);
  assert.ok('held' in unnamed.out, 'a build failure naming no tsc error holds as before');

  const passes = await revertTrial(passingTrial, tipErrors);
  assert.deepEqual(passes.out, { ok: true });
  assert.deepEqual(passes.pushes, [sha(9)]);
});

/**
 * A main over the real gate ports and a scratch remote: `src/app.ts` imports `helper` from `src/helper.ts`. Every trial (the
 * gate's and each revert's) builds by reading the commit's tree as tsc would: `src/app.ts` fails when it imports a name
 * `src/helper.ts` does not export. `incident` is the 12-09 shape: GY-1 edits `src/app.ts` harmlessly and GY-2 removes the
 * export, so tsc fails in a file only GY-1 changed. `direct`: GY-1 edits docs and GY-2 breaks the import in `src/app.ts` itself.
 */
async function buildWorld(label: string, shape: 'incident' | 'direct') {
  const yard = await gateWorld(label, {
    files: { 'src/app.ts': "import { helper } from './helper.js';\nexport const app = helper;\n", 'src/helper.ts': 'export const helper = 1;\n', 'docs/a.md': 'a\n' },
    change: async land => {
      if (shape === 'incident') {
        await land.merge('gy-1', 'src/app.ts', "import { helper } from './helper.js';\n// app\nexport const app = helper;\n", 'GY-1: comment', 'Merge GY-1: comment');
        await land.merge('gy-2', 'src/helper.ts', 'export const other = 1;\n', 'GY-2: rename', 'Merge GY-2: rename');
      } else {
        await land.merge('gy-1', 'docs/a.md', 'b\n', 'GY-1: docs', 'Merge GY-1: docs');
        await land.merge('gy-2', 'src/app.ts', "import { helpr } from './helper.js';\nexport const app = helpr;\n", 'GY-2: typo', 'Merge GY-2: typo');
      }
    },
  });
  const { coordinator } = yard;
  const state = daemonStateSchema.parse({ version: 1, url: 'https://mainworks.example', repository: yard.repository });
  const gateRuns: string[] = [], revertTrials: string[] = [], pushes: string[] = [];
  const show = (commit: string, file: string) => { try { return git(coordinator, 'show', `${commit}:${file}`); } catch { return ''; } };
  const build = (commit: string) => {
    const name = /import \{ (\w+) \}/.exec(show(commit, 'src/app.ts'))?.[1] ?? '';
    return new RegExp(`export const ${name}\\b`).test(show(commit, 'src/helper.ts')) ? null
      : `> tsc --noEmit\nsrc/app.ts(1,10): error TS2305: Module '"./helper.js"' has no exported member '${name}'.\n\nFound 1 error in src/app.ts:1`;
  };
  const reads = yard.reads({
    now: Date.now,
    trial: async (commit, _files, item) => {
      (item.key === gateTrialKey ? gateRuns : revertTrials).push(commit);
      const failed = build(commit);
      return failed ? buildFailure(failed) : passingTrial;
    },
    push: async (commit, baseTip) => {
      git(coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${commit}:refs/heads/main`);
      pushes.push(commit);
      return 'pushed' as const;
    },
    createWork: async () => ({ key: 'GY-99' }),
  }) as MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> };
  const record: GateRecord = yard.bootstrap();
  const ports = { ...batchGatePorts(reads, [work(1), work(2)], () => record.verified, state), checkpoint: async () => {} };
  const merges = git(coordinator, 'log', '--first-parent', '--format=%H', `${yard.verified}..${yard.tip}`).trim().split('\n').reverse();
  return { yard, record, ports, gateRuns, revertTrials, pushes, merges };
}

test('e2e:build-failure-culprit — the culprit tsc names is reverted without a bisect; a wrong revert failing with the tip\'s own error bisects on and reverts the real culprit, never holding', { timeout: 120_000 }, async () => {
  // GY-2 broke src/app.ts, which tsc names and only GY-2 changed: it is reverted without a run of any prefix.
  const direct = await buildWorld('build-culprit-direct', 'direct');
  const directOutcome = await runGate(direct.ports, direct.record);
  assert.equal(directOutcome.outcome, 'reverted', JSON.stringify(directOutcome));
  assert.equal(directOutcome.outcome === 'reverted' && directOutcome.culprit, 'GY-2');
  assert.ok(!direct.gateRuns.includes(direct.merges[0]!), 'no prefix of the batch runs: the error named the culprit');
  assert.equal(direct.revertTrials.length, 1);
  assert.match(git(direct.yard.origin, 'log', '-1', '--format=%s', 'main'), /^Revert "Merge GY-2: typo"$/);

  // The 12-09 incident: the error names src/app.ts, which only GY-1 changed, so GY-1 is reverted without a bisect. Its trial
  // fails the build with the very error the tip printed: the base still fails, so the gate bisects and reverts GY-2 instead.
  const w = await buildWorld('build-culprit-wrong-guess', 'incident');
  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', `the gate is not held: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.outcome === 'reverted' && outcome.culprit, 'GY-2', 'the real culprit alone is reverted');
  assert.equal(w.record.held, null, 'the gate holds nothing');
  assert.equal(w.revertTrials.length, 2, 'the wrong revert was trialled, then the real one');
  assert.equal(w.pushes.length, 1, 'only the real culprit\'s revert is pushed');
  const main = git(w.yard.origin, 'rev-parse', 'main');
  assert.equal(main, w.pushes[0]);
  assert.match(git(w.yard.origin, 'log', '-1', '--format=%s', 'main'), /^Revert "Merge GY-2: rename"$/);
  assert.match(git(w.yard.origin, 'show', `${main}:src/helper.ts`), /export const helper = 1/, 'main builds again');
  assert.match(git(w.yard.origin, 'show', `${main}:src/app.ts`), /\/\/ app/, 'GY-1 stays on main');
});

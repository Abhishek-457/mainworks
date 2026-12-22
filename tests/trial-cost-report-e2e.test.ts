import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import { workFixture } from './helpers/work-fixture.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import { until } from './helpers/until.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { bootstrapGate, runGate } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/batch-gate-ports.js';
import { runMergeTrial } from '../src/merge-writer/executor.js';
import { trialMerge } from '../src/merge-writer/trial.js';
import { launchTrialRun, trialRunFiles, trialRunsDirectory, type TrialRunSpec } from '../src/merge-writer/trial-run.js';
import { caseSeconds, reportedCases, trialCostSummary } from '../src/merge-writer/trial-cost.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { declaredServeFromText, runTrialE2eGroup } from '../src/merge-writer/e2e-trial.js';

// GY-5752 AC-1: every trial's result.json lists each case with the reason it was selected, whether the
// run ran it (or reused an earlier result) and its seconds; lead status shows the last 24 h of trial
// compute — core-hours per merged item, cases per trial at the median and p90, and the five costliest
// cases with how many trials selected each and why.

type Reported = { ok: boolean; cores: number; wallMs: number; error?: { name: string; message: string }; run?: { cases?: { case: string; reason?: string; ran: string; seconds: number }[] } };

const identity = { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...identity } }).trim();

/** A repository with no checks: its detached trial reaches its verdict in its own process, without a container. */
async function plainRepository(label: string) {
  const { root, head } = await gitRepo({ label, files: { file: 'content\n' } });
  return { root, base: await temporaryDirectory(`${label}-base`), mergeSha: head };
}

/** A repository with a pre-merge browser check and six selectable test files with distinct durations, run without a container. */
async function selectableRepository(label: string) {
  const base = await temporaryDirectory(`${label}-base`);
  const durations: Record<string, number> = {
    'tests/a.test.ts': 600, 'tests/b.test.ts': 500, 'tests/c.test.ts': 400,
    'tests/d.test.ts': 300, 'tests/e.test.ts': 200, 'tests/f.test.ts': 100,
  };
  const files: Record<string, string> = {
    '.gitignore': 'node_modules\n',
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'node -e ""', 'test:browser': 'node -e "setTimeout(() => {}, 120)"' } }),
    'package-lock.json': '{"lockfileVersion":3,"v":1}\n',
    'mainworks.json': mergeGateConfigFixture([
      { check: 'browser-tests/', command: 'npm run test:browser', paths: ['web/'] },
      { check: 'test', command: 'node scripts/run-tests.mjs', selection: { command: 'node scripts/select.mjs' } },
    ]),
    'scripts/select.mjs': "import { readdirSync } from 'node:fs'; for (const file of readdirSync('tests').sort()) console.log('tests/' + file);\n",
    'scripts/run-tests.mjs': `import { readFileSync, writeFileSync } from 'node:fs';
const durations = ${JSON.stringify(durations)};
const files = readFileSync(process.argv[process.argv.indexOf('--files-from') + 1], 'utf8').split('\\n').filter(Boolean);
const results = files.map(file => ({ file, durationMs: durations[file] ?? 100, passed: true }));
for (const [index, result] of results.entries()) console.log(\`ok \${index + 1} - \${result.file}\`);
writeFileSync(process.argv[process.argv.indexOf('--durations') + 1], results.map(result => JSON.stringify(result)).join('\\n') + '\\n');
`,
    'web/page.ts': 'export const page = 1;\n',
    'src/a.ts': 'export const a = 1;\n',
    'tests/a.test.ts': "import { a } from '../src/a.js';\nexport const seen = a;\n",
    'tests/b.test.ts': 'export const b = 1;\n',
    'tests/c.test.ts': 'export const c = 1;\n',
    'tests/d.test.ts': 'export const d = 1;\n',
    'tests/e.test.ts': 'export const e = 1;\n',
    'tests/f.test.ts': '// unit:proof-f\nexport const f = 1;\n',
  };
  const { root } = await gitRepo({ label, files });
  const run: ChildRun = async (command, args, { wrapper: _wrapper, ...options } = {}) => {
    if (command === 'npm' && args[0] === 'ci') {
      mkdirSync(join(options.cwd!, 'node_modules', 'dep'), { recursive: true });
      writeFileSync(join(options.cwd!, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
      return 'added 1 package';
    }
    return defaultChildRun(command, args, options);
  };
  return { root, base, run };
}

const commitAndMerge = async (root: string, edits: Record<string, string>) => {
  const tip = git(root, 'rev-parse', 'main');
  git(root, 'checkout', '-q', '-b', `head-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`, tip);
  for (const [path, content] of Object.entries(edits)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); }
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'change');
  const head = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-q', '--detach', tip);
  const merged = await trialMerge(async args => git(root, ...args), { head, baseTip: tip });
  assert.ok('mergeSha' in merged);
  git(root, 'update-ref', 'refs/heads/main', merged.mergeSha);
  return { tip, mergeSha: merged.mergeSha };
};

const specOf = (repo: Awaited<ReturnType<typeof plainRepository>>, overrides: Partial<TrialRunSpec> = {}): TrialRunSpec =>
  ({ version: 1, key: gateTrialKey, head: repo.mergeSha, mergeSha: repo.mergeSha, baseTip: null, changedFiles: ['file'], proofs: [], e2eProofs: [],
    reproduce: false, cores: 2, boundOnly: true, reason: 'batch gate check', timeoutMs: 120_000, root: repo.root, base: repo.base, hidden: [], startedAt: new Date().toISOString(), ...overrides });

/** One detached trial run, launched as the batch gate launches one; answers what its result.json holds. */
async function trialRun(runsRoot: string, spec: TrialRunSpec) {
  const handle = launchTrialRun({ runsRoot, pollMs: 100, spec });
  await until(() => existsSync(join(handle.directory, 'result.json')), `the trial run of ${spec.root} writes result.json (${spec.reason})`, 240_000, 100);
  return JSON.parse(readFileSync(join(handle.directory, 'result.json'), 'utf8')) as Reported;
}

const servePort = 20000 + (process.pid % 20_000);
const shown = { id: 'shown', title: 'The served head answers', target: 'any', required: false, steps: [
  { kind: 'http', method: 'GET', path: '/', status: 200, expect: [{ path: 'message', equals: 'served' }] },
  // A step that takes a second, so the case's own seconds are above zero whatever the machine's speed.
  { kind: 'command', name: 'it settles', run: 'sleep 1' },
] };

/** A checkout that serves itself and holds one case, run on this machine as the daily served run runs its cases: no container. */
async function hostedCase(label: string) {
  const directory = await temporaryDirectory(label), worktree = join(directory, 'checkout'), home = join(directory, 'home'), temporary = join(directory, 'tmp');
  await mkdir(join(worktree, 'e2e/cases'), { recursive: true }); await mkdir(home); await mkdir(temporary);
  const files = {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { test: 'node --eval 0' } }),
    'mainworks.json': JSON.stringify({ e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'node serve.js', url: `http://127.0.0.1:${servePort}`, readySeconds: 20 } } }),
    'serve.js': `require('node:http').createServer((request, response) => { response.writeHead(200, {'Content-Type':'application/json'}); response.end(JSON.stringify({ message: 'served' })); }).listen(${servePort}, '127.0.0.1');\n`,
    'e2e/cases/shown.json': JSON.stringify(shown),
  };
  for (const [file, text] of Object.entries(files)) await writeFile(join(worktree, file), text);
  const { serve } = declaredServeFromText(files['mainworks.json']);
  assert.ok(serve, 'the checkout declares the serve its case runs against');
  const [outcome] = await runTrialE2eGroup(serve, ['e2e:shown'], { worktree, mergeSha: 'c'.repeat(40), proofs: ['e2e:shown'],
    env: { PATH: process.env.PATH!, HOME: home, TMPDIR: temporary }, scratch: directory, budgetMs: 120_000,
    holds: async path => existsSync(join(worktree, path)), log: () => {} });
  assert.ok(outcome, 'the case ran');
  return { outcome };
}

const round1 = (value: number) => Math.round(value * 10) / 10;

test('e2e:trial-cost-report — every trial\'s result.json lists each case with why it was selected, whether it ran or was reused and its seconds, and lead status sums the last 24 h per merged item', { timeout: 600_000 }, async () => {
  // 1. Real merge trials with selection, test-result cache (run + reused), bound proof and path-matched browser check.
  const selectable = await selectableRepository('trial-cost-select');
  const firstCommit = await commitAndMerge(selectable.root, { 'web/page.ts': 'export const page = 2;\n' });
  const firstTrial = await runMergeTrial({
    root: selectable.root, base: selectable.base, mergeSha: firstCommit.mergeSha, baseTip: firstCommit.tip,
    changedFiles: ['web/page.ts'], proofs: [], proofFiles: [], timeoutMs: 120_000, key: 'GY-1', groupSize: 10,
    caches: true, environment: { PATH: process.env.PATH! }, run: selectable.run, retries: 0, secretScan: false,
  });
  assert.equal(firstTrial.build, 'pass', firstTrial.logTail);
  const firstReported = reportedCases(firstTrial.cases ?? [], firstTrial.e2e, [], 'affected tests');
  const byName = (list: typeof firstReported) => new Map(list.map(entry => [entry.case, entry]));
  const firstMap = byName(firstReported);
  assert.equal(firstMap.get('browser-tests/')?.ran, 'run', 'path-matched check is listed as run');
  assert.equal(firstMap.get('browser-tests/')?.reason, 'path match', 'path-matched check keeps its selection reason');
  assert.ok((firstMap.get('browser-tests/')?.seconds ?? 0) > 0, 'path-matched check records its seconds');
  assert.deepEqual(firstMap.get('tests/a.test.ts'), { case: 'tests/a.test.ts', reason: 'affected tests', ran: 'run', seconds: 0.6 });
  assert.deepEqual(firstMap.get('tests/f.test.ts'), { case: 'tests/f.test.ts', reason: 'affected tests', ran: 'run', seconds: 0.1 });

  // Second trial: src/a.ts changed (tests/a runs); tests/b..e are reused from the test-result cache;
  // tests/f is bound as a proof so it runs despite being cached, under the 'bound proof' reason.
  const secondCommit = await commitAndMerge(selectable.root, { 'src/a.ts': 'export const a = 2;\n' });
  const secondTrial = await runMergeTrial({
    root: selectable.root, base: selectable.base, mergeSha: secondCommit.mergeSha, baseTip: secondCommit.tip,
    changedFiles: ['src/a.ts'], proofs: ['unit:proof-f'], proofFiles: ['tests/f.test.ts'], timeoutMs: 120_000, key: 'GY-2', groupSize: 10,
    caches: true, environment: { PATH: process.env.PATH! }, run: selectable.run, retries: 0, secretScan: false,
  });
  assert.equal(secondTrial.build, 'pass', secondTrial.logTail);
  const secondReported = reportedCases(secondTrial.cases ?? [], secondTrial.e2e, [], 'affected tests');
  const secondMap = byName(secondReported);
  assert.equal(secondMap.has('browser-tests/'), false, 'unchanged web/ does not select browser-tests/');
  assert.deepEqual(secondMap.get('tests/a.test.ts'), { case: 'tests/a.test.ts', reason: 'affected tests', ran: 'run', seconds: 0.6 }, 'changed test runs with its seconds');
  for (const cached of ['tests/b.test.ts', 'tests/c.test.ts', 'tests/d.test.ts', 'tests/e.test.ts']) {
    assert.deepEqual(secondMap.get(cached), { case: cached, reason: 'affected tests', ran: 'reused', seconds: 0 }, `${cached} is reported reused from the test-result cache`);
  }
  assert.deepEqual(secondMap.get('tests/f.test.ts'), { case: 'tests/f.test.ts', reason: 'bound proof', ran: 'run', seconds: 0.1 }, 'bound proof runs despite cache under bound proof reason');

  // 2. Batch gate passes distinct selection reasons for the batch check and its rerun.
  const gateReasons: string[] = [];
  let flakyAttempt = 0;
  const gateTip = 'b'.repeat(40), gateBase = 'a'.repeat(40);
  const gateReads = {
    baseBranch: 'main', now: () => 1_700_000_000_000, fetch: async () => gateTip, merge: async () => { throw new Error('unused'); },
    push: async () => 'pushed' as const, holds: async () => false, record: async () => {},
    git: async (args: string[]) => args[0] === 'ls-tree' ? 'flaky.json\n' : args[0] === 'show' && args[1]?.endsWith('mainworks.json') ? JSON.stringify({ gate: { core: ['flaky'] } }) : '',
    trial: async (_sha: string, _files: readonly string[], item: { reason?: string; criteria: { proofs: string[] }[] }) => {
      gateReasons.push(item.reason ?? '');
      const fail = ++flakyAttempt === 1;
      return { build: 'pass' as const, tests: { passed: 0, failed: [], files: 0 }, durationMs: 10, logTail: '', files: [], proofs: {},
        e2e: [{ proof: 'e2e:flaky', case: 'flaky', executed: 1, failed: fail ? 1 : 0, durationMs: 200, ...(fail ? { failingStep: 'step 1 failed' } : {}) }] };
    },
  };
  const gateOutcome = await runGate({ ...batchGatePorts(gateReads as never, []), landings: async () => [], files: async () => [], file: async () => ({ item: 'GY-99' }), checkpoint: async () => {} }, bootstrapGate('owner/repo', gateBase));
  assert.equal(gateOutcome.outcome, 'verified');
  assert.deepEqual(gateReasons, ['batch gate check', 'batch gate rerun'], 'batch gate labels the initial check and its rerun with their own selection reasons');

  // 3. Real detached trial runs write result.json (cases, reason, ran, seconds, cores, wallMs) including a no-verdict run and distinct median vs p90.
  const repo = await plainRepository('trial-cost-report'), runsRoot = trialRunsDirectory(repo.root);
  const [nothing, sweep1, rerun1, pair, triple, noVerdict] = await Promise.all([
    trialRun(runsRoot, specOf(repo, { e2eProofs: [], reason: 'batch gate check' })),
    trialRun(runsRoot, specOf(repo, { e2eProofs: ['e2e:absent'], reason: 'catalog sweep' })),
    trialRun(runsRoot, specOf(repo, { e2eProofs: ['e2e:absent'], reason: 'batch gate rerun' })),
    trialRun(runsRoot, specOf(repo, { e2eProofs: ['e2e:absent', 'e2e:extra-a'], reason: 'batch gate check' })),
    trialRun(runsRoot, specOf(repo, { e2eProofs: ['e2e:absent', 'e2e:extra-b', 'e2e:extra-c'], reason: 'catalog sweep' })),
    trialRun(runsRoot, specOf({ ...repo, root: join(repo.root, 'no-such-repository') }, { e2eProofs: ['e2e:absent'], reason: 'batch gate check' })),
  ]);
  assert.equal(nothing.ok, true, JSON.stringify(nothing.error));
  assert.deepEqual(nothing.run?.cases, [], 'a trial that selected no case lists none');
  assert.deepEqual(sweep1.run?.cases, [{ case: 'absent', reason: 'catalog sweep', ran: 'not run', seconds: 0 }]);
  assert.deepEqual(rerun1.run?.cases, [{ case: 'absent', reason: 'batch gate rerun', ran: 'not run', seconds: 0 }]);
  assert.equal(sweep1.cores, 2, 'the run records the cores it was bound to');
  assert.ok(sweep1.wallMs > 0, 'the run records how long it ran');
  assert.equal(noVerdict.ok, false, 'a trial of a repository that does not exist reaches no verdict');
  assert.ok(noVerdict.wallMs > 0 && noVerdict.cores === 2, 'a run with no verdict still records its time and cores');

  // An in-progress run (spec.json only, no result.json yet) is ignored by trialCostSummary.
  const inProgressDir = join(runsRoot, 'in-progress-run');
  await mkdir(inProgressDir, { recursive: true });
  await writeFile(trialRunFiles(inProgressDir).spec, `${JSON.stringify(specOf(repo, { e2eProofs: ['e2e:unfinished'] }))}\n`);

  // 4. A real served E2E case carries its own seconds, and reportedCases deduplicates proofs while keeping per-case reasons.
  const { outcome } = await hostedCase('trial-cost-shown');
  assert.equal(outcome.executed, 1, JSON.stringify(outcome.failingStep ?? ''));
  assert.equal(outcome.failed, 0);
  const shownSeconds = caseSeconds(outcome.durationMs);
  assert.ok(shownSeconds > 0, 'the served case took its own seconds');
  assert.deepEqual(
    reportedCases([{ case: 'tests/f.test.ts', reason: 'bound proof', ran: 'run', seconds: 0.1 }], [outcome], ['e2e:shown', 'e2e:shown'], 'merge trial'),
    [
      { case: 'tests/f.test.ts', reason: 'bound proof', ran: 'run', seconds: 0.1 },
      { case: 'shown', reason: 'merge trial', ran: 'run', seconds: shownSeconds },
    ],
    'reportedCases preserves narrower per-case reasons and lists each e2e case once with its seconds',
  );

  // 5. One item merged in the last 24 h, and one a day before that: verdict case counts are [0, 1, 1, 2, 3] -> median 1, p90 3.
  const mergedAt = [new Date().toISOString(), new Date(Date.now() - 25 * 3_600_000).toISOString()];
  const runs = [nothing, sweep1, rerun1, pair, triple, noVerdict];
  const coreHours = round1(runs.reduce((sum, run) => sum + run.cores * run.wallMs, 0) / 3_600_000);
  const summary = trialCostSummary(runsRoot, mergedAt, Date.now());
  assert.ok(summary, 'the finished trials in the last 24 h are summed');
  assert.deepEqual({ ...summary!, costliest: summary!.costliest.map(entry => entry.case), line: undefined }, {
    trials: 6, withoutVerdict: 1, coreHours, merges: 1, coreHoursPerMergedItem: coreHours,
    casesPerTrial: { median: 1, p90: 3 }, costliest: ['absent', 'extra-a', 'extra-b', 'extra-c'], line: undefined,
  }, 'every finished run is counted, the in-progress run is skipped, median differs from p90, and the merge a day ago is left out');
  assert.deepEqual(summary!.costliest[0], { case: 'absent', seconds: 0, selected: 4, reasons: { 'catalog sweep': 2, 'batch gate rerun': 1, 'batch gate check': 1 } });

  // 6. Lead status carries the same figure and one line naming it, over its snapshot's delivered items.
  const { config } = await loopConfigWithToken('trial-cost-report-lead', { repository: 'test/repository', cliPath: '/bin/mainworks', hostId: 'test-host', masterAgentName: 'master' });
  const delivered = (key: string, at: string) => workFixture({ key, title: 'Delivered change', stage: 'done', delivery: { mergedAt: at, mergeSha: 'e'.repeat(40), authorizationRevision: 1 } });
  const snapshot = { work: [delivered('GY-2', mergedAt[0]!), delivered('GY-3', mergedAt[1]!)], now: new Date().toISOString() };
  const status = await masterStatusReport(repo.root, config, async () => snapshot, async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
  const trialCost = (status as unknown as { trialCost: NonNullable<ReturnType<typeof trialCostSummary>> }).trialCost;
  assert.ok(trialCost, 'lead status shows the trial compute it summed');
  assert.deepEqual({ ...trialCost, costliest: trialCost.costliest.map(entry => entry.case), line: undefined }, { ...summary!, costliest: ['absent', 'extra-a', 'extra-b', 'extra-c'], line: undefined });
  assert.match(trialCost.line, /^[\d.]+ core-hours per merged item over 1 merged item \(6 trials spent [\d.]+ core-hours, 1 without a verdict\); 1 case per trial at the median, 3 at p90; costliest: absent 0 s over 4 selections/, trialCost.line);

  // Zero merges in the window still summarizes trials with null coreHoursPerMergedItem; a day later nothing is in the window.
  const noMerges = trialCostSummary(runsRoot, [], Date.now());
  assert.equal(noMerges?.coreHoursPerMergedItem, null, 'zero merges yields null coreHoursPerMergedItem');
  assert.match(noMerges!.line, /^No merged item in the last 24 h, so no core-hours per merged item/);
  assert.equal(trialCostSummary(runsRoot, [new Date().toISOString()], Date.now() + 25 * 3_600_000), null, 'runs and merges outside the last 24 h sum to nothing');
});

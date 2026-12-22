import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runMergeTrial, type MergeTrialInput } from '../src/merge-writer/executor.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { trialHarness } from '../src/merge-writer/trial-container.js';
import { catalogHosts, type HostReading } from '../src/merge-writer/remote-shards.js';
import type { TrialE2eCase } from '../src/merge-writer/e2e-trial.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { writeMachines } from '../src/master/verification-slots.js';
import { bootstrapGate, runGate, type GatePorts } from '../src/batch-gate.js';
import { loadMasterConfig, masterSettingsFromArgs, saveMasterSettings } from '../src/master/config.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import { listen } from './helpers/http-server.js';
import { loopConfig, loopConfigWithToken, loopEffects } from './helpers/loop-fixture.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { daemonEffects } from '../src/daemon/effects-production.js';
import { loadCase, type CaseFile } from '../src/e2e/case.js';
import { runCases } from '../src/e2e/runner.js';
import blockedGuide from '../src/guide/blocked.js';
import { buildFamily } from '../src/model/landability.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import type { Engine } from '../src/engine.js';
import type { Work } from '../src/model.js';

// GY-5786: a Builder's `mainworks check trial` keeps to a time budget. Past it no e2e case starts: the case running
// finishes and each case left is reported "deferred to merge trial", which runs it for that head before the batch
// verifies. A case that fails and passes on its retry is set aside on its own as flaky, and the check passes; one
// failing every time fails the check as before. The budget is `lead config builderCheckBudgetMinutes` (5 by default).
// The build machine is a stub, as in tests/builder-trial-check.test.ts: the trial the loop places there runs here.

const cli = new URL('../bin/mainworks.mjs', import.meta.url).pathname;
const worker = { id: 'worker', role: 'worker' as const }, operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
const adminToken = 'admin-test-token-0123456789abcdef0123456';
const opAgentToken = 'op-agent-test-token-0123456789abcdef0123';
const credentials = [{ ...operator, token: adminToken }, { ...worker, token: 'worker-test-token' }, { id: 'host', role: 'coordinator' as const, token: 'host-test-token' }];
let engine: Engine, url = '';
useTestStore('builder-check-budget', { leaseSeconds: 600, principals: [operator, ...credentials], credentials, builderCheck: 'required' }, ctx => { ({ engine, url } = ctx); engine.gitRunner = null; });

const build = 'gy-compute@build-a';
/** What the session's git was given to trust a checkout its user does not own; the CLI child reads the head with the same git. */
const gitTrust = Object.fromEntries(['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
const caseFile = (id: string, run: string | readonly string[]) => JSON.stringify({ id, title: id, tags: ['api'], target: 'any', required: false, steps: (Array.isArray(run) ? run : [run]).map((cmd, i) => ({ kind: 'command', name: Array.isArray(run) ? `step ${i + 1}` : 'its one step', run: cmd, timeoutSeconds: 60 })) });
/** `pause.mjs ID MS LOG`: notes the moment its case started in LOG, then takes about MS. */
const pauseScript = `import { appendFileSync } from 'node:fs';
const [id, ms, log] = process.argv.slice(2);
appendFileSync(log, id + ' ' + Date.now() + '\\n');
setTimeout(() => {}, Number(ms));
`;

/** A head holding `cases` (id → its command step or steps) for an item proving `proofs`, with `core` as the release cases it reaches; `check` runs the real `check trial` on it under `budgetMs`. */
async function budgeted(label: string, options: { cases: Record<string, string | readonly string[]>; proofs: string[]; core?: string[]; files?: Record<string, string>; budgetMs: number; servedCommit?: false }) {
  const root = await temporaryDirectory(label, process.cwd());
  const slots = await temporaryDirectory('slots', root), base = await temporaryDirectory('trials', root);
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: build, away: false, cores: 6, busy: 0, celsius: 40 }]);
  // The served head answers /healthz with its commit, as a served release does (not at all when `servedCommit` is false).
  const served = await listen((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/healthz' && options.servedCommit !== false) { response.end(JSON.stringify({ commit: 'a'.repeat(40) })); return; }
    response.statusCode = 404; response.end('{}');
  });
  let work = await lifecycle(engine, operator, { type: 'feature', title: `Budgeted check ${label}`, criteria: [{ id: 'AC-1', text: 'Its cases pass', proofs: options.proofs }] }, { claim: worker });
  // Each world's pump takes only its own checks: the control plane hands a queued check to the loop naming its workspace's host.
  const host = `budget-${label}`;
  const coordinator = await temporaryDirectory('coordinator', root), branch = `mainworks/${work.key.toLowerCase()}-1`, repository = join(root, 'worker');
  await gitRepo({ root: coordinator, files: {} });
  git(coordinator, 'worktree', 'add', '-qb', branch, repository);
  writeFileSync(join(repository, '.gitignore'), '.mainworks/\n');
  writeFileSync(join(repository, 'pause.mjs'), pauseScript);
  writeFileSync(join(repository, 'mainworks.json'), mergeGateConfigFixture([{ check: 'noop', command: 'node -e 0' }], { top: { gate: { core: options.core ?? [] } } }));
  mkdirSync(join(repository, 'e2e', 'cases'), { recursive: true });
  for (const [id, run] of Object.entries(options.cases)) writeFileSync(join(repository, 'e2e', 'cases', `${id}.json`), caseFile(id, run));
  for (const [path, text] of Object.entries(options.files ?? {})) { mkdirSync(dirname(join(repository, path)), { recursive: true }); writeFileSync(join(repository, path), text); }
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'a head with budgeted cases');
  const head = git(repository, 'rev-parse', 'HEAD');
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host, path: repository, branch }, randomUUID());

  const run: ChildRun = async (command, args, options = {}) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    const script = args.find(arg => arg.endsWith('.mjs') && !arg.includes('loader'));
    if (script?.includes('/e2e-')) writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, process.cwd()));
    return defaultChildRun(command, args.map(arg => arg.replaceAll(trialHarness, process.cwd())), { ...options, wrapper: undefined });
  };
  const placed: MergeTrialInput[] = [];
  let startedAt = 0, endedAt = 0;
  const onBuildMachine = (input: MergeTrialInput) => {
    placed.push(input);
    return runMergeTrial({ ...input, trialHost: undefined, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] }, e2eOrigins: Object.fromEntries(Object.keys(options.cases).map(id => [id, served.url])) });
  };
  let budgetMs = options.budgetMs;
  const pump = workerVerificationPump(coordinator, () => host, (path, body) => apiOk(url, 'host-test-token', path, { method: 'POST', body }), () => base, undefined, undefined,
    async request => { startedAt = Date.now(); try { return await runBuilderTrial({ ...request, slots, pollMs: 20, trial: onBuildMachine }); } finally { endedAt = Date.now(); } },
    undefined, () => budgetMs);
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  /** The real `mainworks check trial` on this head, under `budget` (the world's own unless given). */
  const check = async (budget?: number) => {
    budgetMs = budget ?? options.budgetMs;
    const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, MAINWORKS_URL: url, MAINWORKS_TOKEN: 'worker-test-token', ...gitTrust };
    return defaultChildRun(process.execPath, [cli, 'check', 'trial'], { cwd: repository, env, timeoutMs: 240_000 })
      .then(out => ({ code: 0, out }), (error: any) => ({ code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` }));
  };
  return {
    check, placed, head, work,
    item: async () => (await engine.store.list()).find(entry => entry.id === work.id)!,
    ranFor: () => endedAt - startedAt, startedAt: () => startedAt,
    close: async () => { clearInterval(pumping); await served.close(); },
  };
}

/** `flaky.mjs MARKER`: fails the first time it runs and passes each time after, as a flaky step does inside one check. */
const flakyScript = `import { existsSync, writeFileSync } from 'node:fs';
const marker = process.argv[2];
if (existsSync(marker)) process.exit(0);
writeFileSync(marker, 'failed once');
console.log('the wobbly step failed its first attempt');
process.exit(1);
`;
/** `broken.mjs LOG`: notes an attempt and fails, every time. */
const brokenScript = `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2], 'attempt\\n');
console.log('the broken step failed');
process.exit(1);
`;
const started = async (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => { const [id, at] = line.split(' '); return { id, at: Number(at) }; }) : []);

test('integration:builder-check-budget — AC-1: a Builder check whose cases exceed its budget finishes within the budget plus one case, reports the cases it never reached as deferred to merge trial and passes; the merge trial of that head runs exactly those cases before the item can stay landed', { timeout: 180_000 }, async t => {
  const caseMs = 8_000, budgetMs = 10_000, log = join(await temporaryDirectory('builder-check-budget-starts'), 'started'), ids = ['slow-one', 'slow-two', 'slow-three'];
  const pause = (id: string) => `node pause.mjs ${id} ${caseMs} ${log}`;
  const world = await budgeted('builder-check-budget', { cases: Object.fromEntries(ids.map(id => [id, pause(id)])), proofs: ['e2e:slow-one'], core: ['slow-two', 'slow-three'], budgetMs });
  t.after(() => world.close());
  const result = await world.check();

  // The check selected the item's case and the two release cases it reaches; its run carries the budget's deadline.
  assert.deepEqual(world.placed[0]?.e2eProofs, ids.map(id => `e2e:${id}`));
  assert.ok(world.placed[0]?.caseDeadline !== undefined, 'the run carries the deadline no case starts after');

  // Cases ran in order until the budget ran out; the one running then finished, and no case started after the deadline.
  // (How far the check's own start took off the budget varies with the machine's load, so which cases ran is a prefix of the three.)
  const starts = await started(log), beganAt = world.startedAt();
  assert.ok(starts.length >= 1, `at least one case ran: ${JSON.stringify(starts)}`);
  assert.deepEqual(starts.map(entry => entry.id), ids.slice(0, starts.length), 'the cases ran in order until the budget ran out');
  for (const entry of starts) assert.ok(entry.at < beganAt + budgetMs, `${entry.id} started ${entry.at - beganAt} ms into a ${budgetMs} ms budget`);
  const last = starts.at(-1)!;
  assert.ok(last.at + caseMs >= beganAt + budgetMs, `the last case to start was still running when the budget ran out: it started ${last.at - beganAt} ms in and takes ${caseMs} ms`);
  // ...so the check ended within the budget plus that one case (and its own start and cleanup).
  const ranFor = world.ranFor();
  t.diagnostic(`the check took ${ranFor} ms under a ${budgetMs} ms budget; its first case started ${starts[0]!.at - beganAt} ms in and each case takes ${caseMs} ms`);
  assert.ok(ranFor < budgetMs + caseMs + 5_000, `the check took ${ranFor} ms; its budget was ${budgetMs} ms and its one running case ${caseMs} ms`);
  const reached = starts.map(entry => `e2e:${entry.id}`), unreached = ids.map(id => `e2e:${id}`).filter(proof => !reached.includes(proof));
  assert.ok(unreached.length >= 1, `the cases exceeded the budget: ${unreached.join(', ')} never started`);

  // It passed, and each case it never reached is reported as deferred to the merge trial; a case that ran is not.
  assert.equal(result.code, 0, result.out);
  for (const proof of unreached) assert.ok(result.out.includes(`DEFERRED ${proof.replace(':', ' case ')}: deferred to merge trial`), `${proof} is reported deferred: ${result.out}`);
  for (const proof of reached) assert.ok(!result.out.includes(`DEFERRED ${proof.replace(':', ' case ')}`), `${proof} ran, so it is not reported deferred`);
  assert.doesNotMatch(result.out, /FAILED/);
  assert.match(result.out, new RegExp(`trial check passed on ${world.head.slice(0, 12)} on ${build}; ${unreached.length} case\\(s\\) deferred to merge trial; no proof recorded, the merge trial still decides`));
  const item = await world.item();
  assert.deepEqual(item.passedTrialCheck, { head: world.head, host: build, at: item.passedTrialCheck?.at, deferred: unreached }, 'the pass keeps the cases it handed to the merge trial');

  // The merge trial of that head: the batch gate's run for the batch holding its landing. Main's gate no longer lists
  // the slow cases as core, so only the hand-off makes it run those the check never reached.
  const verified = 'a'.repeat(40), tip = 'b'.repeat(40);
  const mergeTrial = async (landing: ServeLanding, failing: readonly string[]) => {
    const ran: string[][] = [];
    const ports = { now: () => Date.now(), fetch: async () => tip, files: async () => [], landings: async () => [landing],
      catalog: async () => ['slow-one', 'slow-two', 'slow-three', 'smoke'], core: async () => ['smoke'],
      run: async (commit: string, checks: readonly string[]) => { ran.push([...checks]); return checks.filter(check => failing.includes(check) && commit === tip); },
      revert: async () => ({ revertSha: 'd'.repeat(40) }), file: async () => undefined };
    return { ran, outcome: await runGate(ports as GatePorts, bootstrapGate('owner/project', verified)) };
  };
  const landed = { sha: 'c'.repeat(40), before: verified, subject: `Merge ${item.key}: Budgeted check`, item } as ServeLanding;
  const passing = await mergeTrial(landed, []);
  assert.equal(passing.outcome.outcome, 'verified');
  assert.deepEqual(passing.ran, [['build', 'e2e:slow-one', ...unreached, 'e2e:smoke']], 'the merge trial runs exactly the deferred cases for this head, beside what it always runs');
  // A head whose check deferred nothing hands nothing over.
  const { deferred: _deferred, ...checked } = item.passedTrialCheck!;
  const nothingOwed = await mergeTrial({ ...landed, item: { ...item, passedTrialCheck: checked } }, []);
  assert.deepEqual(nothingOwed.ran, [['build', 'e2e:slow-one', 'e2e:smoke']], 'a check that reached every case adds none');
  // A deferred case that fails there takes the landing back out: the item does not stay landed on it.
  const broken = await mergeTrial(landed, [unreached[0]!]);
  assert.equal(broken.outcome.outcome, 'reverted');
  assert.equal(broken.outcome.outcome === 'reverted' && broken.outcome.check, unreached[0]);
  assert.equal(broken.outcome.outcome === 'reverted' && broken.outcome.culprit, item.key);
});

test('integration:builder-check-budget — AC-1: a Builder check whose cases fit its budget runs every case and defers none; a check repeated on the same head replaces what the one before deferred', { timeout: 180_000 }, async t => {
  const log = join(await temporaryDirectory('builder-check-budget-fits-starts'), 'started');
  const pause = (id: string) => `node pause.mjs ${id} 700 ${log}`;
  const world = await budgeted('builder-check-budget-fits', { cases: { 'quick-one': pause('quick-one'), 'quick-two': pause('quick-two'), 'quick-three': pause('quick-three') }, proofs: ['e2e:quick-one'], core: ['quick-two', 'quick-three'], budgetMs: 60_000 });
  t.after(() => world.close());
  // A budget already spent when its cases would start defers every one, and the check still passes.
  const spent = await world.check(0);
  assert.equal(spent.code, 0, spent.out);
  assert.match(spent.out, /3 case\(s\) deferred to merge trial/);
  assert.deepEqual((await world.item()).passedTrialCheck?.deferred, ['e2e:quick-one', 'e2e:quick-two', 'e2e:quick-three']);
  assert.deepEqual(await started(log), [], 'no case started');

  // The same head checked again inside the budget runs every case and hands nothing over: the earlier deferrals are gone.
  const result = await world.check();
  assert.deepEqual((await started(log)).map(entry => entry.id).sort(), ['quick-one', 'quick-three', 'quick-two'], `every case ran: ${result.out}`);
  assert.doesNotMatch(result.out, /DEFERRED|FLAKY|FAILED/);
  assert.match(result.out, new RegExp(`trial check passed on ${world.head.slice(0, 12)} on ${build}; no proof recorded, the merge trial still decides`));
  const item = await world.item();
  assert.equal(item.passedTrialCheck?.head, world.head);
  assert.equal(item.passedTrialCheck?.deferred, undefined, 'a check that reached every case hands none over');
});

test('integration:builder-check-budget — AC-2: a case that fails then passes on its retry inside the check is set aside on its own as flaky and the check passes; a case failing every time fails the check as today', { timeout: 180_000 }, async t => {
  const marks = await temporaryDirectory('builder-check-budget-flaky-marks');
  const flakyWorld = await budgeted('builder-check-budget-flaky', { cases: { wobbly: `node flaky.mjs ${join(marks, 'wobbly')}`, steady: 'node -e 0' }, proofs: ['e2e:wobbly', 'e2e:steady'], budgetMs: 60_000, files: { 'flaky.mjs': flakyScript } });
  t.after(() => flakyWorld.close());
  const flaked = await flakyWorld.check();
  assert.equal(flaked.code, 0, flaked.out);
  assert.match(flaked.out, /FLAKY e2e case wobbly: step 1 its one step:[\s\S]*the wobbly step failed its first attempt[\s\S]*passed on retry/, 'the flaky case is reported on its own, with what failed');
  assert.match(flaked.out, /\[e2e\] steady done/, 'the case beside it ran once and passed; a passing step prints nothing more');
  assert.doesNotMatch(flaked.out, /FAILED|DEFERRED/);
  assert.match(flaked.out, new RegExp(`trial check passed on ${flakyWorld.head.slice(0, 12)} on ${build}; 1 flaky case; no proof recorded, the merge trial still decides`));
  const item = await flakyWorld.item();
  assert.equal(item.passedTrialCheck?.head, flakyWorld.head, 'a check whose flaky case passed on retry records its pass');

  // A case failing every time fails the check as today, and records nothing.
  const log = join(marks, 'attempts');
  const broken = await budgeted('builder-check-budget-broken', { cases: { broken: `node broken.mjs ${log}`, steady: 'node -e 0' }, proofs: ['e2e:broken', 'e2e:steady'], budgetMs: 60_000, files: { 'broken.mjs': brokenScript } });
  t.after(() => broken.close());
  const failed = await broken.check();
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /FAILED e2e case broken: step 1 its one step:[\s\S]*the broken step failed/);
  assert.doesNotMatch(failed.out, /FLAKY/);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2, 'the check retried it once inside the check');
  assert.match(failed.out, new RegExp(`trial check failed: 1 failure\\(s\\) on ${broken.head.slice(0, 12)} on ${build}; no proof recorded, the merge trial still decides`));
  assert.equal((await broken.item()).passedTrialCheck, undefined, 'a failing check records nothing');

  // A flaky case beside a failing one, on a head whose application reports no commit: the flaky one is still set aside (the
  // check serves the head itself, so the retry's pass needs no reported commit), and the failing one still fails the check.
  const mixed = await budgeted('builder-check-budget-mixed', { cases: { wobbly: `node flaky.mjs ${join(marks, 'mixed-wobbly')}`, broken: `node broken.mjs ${join(marks, 'mixed-attempts')}` }, proofs: ['e2e:wobbly', 'e2e:broken'], budgetMs: 60_000, servedCommit: false,
    files: { 'flaky.mjs': flakyScript, 'broken.mjs': brokenScript } });
  t.after(() => mixed.close());
  const both = await mixed.check();
  assert.equal(both.code, 1, both.out);
  assert.match(both.out, /FAILED e2e case broken: step 1/);
  assert.match(both.out, /FLAKY e2e case wobbly: step 1/);
  assert.match(both.out, /trial check failed: 1 failure\(s\) on [0-9a-f]{12} on gy-compute@build-a; 1 flaky case; no proof recorded, the merge trial still decides/);
});

test('unit:builder-check-budget — AC-3: the budget is a lead config field, 5 minutes by default, shown in lead status, and the loop hands it to each Builder check', { timeout: 60_000 }, async () => {
  const { config } = await loopConfigWithToken('builder-check-budget-token', { repository: 'owner/budget', hostId: 'lead-host', masterAgentName: 'mainworks-master-budget' });
  const root = join(await temporaryDirectory('builder-check-budget-config'), 'checkout');
  await gitRepo({ root, files: { 'src/app.ts': 'export const app = 1;\n' } });
  mkdirSync(join(root, '.mainworks'), { recursive: true });
  writeFileSync(join(root, '.mainworks', 'master.json'), JSON.stringify(config), { mode: 0o600 });
  const status = async () => masterStatusReport(root, await loadMasterConfig(root), async () => ({ work: [], now: new Date().toISOString() }), async () => { throw new Error('no git in the fixture'); });
  assert.equal((await loadMasterConfig(root)).run.builderCheckBudgetMinutes, 5, 'the default budget is 5 minutes');
  assert.equal((await status()).builderCheckBudgetMinutes, 5, 'lead status shows the default');

  // `lead config builderCheckBudgetMinutes=N` sets it; an empty value restores the default.
  const set = await saveMasterSettings(root, masterSettingsFromArgs(['builderCheckBudgetMinutes=9']));
  assert.deepEqual(set.changed, ['builderCheckBudgetMinutes']);
  assert.equal((await loadMasterConfig(root)).run.builderCheckBudgetMinutes, 9);
  assert.equal((await status()).builderCheckBudgetMinutes, 9, 'lead status shows the configured budget');
  await saveMasterSettings(root, masterSettingsFromArgs(['builderCheckBudgetMinutes=']));
  assert.equal((await loadMasterConfig(root)).run.builderCheckBudgetMinutes, 5);
  assert.equal((await status()).builderCheckBudgetMinutes, 5);
  for (const value of ['soon', '0', '1.5', '-3', '121']) assert.throws(() => masterSettingsFromArgs([`builderCheckBudgetMinutes=${value}`]), /builderCheckBudgetMinutes takes a whole number of minutes from 1 to 120/, value);

  // The loop's pump hands the budget to the Builder check it starts, read as it stands then.
  const jobs = [{ id: 'r1', host: 'lead-host', branch: 'main', baseBranch: 'main', work: { key: 'GY-1', criteria: [] }, input: { head: git(root, 'rev-parse', 'HEAD'), epoch: 1, mode: 'trial' } }];
  let asked!: (budgetMs: number | undefined) => void;
  const budgetOf = new Promise<number | undefined>(done => { asked = done; });
  const pump = workerVerificationPump(root, () => 'lead-host', async path => path === 'worker-verifications/take' ? jobs.splice(0) : {}, () => root, undefined, undefined,
    async request => { asked(request.budgetMs); return { head: request.head, host: '', passed: true, failures: [], output: '' }; }, undefined, () => 9 * 60_000);
  await pump();
  assert.equal(await budgetOf, 9 * 60_000, 'the check runs under the configured budget');
});

test('integration:builder-check-budget — a build machine\'s shard defers the cases its deadline keeps from starting and runs every case without one; a trial placed there hands the deadline to the shard', { timeout: 120_000 }, async () => {
  const marks = join(await temporaryDirectory('builder-check-budget-shard-marks'), 'ran');
  const step = (id: string) => `node mark.mjs ${marks} ${id}`;
  const { root } = await gitRepo({ label: 'builder-check-budget-shard', files: {
    'mainworks.json': JSON.stringify({ delivery: { mode: 'local', applications: [{ id: 'site', kind: 'static', directory: 'site' }] } }),
    'site/index.html': '<h1>fixture</h1>\n',
    'mark.mjs': "import { appendFileSync } from 'node:fs';\nappendFileSync(process.argv[2], process.argv[3] + ' ');\n",
    'e2e/cases/first.json': caseFile('first', step('first')), 'e2e/cases/second.json': caseFile('second', step('second')),
  } });
  const io = join(await temporaryDirectory('builder-check-budget-shard-io'), '');
  writeFileSync(join(io, 'list'), 'e2e/cases/first.json\ne2e/cases/second.json\n');
  const script = fileURLToPath(new URL('../scripts/e2e-shard.mjs', import.meta.url));
  const shard = async (records: string, ...extra: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), script, join(io, 'list'), join(io, records), '60000', 'none', ...extra], { cwd: root })
      .catch((error: { stdout?: string; stderr?: string }) => { throw new Error(`the shard exited: ${error.stdout ?? ''}${error.stderr ?? ''}`); });
    return { out: stdout, entries: readFileSync(join(io, records), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TrialE2eCase) };
  };
  const ran = async () => (existsSync(marks) ? readFileSync(marks, 'utf8') : '').trim();

  const whole = await shard('all');
  assert.deepEqual(whole.entries.map(entry => [entry.proof, entry.executed, entry.failed, entry.failingStep ?? null]), [['e2e:first', 1, 0, null], ['e2e:second', 1, 0, null]], `without a deadline every case runs: ${JSON.stringify(whole.entries)}`);
  assert.match(whole.out, /\[e2e\] served site at /, 'the shard served the head for its cases');
  assert.equal(await ran(), 'first second');
  await (await import('node:fs/promises')).rm(marks, { force: true });

  // A deadline already passed when the shard's cases begin: none starts, each is deferred, and the shard does not fail.
  const deferred = await shard('deferred', 'keep-going', `case-deadline=${Date.now() - 1}`);
  assert.deepEqual(deferred.entries.map(entry => [entry.proof, entry.executed, entry.failed, entry.deferred, entry.failingStep]),
    [['e2e:first', 0, 0, true, 'deferred to merge trial'], ['e2e:second', 0, 0, true, 'deferred to merge trial']], JSON.stringify(deferred.entries));
  assert.doesNotMatch(deferred.out, /served site/, 'a budget already spent is spent on no serving either');
  assert.equal(await ran(), '', 'no case started');

  // What a trial placed on a build machine sends its shard, and that the shard's `[e2e] steps:` summary reaches the trial log.
  const argvOf = async (caseDeadline?: number) => {
    const sent: string[][] = [], logged: string[] = [];
    const reading = (name: string): HostReading => ({ name, cores: 8, busy: 0, steal: 0, celsius: 50, limit: 92, away: false });
    const run: ChildRun = async (command, args) => {
      if (command === 'ssh' && args.includes('-G')) return 'hostname box\nuser gy-compute\n';
      if (command === 'docker' && args[0] === 'image') return `sha256:${'a'.repeat(64)}`;
      if (command === 'git') return 'a'.repeat(40);
      if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run ')) return 'run trial-budget';
      const payload = command === 'sh' ? /printf '%s' '([^']+)'/.exec(args[1] ?? '') : null;
      if (payload) {
        const body = JSON.parse(payload[1]!) as { argv: string[]; nonce?: string };
        sent.push(body.argv);
        const record = JSON.stringify({ proof: 'e2e:alpha', case: 'alpha', executed: 1, failed: 0 });
        return body.nonce ? `[e2e] steps: 53 defined, 41 distinct\nmainworks-verdict:${body.nonce} ${JSON.stringify({ status: 0, records: `${record}\n` })}\n` : '';
      }
      return '';
    };
    const catalog = await catalogHosts({ root, commit: 'a'.repeat(40), image: 'mainworks-trial:local', hosts: ['gy-compute@box'], keepGoing: true, ...(caseDeadline === undefined ? {} : { caseDeadline }),
      deadline: Date.now() + 40 * 60_000, run, read: async () => [reading('local'), reading('gy-compute@box')], onLog: line => logged.push(line) });
    try { await catalog.run('gy-compute@box', 1, ['e2e:alpha']); } finally { await catalog.close(); }
    return { argv: sent[0]!, logged };
  };
  assert.deepEqual((await argvOf()).argv.slice(-2), ['none', 'keep-going'], 'a gate trial\'s shard is sent no case deadline');
  const deadline = Date.now() + 60_000;
  const budgetedShard = await argvOf(deadline);
  assert.deepEqual(budgetedShard.argv.slice(-3), ['none', 'keep-going', `case-deadline=${deadline}`], 'a Builder check\'s shard is sent the deadline');
  assert.ok(budgetedShard.logged.includes('[e2e] steps: 53 defined, 41 distinct'), `shard forwards defined and distinct step counts: ${JSON.stringify(budgetedShard.logged)}`);
});

test('unit:builder-check-budget — AC-4: pages-seeded-review runs browser-tests/seeded once and keeps the GY-5439 node test as its own step', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const loaded = await loadCase(repoRoot, 'e2e/cases/pages-seeded-review.json');
  const commands = loaded.definition.steps.filter(step => step.kind === 'command').map(step => step.run);
  assert.deepEqual(commands, [
    'npm run test:browser -- browser-tests/seeded',
    'node --import tsx tests/helpers/run-tests.ts tests/tests-read-indexed.test.ts',
  ]);
  assert.equal(commands.some(cmd => /browser-tests\/seeded\/[\w.-]+\.spec\.ts/.test(cmd)), false, 'no fragment re-runs an individual seeded spec');
});

test('integration:builder-check-budget — AC-5: a Builder check runs each identical independent command once across GY-5848-sized selection (53 defined steps), keeps stateful scripts/ steps per case, and handles retries cleanly', { timeout: 180_000 }, async t => {
  // Real `check trial` on a GY-5848-shaped 53-defined-step selection (two bound cases + reviews + smoke):
  // 12 + 6 + 11 + 24 = 53 defined steps, with 12 repeated independent commands (10 across cases, 2 parallel inside bound-one)
  // and 2 stateful `scripts/state.mjs` steps (not deduplicated) => 41 distinct steps, every distinct step runs once.
  const marks = join(await temporaryDirectory('builder-check-budget-ac5'), 'ran');
  const rec = (name: string) => `node rec.mjs ${marks} ${name}`;
  const shared = Array.from({ length: 5 }, (_, i) => rec(`shared-${i + 1}`));
  const stateCmd = `node scripts/state.mjs ${marks}`;
  const boundOne = [
    shared[0]!, shared[1]!, shared[0]!, shared[1]!, // 2 parallel duplicates inside one case
    stateCmd,
    ...Array.from({ length: 7 }, (_, i) => rec(`b1-${i + 1}`)),
  ]; // 12 steps
  const boundTwo = [
    shared[0]!, shared[2]!, shared[3]!, // 3 cross-case duplicates (shared-0 dup; shared-2, shared-3 first seen here)
    stateCmd,
    rec('b2-1'), rec('b2-2'),
  ]; // 6 steps
  const reviews = [
    shared[1]!, shared[2]!, shared[4]!, // 2 cross-case duplicates + shared-4 first seen here
    ...Array.from({ length: 8 }, (_, i) => rec(`rev-${i + 1}`)),
  ]; // 11 steps
  const smoke = [
    shared[0]!, shared[1]!, shared[2]!, shared[3]!, shared[4]!, shared[0]!, shared[3]!, // 7 duplicates across cases
    ...Array.from({ length: 17 }, (_, i) => rec(`smoke-${i + 1}`)),
  ]; // 24 steps
  assert.equal(boundOne.length + boundTwo.length + reviews.length + smoke.length, 53, 'GY-5848 selection shape has 53 defined steps');
  const recScript = "import { appendFileSync } from 'node:fs';\nappendFileSync(process.argv[2], process.argv[3] + '\\n');\n";
  const stateScript = "import { appendFileSync } from 'node:fs';\nappendFileSync(process.argv[2], 'state-script\\n');\n";
  const world = await budgeted('builder-check-budget-ac5', {
    cases: { 'bound-one': boundOne, 'bound-two': boundTwo, reviews, smoke },
    proofs: ['e2e:bound-one', 'e2e:bound-two'],
    core: ['reviews', 'smoke'],
    budgetMs: 120_000,
    files: { 'rec.mjs': recScript, 'scripts/state.mjs': stateScript },
  });
  t.after(() => world.close());
  const result = await world.check();
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /\[e2e\] steps: 53 defined, 41 distinct/, `check trial reports defined and distinct counts: ${result.out}`);
  const executed = readFileSync(marks, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(executed.length, 41, `every distinct step ran once (39 independent + 2 stateful scripts/): ${executed.length}`);
  assert.equal(executed.filter(name => name === 'state-script').length, 2, 'stateful scripts/ step ran once per case, never deduplicated');
  for (const name of ['shared-1', 'shared-2', 'shared-3', 'shared-4', 'shared-5', 'b1-1', 'b2-1', 'rev-1', 'smoke-1']) {
    assert.equal(executed.filter(entry => entry === name).length, 1, `${name} ran exactly once`);
  }

  // Retries + deduplication: a flaky shared step that passes on case 1's retry is cached as passing for case 2;
  // a deterministically broken shared step that fails both attempts in case 1 is cached as a confirmed failure for case 2.
  const mkCase = (id: string, commands: string[]): CaseFile => ({
    file: `e2e/cases/${id}.json`,
    definition: {
      id, title: id, description: id, tags: [], target: 'any', environment: 'any', required: false, secrets: [],
      steps: commands.map((run, i) => ({ kind: 'command' as const, name: `${id}-${i}`, run, timeoutSeconds: 30 })),
    },
  });
  const counts = new Map<string, number>();
  const retryReport = await runCases([mkCase('c1', ['cmd-flaky', 'cmd-broken']), mkCase('c2', ['cmd-flaky']), mkCase('c3', ['cmd-broken'])], {
    url: 'http://127.0.0.1:1', token: 't', retries: 1, caseDeadline: Date.now() + 60_000,
    hostEnvironment: { MAINWORKS_E2E_KEEP_GOING: '1' },
    fetcher: (async () => new Response('{}', { status: 200 })) as typeof fetch,
    processRunner: async (command) => {
      const n = (counts.get(command) ?? 0) + 1;
      counts.set(command, n);
      if (command === 'cmd-flaky') return { code: n === 1 ? 1 : 0, output: n === 1 ? 'flaked once' : 'ok', timedOut: false };
      return { code: 1, output: 'always broken', timedOut: false };
    },
  });
  assert.equal(counts.get('cmd-flaky'), 2, 'flaky step failed attempt 1, passed attempt 2, and was reused by c2 without re-running');
  assert.equal(counts.get('cmd-broken'), 2, 'broken step failed attempt 1 and attempt 2 in c1, and c3 reused the confirmed failure without re-running');
  assert.equal(retryReport.cases.find(c => c.id === 'c1')?.verdict, 'failed');
  assert.equal(retryReport.cases.find(c => c.id === 'c2')?.verdict, 'passed', 'c2 reused the passing retry result of cmd-flaky');
  assert.equal(retryReport.cases.find(c => c.id === 'c3')?.verdict, 'failed');
});

test('integration:builder-check-budget — AC-6: loop resubmit runs Builder trial check on the finished head, submits on pass with passedTrialCheck recorded, sends failing head to rework without looping, and retries host faults', { timeout: 120_000 }, async t => {
  assert.match(blockedGuide, /runs the Builder trial check on that same head and submits it on a pass/, 'blocked guide states the exact resubmit path');

  const root = await temporaryDirectory('builder-check-budget-ac6');
  const checkout = join(root, 'checkout');
  await gitRepo({ root: checkout, files: { 'README.md': '# Fixture\n' }, origin: true });
  const prevGitRunner = engine.gitRunner;
  const prevBaseBranch = engine.baseBranch;
  engine.gitRunner = gitRunnerFor(checkout);
  engine.baseBranch = 'main';
  t.after(() => { engine.gitRunner = prevGitRunner; engine.baseBranch = prevBaseBranch; });

  const opTokenFile = join(root, 'op-agent.token');
  writeFileSync(opTokenFile, `${opAgentToken}\n`, { mode: 0o600 });
  await apiOk(url, adminToken, 'operator-agents', { method: 'POST', body: { id: 'op-agent', displayName: 'Loop', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: opAgentToken, reason: 'resubmit rework on failed Builder check' } });
  const config = loopConfig({
    url, credentialFile: join(root, 'coord.token'), cliPath: cli, hostId: 'lead', masterAgentName: 'master',
    operatorAgent: { id: 'op-agent', credentialFile: opTokenFile },
    run: { builderCheckBudgetMinutes: 7, masterHeartbeatMinutes: 240 },
  });
  const coordinator = { id: 'host', role: 'coordinator' as const };
  const makeBlockedHead = async (name: string) => {
    const branch = `mainworks/${name}-1`, wt = join(root, name);
    git(checkout, 'worktree', 'add', '-q', '-b', branch, wt);
    writeFileSync(join(wt, `${name}.ts`), `export const ${name.replace(/-/g, '_')} = 1;\n`);
    git(wt, 'add', `${name}.ts`);
    git(wt, 'commit', '-q', '-m', `finished head ${name}`);
    const head = git(wt, 'rev-parse', 'HEAD');
    let work = await lifecycle(engine, operator, { type: 'bug', title: `Finished ${name}`, criteria: [{ id: 'AC-1', text: 'Passes', proofs: ['e2e:builder-check-budget'] }] }, { claim: worker, workspace: { host: 'lead', path: wt, branch } });
    work = await engine.execute(worker, 'blocked', work.id, { epoch: 1, reason: 'complete failed: host fault', finishedHead: head }, randomUUID());
    work = await engine.execute(operator, 'unblock', work.id, { reason: 'host recovered' }, randomUUID());
    return { work, head };
  };
  const readItem = async (id: string) => (await engine.store.list()).find(entry => entry.id === id)!;
  const runOneCycle = async (work: Work, builderTrial: Parameters<typeof daemonEffects>[2]['builderTrial'], state = emptyDaemonState(config)) => {
    const mutate = async (path: string, data: unknown) => {
      const [, id, command] = path.split('/');
      return engine.execute(coordinator, command as never, id, data, randomUUID());
    };
    const snapshot = async () => ({ work: [await readItem(work.id)], now: new Date().toISOString() });
    const production = daemonEffects(checkout, () => config, { snapshot, mutate, builderTrial });
    const effects = loopEffects({ snapshot, dispatch: async () => {}, resubmit: production.resubmit! });
    await runCycle(config, state, effects, () => Date.now());
    return state;
  };

  // 1. Pass path: loop runs Builder trial check on the finished head with configured budget, records passedTrialCheck + deferred, and build gate accepts it.
  const passing = await makeBlockedHead('ac6-pass');
  const checkedHeads: { head: string; budgetMs?: number }[] = [];
  await runOneCycle(passing.work, async req => {
    checkedHeads.push({ head: req.head, budgetMs: req.budgetMs });
    return { head: req.head, host: 'worker-east-compute', passed: true, failures: [], deferred: ['e2e:slow-one'], output: 'ok' };
  });
  assert.deepEqual(checkedHeads, [{ head: passing.head, budgetMs: 7 * 60_000 }], 'loop ran Builder check on the exact finished head under configured budget');
  const submitted = await readItem(passing.work.id);
  assert.equal(submitted.finishedBlockerHead, null, 'finished head consumed after pass');
  assert.equal(submitted.candidate?.sha, passing.head);
  assert.equal(submitted.passedTrialCheck?.head, passing.head, 'passedTrialCheck recorded on resubmitted head');
  assert.equal(submitted.passedTrialCheck?.host, 'worker-east-compute');
  assert.deepEqual(submitted.passedTrialCheck?.deferred, ['e2e:slow-one'], 'deferred cases carried into passedTrialCheck');
  const reasons = buildFamily(submitted, [submitted], new Date()).map(entry => entry.reason);
  assert.equal(reasons.some(r => /No passing Builder trial check/.test(r)), false, `build gate never sends it straight back: ${JSON.stringify(reasons)}`);

  // 2. Real check failure path: loop returns the item for rework, clears finishedBlockerHead, and does NOT loop forever on a second cycle.
  const failing = await makeBlockedHead('ac6-fail');
  let failChecks = 0;
  const failState = await runOneCycle(failing.work, async req => {
    failChecks++;
    return { head: req.head, host: 'worker-east-compute', passed: false, failures: ['test tests/broken.test.ts: expected 1'], output: 'fail' };
  });
  await runOneCycle(failing.work, async req => {
    failChecks++;
    return { head: req.head, host: 'worker-east-compute', passed: false, failures: ['should not rerun'], output: 'fail' };
  }, failState);
  assert.equal(failChecks, 1, `failing finished head is checked once and returned for rework, never looped every cycle: ${JSON.stringify(failState.actions)}`);
  const reworked = await readItem(failing.work.id);
  assert.equal(reworked.finishedBlockerHead, null, 'rework clears finishedBlockerHead so a Builder can claim it');
  assert.equal(reworked.reworkRequested, true);
  assert.match(reworked.lastRework?.reason ?? '', /Builder trial check failed on finished head .*tests\/broken\.test\.ts/);

  // 3. Transient host fault path: thrown host error keeps finishedBlockerHead so the next cycle retries.
  const faulted = await makeBlockedHead('ac6-fault');
  const faultState = await runOneCycle(faulted.work, async () => { throw new Error('worker-east-compute went away'); });
  const stillWaiting = await readItem(faulted.work.id);
  assert.equal(stillWaiting.finishedBlockerHead?.head, faulted.head, 'transient host error preserves finishedBlockerHead for retry');
  assert.equal(faultState.actions[`resubmit:${faulted.work.id}:${faulted.head}:1`]?.state, 'failed');
});

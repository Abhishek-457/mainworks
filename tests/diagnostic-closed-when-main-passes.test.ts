import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { serveLandings, serveRangeCommits } from '../src/merge-writer/serve-revert.js';
import { runCycle } from '../src/daemon/cycle.js';
import { daemonEffects } from '../src/daemon/effects.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { fileLoopFault, gateFiledItem } from '../src/daemon/control-plane.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { bootstrapGate, gateRecordPath, runGate, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { gateWorld, passingTrial } from './helpers/gate-world.js';
import { runDiagnostics, type DiagnosePort } from '../src/batch-gate-diagnostics.js';
import { isClosed } from '../src/model/closure.js';
import { type MasterConfig, type WorkerProfile } from '../src/master/profiles.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import type { Principal, Work } from '../src/model.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';

// GY-5764: in 24 h, 11 diagnostic items spent whole Builder attempts only to find their failing case
// already fixed on main. The release check's diagnostics now record a filing whose failing case passed
// on a later verified commit, with the merges between, and the loop closes that item before any Builder
// launch. Driven through the real diagnostics run, the loop's own cycle and its production close effect
// against a temporary control plane.
const proof = 'e2e:diagnostic-closed-when-main-passes';
const repository = 'owner/diagnostic-fixed';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'builder', role: 'worker' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `diagnostic-fixed-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
const loopId = 'diagnostic-fixed-loop-operator';
let engine: Engine, close: (() => Promise<void>) | undefined, url: string, checkout: string, gateRoot: string, config: MasterConfig;

const call = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
  apiOk(url, bearer, path, { method, body, headers: path === 'work-snapshot' ? { [coordinationViewHeader]: 'coordination' } : {} as Record<string, string> });
const reload = async (id: string): Promise<Work> => call(token(operator.id), 'GET', `work/${id}`);
const snapshotWork = async () => (await call(token(coordinator.id), 'GET', 'work-snapshot')).work as Work[];

useTestStore('diagnostic-closed-when-main-passes', { leaseSeconds: 300, repository }, async ctx => {
  const root = await realpath(await temporaryDirectory('diagnostic-fixed'));
  ({ root: checkout } = await gitRepo({ root: join(root, 'checkout'), files: { 'README.md': '# Fixture\n' }, origin: true }));
  gateRoot = join(root, 'gate');
  ({ engine } = ctx); engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  const secrets = await realpath(await temporaryDirectory('diagnostic-fixed-secrets'));
  const agentToken = `loop-agent-${randomUUID()}`, credentialFile = join(secrets, 'operator.token');
  await mkdir(secrets, { recursive: true }); await writeFile(credentialFile, agentToken); await chmod(credentialFile, 0o600);
  const profile = { name: 'one', principal: 'builder', agentName: 'agent-one', mode: 'launch', kind: 'claude', credentialFile: '/srv/one.token', agentArgs: [], approvals: 'auto', environment: {} } as WorkerProfile;
  ({ url, close } = await listen(server(engine, credentials)));
  config = loopConfig({ url, credentialFile: '/outside/c.token', cliPath: '/outside/mainworks.mjs', repository, hostId: 'h', masterAgentName: 'm',
    operatorAgent: { id: loopId, credentialFile }, workers: [profile], run: { masterHeartbeatMinutes: 240 } });
  await call(token(operator.id), 'POST', 'operator-agents', { id: loopId, displayName: 'Loop', capabilities: [], scope: { repositories: [repository], workItems: ['*'] }, token: agentToken, reason: 'the loop applies its decisions' });
});
after(async () => { await close?.(); });

/** A real merge of `branch` on main, pushed to the base branch the control plane's checkout reads. */
async function land(branch: string, file: string, message: string) {
  git(checkout, 'checkout', '-q', '-b', branch);
  await writeFile(join(checkout, file), `${file}\n`);
  git(checkout, 'add', '-A'); git(checkout, 'commit', '-q', '-m', message);
  git(checkout, 'checkout', '-q', 'main'); git(checkout, 'merge', '-q', '--no-ff', '-m', message, branch);
  git(checkout, 'push', '-q', 'origin', 'main');
  return git(checkout, 'rev-parse', 'HEAD');
}

/** The diagnostics ports production wires: the real filing helper against the control plane, and landings read from the checkout's git. */
function diagnosticsPorts(diagnose: DiagnosePort) {
  const runner = async (args: string[]) => git(checkout, ...args);
  return {
    now: () => Date.now(), diagnose,
    file: async (input: { title: string; description: string; key: string }) => {
      const result = await fileLoopFault({ work: await snapshotWork(), now: Date.now(), createWork: (item, key) => apiOk(url, token(operator.id), 'work', { method: 'POST', body: item, headers: { 'Idempotency-Key': key } }) },
        gateFiledItem(input, 'main', repository), input.description, input.key);
      return { item: result.action === 'unwired' ? null : result.item };
    },
    landings: async (from: string, to: string) => serveLandings(await serveRangeCommits(runner, from, to), await snapshotWork()),
  };
}

test(`${proof} — the loop closes a diagnostic item whose failing case passed on a later verified commit, naming that commit and the merges between, before any Builder launch; one still failing is dispatched; no trial runs`, { timeout: 120_000 }, async () => {
  const failing = git(checkout, 'rev-parse', 'HEAD');
  // The nightly run on the verified commit fails two cases and files one item for each, through the real filing.
  const calls: string[] = [];
  const nightly: DiagnosePort = async commit => { calls.push(`nightly ${commit}`); return { failed: ['e2e:widget-export', 'e2e:still-red'], passed: [], catalogMs: 1, details: { 'e2e:widget-export': 'step 2 export failed', 'e2e:still-red': 'step 1 failed' } }; };
  const record: GateRecord = bootstrapGate(repository, failing);
  assert.deepEqual(await runDiagnostics(diagnosticsPorts(nightly), record), ['e2e:widget-export', 'e2e:still-red']);
  const filed = await snapshotWork();
  const widget = filed.find(item => item.faultKey === 'diagnostic:e2e:widget-export')!, red = filed.find(item => item.faultKey === 'diagnostic:e2e:still-red')!;
  assert.ok(widget && red, `one item per failing case: ${JSON.stringify(filed.map(item => [item.key, item.faultKey]))}`);
  for (const item of [widget, red]) await call(token(operator.id), 'POST', `work/${item.id}/ready`, {});

  // Two fixes land between the failing and passing commits, and the release check verifies the second merge.
  const prep = await lifecycle(engine, operator, { type: 'bug', title: 'Prep helper for widget export', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] });
  const fix = await lifecycle(engine, operator, { type: 'bug', title: 'Repair the widget export', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] });
  await new Promise(done => setTimeout(done, 5));
  const intermediate = await land('mainworks/gy-prep-1', 'prep.txt', `Merge ${prep.key}: Prep helper for widget export`);
  const passing = await land('mainworks/gy-fix-1', 'fix.txt', `Merge ${fix.key}: Repair the widget export`);
  record.verified = passing; record.verifiedAt = new Date().toISOString();
  // Its post-verify sweep passes the fixed case; the other still fails.
  const sweep: DiagnosePort = async (commit, since) => { calls.push(`sweep ${commit} since ${since}`); return { failed: ['e2e:still-red'], passed: ['e2e:widget-export'], catalogMs: 1, details: { 'e2e:still-red': 'step 1 failed' } }; };
  await runDiagnostics(diagnosticsPorts(sweep), record);
  const expectedMerges = [`${prep.key} (${intermediate.slice(0, 12)})`, `${fix.key} (${passing.slice(0, 12)})`];
  assert.deepEqual(Object.keys(record.fixedOnMain ?? {}), ['diagnostic:e2e:widget-export'], 'only the filing whose case passed is fixed on main');
  assert.deepEqual(record.fixedOnMain!['diagnostic:e2e:widget-export']!.merges, expectedMerges);
  await writeGateRecord(gateRecordPath(gateRoot), record);
  const stored = await readFile(gateRecordPath(gateRoot), 'utf8');

  // The loop's next pass, with its production close effect; a Builder launch is recorded, never run.
  const launched: string[] = [], closes: { path: string; status: number }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (String(input).endsWith('/close')) closes.push({ path: new URL(String(input)).pathname.replace('/api/', ''), status: response.status });
    return response;
  };
  const snapshot = async () => ({ work: await snapshotWork(), now: new Date().toISOString() });
  const production = daemonEffects(checkout, () => config, { snapshot, fetcher, mutate: async (path, data) => call(token(coordinator.id), 'POST', path, data) });
  const state = emptyDaemonState(config);
  const effects = loopEffects({ snapshot, close: production.close!, credentials: async () => ({}), dispatchTick: async () => {},
    mergeWriter: { gate: { root: gateRoot, repository } } as unknown as MergeWriterReads,
    dispatch: async item => { launched.push(item.key); } });
  await runCycle(config, state, effects, Date.now, undefined, () => {});

  // AC-1: closed as superseded by the passing commit, the reason naming it, the failing commit and every merge between.
  const closed = await reload(widget.id);
  assert.ok(isClosed(closed), `${widget.key} is closed: ${closed.stage}`);
  assert.deepEqual([closed.closure!.kind, closed.closure!.ref, closed.closure!.by], ['superseded', passing, loopId]);
  assert.equal(closed.closure!.reason, `Fixed on main: its failing case passed on verified commit ${passing.slice(0, 12)}, after failing on ${failing.slice(0, 12)}; merged between: ${expectedMerges.join(', ')}`);
  assert.ok(!launched.includes(widget.key), `no Builder launched on ${widget.key}`);
  assert.equal(closed.epoch, 0, 'it was never claimed');
  // AC-2: the item whose case has no passing result on a newer verified commit is dispatched as today.
  assert.deepEqual(launched, [red.key]);
  assert.equal((await reload(red.id)).closure ?? null, null);
  // AC-3: one read of the stored record: no diagnostics or trial ran, and the record is unchanged.
  assert.deepEqual(calls, [`nightly ${failing}`, `sweep ${passing} since ${failing}`]);
  assert.equal(await readFile(gateRecordPath(gateRoot), 'utf8'), stored);
  assert.deepEqual(closes, [{ path: `work/${widget.id}/close`, status: 200 }]);

  // The next pass closes nothing more and posts no second close.
  await runCycle(config, state, effects, Date.now, undefined, () => {});
  assert.deepEqual(closes.length, 1);

  // A diagnostic item filed after the passing record is NOT closed and IS dispatched.
  await new Promise(done => setTimeout(done, 5));
  const newer = await call(token(operator.id), 'POST', 'work', gateFiledItem({ key: 'diagnostic:e2e:widget-export', title: 'Diagnostic failure on main: e2e:widget-export (newer)', description: 'Newer recurrence' }, 'main', repository)) as Work;
  await call(token(operator.id), 'POST', `work/${newer.id}/ready`, {});
  launched.length = 0;
  await runCycle(config, state, effects, Date.now, undefined, () => {});
  assert.equal((await reload(newer.id)).closure ?? null, null, 'item filed after the passing record stays open');
  assert.ok(launched.includes(newer.key), `newer item ${newer.key} is dispatched`);
  await call(token(operator.id), 'POST', `work/${newer.id}/close`, { kind: 'obsolete', reason: 'cleanup' });

  // A case failing again on a later verified commit loses its fixed-on-main record, so a refiled item is dispatched.
  const again: DiagnosePort = async commit => { calls.push(`nightly ${commit}`); return { failed: ['e2e:widget-export', 'e2e:still-red'], passed: [], catalogMs: 1 }; };
  record.diagnosticsAt = null;
  await runDiagnostics(diagnosticsPorts(again), record);
  assert.deepEqual(record.fixedOnMain, {});
  await call(token(operator.id), 'POST', `work/${red.id}/close`, { kind: 'obsolete', reason: 'cleanup' });
});

test(`${proof} — a release check verifying a commit closes a previously failing case before any sweep, respects live leases, and retries after a transient close failure`, { timeout: 120_000 }, async () => {
  const failing = git(checkout, 'rev-parse', 'HEAD');
  const record: GateRecord = bootstrapGate(repository, failing);
  const nightly: DiagnosePort = async () => ({ failed: ['e2e:gate-healed', 'e2e:leased-case', 'e2e:also-healed'], passed: [], catalogMs: 1 });
  assert.deepEqual(await runDiagnostics(diagnosticsPorts(nightly), record), ['e2e:gate-healed', 'e2e:leased-case', 'e2e:also-healed']);
  const filed = await snapshotWork();
  const healed = filed.find(item => item.faultKey === 'diagnostic:e2e:gate-healed' && item.stage !== 'done')!;
  const leased = filed.find(item => item.faultKey === 'diagnostic:e2e:leased-case' && item.stage !== 'done')!;
  const alsoHealed = filed.find(item => item.faultKey === 'diagnostic:e2e:also-healed' && item.stage !== 'done')!;
  for (const item of [healed, leased, alsoHealed]) await call(token(operator.id), 'POST', `work/${item.id}/ready`, {});
  // Claim the second item so it holds a live lease when main heals it.
  await call(token(worker.id), 'POST', `work/${leased.id}/claim`, {});

  const gateFix = await lifecycle(engine, operator, { type: 'bug', title: 'Fix both gate cases', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] });
  await new Promise(done => setTimeout(done, 5));
  for (let i = 0; i < 150; i++) await land(`intervening-${i}`, `intervening-${i}.txt`, `Intervening merge ${i}`);
  const verified = await land('mainworks/gy-gate-fix-1', 'gate-fix.txt', `Merge ${gateFix.key}: Fix both gate cases`);

  // runGate itself verifies the commit with both cases passing — no post-verify sweep runs at all.
  const runner = async (args: string[]) => git(checkout, ...args);
  const outcome = await runGate({
    now: () => Date.now(), fetch: async () => verified,
    landings: async (from, to) => serveLandings(await serveRangeCommits(runner, from, to), await snapshotWork()),
    files: async () => ['gate-fix.txt'], catalog: async () => ['gate-healed', 'leased-case', 'also-healed'], core: async () => ['gate-healed', 'leased-case', 'also-healed'],
    run: async () => [], revert: async () => { throw new Error('unexpected revert'); }, file: async () => ({ item: null }),
  }, record);
  assert.equal(outcome.outcome, 'verified');
  assert.ok(record.fixedOnMain?.['diagnostic:e2e:gate-healed'], 'runGate records fixedOnMain on verify without waiting for a sweep');
  await writeGateRecord(gateRecordPath(gateRoot), record);

  const launched: string[] = [], closes: { path: string; status: number }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (String(input).endsWith('/close')) closes.push({ path: new URL(String(input)).pathname.replace('/api/', ''), status: response.status });
    return response;
  };
  const snapshot = async () => ({ work: await snapshotWork(), now: new Date().toISOString() });
  const production = daemonEffects(checkout, () => config, { snapshot, fetcher, mutate: async (path, data) => call(token(coordinator.id), 'POST', path, data) });
  const state = emptyDaemonState(config);
  const effects = loopEffects({ snapshot, close: production.close!, credentials: async () => ({}), dispatchTick: async () => {},
    mergeWriter: { gate: { root: gateRoot, repository } } as unknown as MergeWriterReads,
    dispatch: async item => { launched.push(item.key); } });

  // Without a git checkout the control plane answers 503: the item stays open and records a failed note.
  const savedRunner = engine.gitRunner; engine.gitRunner = null;
  try { await runCycle(config, state, effects, Date.now, undefined, () => {}); } finally { engine.gitRunner = savedRunner; }
  assert.equal((await reload(healed.id)).stage, 'ready');
  assert.equal(closes.at(-1)?.status, 503);
  assert.ok(!launched.includes(healed.key), 'a failed close must not launch a Builder on the known fix');
  assert.ok(!launched.includes(alsoHealed.key), 'a failed first close must hold the second known fix too');
  assert.equal(state.actions[`fixed-on-main-close:${healed.id}:${verified}`]?.state, 'failed');

  // On the next cycle with the checkout back, the unleased item closes and the leased item is untouched.
  launched.length = 0;
  await runCycle(config, state, effects, Date.now, undefined, () => {});
  const closedHealed = await reload(healed.id);
  assert.ok(isClosed(closedHealed), `${healed.key} closes on retry`);
  assert.equal(closedHealed.closure!.ref, verified);
  assert.ok(closedHealed.closure!.reason.length <= 2000, 'a long merge range still produces an accepted close');
  assert.match(closedHealed.closure!.reason, new RegExp(`${failing}\\.\\.${verified}`), 'the complete merge range is named when its list exceeds the close limit');
  assert.match(closedHealed.closure!.reason, new RegExp(`${gateFix.key} \\(${verified.slice(0, 12)}\\)`));
  assert.ok(!launched.includes(healed.key));
  assert.ok(isClosed(await reload(alsoHealed.id)));
  assert.ok(!launched.includes(alsoHealed.key));
  const stillLeased = await reload(leased.id);
  assert.equal(stillLeased.closure ?? null, null, 'a leased diagnostic item is not closed under its Builder');
  assert.ok(!closes.some(entry => entry.path === `work/${leased.id}/close`));
});


test(`${proof} — daily onboarding failures close only after a healthy run on newer verified main`, { timeout: 120_000 }, async () => {
  const failing = git(checkout, 'rev-parse', 'HEAD');
  const record = bootstrapGate(repository, failing);
  let result: 'passed' | 'failed' = 'failed', minutes = 1;
  const diagnose: DiagnosePort = async commit => ({ failed: [], catalogMs: 1,
    onboarding: { at: new Date().toISOString(), commit, minutes, result, handFixes: [] } });
  await runDiagnostics(diagnosticsPorts(diagnose), record);
  const item = (await snapshotWork()).find(item => item.faultKey === 'diagnostic:onboarding:first-merge' && item.stage !== 'done')!;
  assert.ok(item);
  await call(token(operator.id), 'POST', `work/${item.id}/ready`, {});
  result = 'passed';
  record.diagnosticsAt = null;
  await runDiagnostics(diagnosticsPorts(diagnose), record);
  assert.equal(record.fixedOnMain?.[item.faultKey!], undefined, 'a pass on the failing commit is insufficient');
  // Reproduce it, then land a real fix. A slow successful run still fails the onboarding requirement.
  result = 'failed'; record.diagnosticsAt = null;
  await runDiagnostics(diagnosticsPorts(diagnose), record);
  const passing = await land('onboarding-fix', 'onboarding.txt', 'Fix first merge');
  record.verified = passing; record.verifiedAt = new Date().toISOString();
  result = 'passed'; minutes = 11; record.diagnosticsAt = null;
  await runDiagnostics(diagnosticsPorts(diagnose), record);
  assert.equal(record.fixedOnMain?.[item.faultKey!], undefined);
  // Keep the failing commit distinct from the healthy run's verified commit.
  const healthy = await land('onboarding-fast', 'onboarding-fast.txt', 'Speed up first merge');
  record.verified = healthy; record.verifiedAt = new Date().toISOString();
  minutes = 1; record.diagnosticsAt = null;
  await runDiagnostics(diagnosticsPorts(diagnose), record);
  await writeGateRecord(gateRecordPath(gateRoot), record);
  const launched: string[] = [];
  const snapshot = async () => ({ work: await snapshotWork(), now: new Date().toISOString() });
  const production = daemonEffects(checkout, () => config, { snapshot, mutate: async (path, data) => call(token(coordinator.id), 'POST', path, data) });
  const effects = loopEffects({ snapshot, close: production.close!, credentials: async () => ({}), dispatchTick: async () => {},
    mergeWriter: { gate: { root: gateRoot, repository } } as unknown as MergeWriterReads,
    dispatch: async item => { launched.push(item.key); } });
  await runCycle(config, emptyDaemonState(config), effects, Date.now, undefined, () => {});
  const closed = await reload(item.id);
  assert.ok(isClosed(closed), 'the healthy onboarding result closes its diagnostic before dispatch');
  assert.equal(closed.closure!.ref, healthy);
  assert.ok(!launched.includes(item.key));
});

test(`${proof} — gate writes retain only the newest 200 fixes across successive verified commits`, { timeout: 120_000 }, async () => {
  const cases = Array.from({ length: 201 }, (_, i) => `retention-${i}`);
  const yard = await gateWorld('diagnostic-fixed-retention', { change: async () => {},
    files: { ...Object.fromEntries(cases.slice(0, 200).map(id => [`e2e/cases/${id}.json`, JSON.stringify({ id })])), 'mainworks.json': JSON.stringify({ gate: { core: cases.slice(0, 200) } }) } });
  const record = yard.bootstrap();
  await runDiagnostics({ now: yard.now, file: async () => ({ item: null }),
    diagnose: async () => ({ failed: cases.map(id => `e2e:${id}`), catalogMs: 1 }) }, record);
  await writeGateRecord(yard.file, record);
  let drain = true, firstTip: string | undefined, releaseDiagnostics!: () => void;
  const diagnosticsWait = new Promise<void>(resolve => { releaseDiagnostics = resolve; });
  const reads = yard.reads({ drain: () => drain ? { reason: 'hold diagnostics until the concurrency check', requestedBy: 'test', at: new Date(yard.now()).toISOString() } : null, trial: async (commit, _files, item) => {
    if (commit === firstTip) await diagnosticsWait;
    return { ...passingTrial, e2e: item.criteria.flatMap(c => c.proofs).filter(p => p.startsWith('e2e:')).map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) };
  } });
  const cycle = yard.cycle(reads);
  const step = async () => { const flights = await batchGateStep(cycle); await flights?.gate; await flights?.diagnostics; };
  yard.advance(1000);
  await yard.commit('fix.txt', 'first fixes', 'Fix first 200 cases');
  await step();
  assert.equal(Object.keys(yard.record().fixedOnMain ?? {}).length, 200);
  firstTip = yard.record().verified!;
  yard.advance(24 * 60 * 60_000); drain = false;
  await yard.commit(`e2e/cases/${cases[200]}.json`, JSON.stringify({ id: cases[200] }), 'Add final case');
  await yard.commit('mainworks.json', JSON.stringify({ gate: { core: cases } }), 'Fix final case');
  const concurrent = await batchGateStep(cycle);
  try { await concurrent?.gate; } finally { releaseDiagnostics(); }
  const fixed = yard.record().fixedOnMain!;
  assert.ok(fixed[`diagnostic:e2e:${cases[200]}`], 'the newest fix survives persistence');
  assert.equal(Object.keys(fixed).length, 200, 'the on-disk merge must not resurrect evicted fixes');
  await concurrent?.diagnostics;
  assert.equal(Object.keys(yard.record().fixedOnMain!).length, 200, 'the older diagnostics writer must also cap its union with the newer gate');
  assert.ok(yard.record().fixedOnMain![`diagnostic:e2e:${cases[200]}`], 'the newer gate pass survives the older diagnostics write');
  await step();
  assert.equal(Object.keys(yard.record().fixedOnMain!).length, 200, 'subsequent writes stay bounded');
});

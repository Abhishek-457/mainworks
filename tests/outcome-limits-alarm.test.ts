import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { gateRecordPath, runGate, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { runCycle } from '../src/daemon/cycle.js';
import { leadFlowRead } from '../src/daemon/outcome-alarm.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { readDispatchCursor, writeDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterSettingsFromArgs } from '../src/master/config.js';
import type { MasterConfig } from '../src/master/profiles.js';
import type { Principal, Work } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { forgetFlow } from '../src/server/flow.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import type { Store } from '../src/store.js';
import { OutcomeLine } from '../web/pages/home.js';
import { apiOk, measuredFlow } from './helpers/api.js';
import { dispatchEffectsFixture } from './helpers/dispatch-fixture.js';
import { patchEnv } from './helpers/env.js';
import { gatePortsFixture, gateRecord } from './helpers/gate-world.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { loopConfigWithToken, loopEffects } from './helpers/loop-fixture.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5661: delivery regressions are noticed by the system within a day. The flow numbers add the minutes main was red,
// read from the release checks main-gate.json keeps: from the first check that failed or held on a tip until a later tip
// passed. Once a day, each of merge-to-live p90, red-main minutes, reverts per 1,000 merges and reactive share past its
// master-config limit wakes the Lead once, with the number, the limit and its worst items; lead status and the Overview
// show the four beside their limits on one line.
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const minute = 60_000, hour = 60 * minute;
const repository = 'owner/outcomes';
const admin: Principal = { id: 'operator', role: 'admin' };
const adminToken = `operator-${'t'.repeat(32)}`, coordinatorToken = `coordinator-${'c'.repeat(32)}`;
let store: Store, url: string, repoRoot: string, restoreEnv: (() => void) | undefined;

useTestStore('outcome-limits-alarm', { repository, credentials: [{ ...admin, token: adminToken }, { id: 'master', role: 'coordinator', token: coordinatorToken }] }, async ctx => {
  ({ root: repoRoot } = await gitRepo({ label: 'outcome-limits-alarm-repo', files: { 'base.txt': 'base\n' }, message: 'add base.txt' }));
  restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: repoRoot });
  ({ store, url } = ctx);
});
after(() => restoreEnv?.());

const call = (token: string, path: string, body?: unknown, headers: Record<string, string> = {}) => apiOk(url, token, path, { body, headers, signal: AbortSignal.timeout(30_000) });
const coordinatorRead = (path: string) => path === 'flow' ? measuredFlow(url, coordinatorToken) : call(coordinatorToken, path);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const sha = (n: number) => `${n}`.repeat(40).slice(0, 40);

/** One release check of main's tip `tip` at `at`: the gate's own run over fixture ports, failing `failing` on that tip only. */
async function check(record: GateRecord, at: number, tip: string, failing: boolean) {
  const ports = gatePortsFixture({ now: () => at, fetch: async () => tip, landings: async () => [],
    catalog: async () => ['create-work-item'], core: async () => ['create-work-item'],
    run: async (commit, checks) => failing && commit === tip ? checks.filter(entry => entry === 'e2e:create-work-item') : [] });
  return (await runGate(ports, record)).outcome;
}

async function seedMerged(title: string, mergeSha: string, mergedAgo: number, priority = 2) {
  const item = await call(adminToken, 'work', { title, why: 'Outcomes are measured.', simplest: 'One line.', type: 'feature', priority, criteria: [{ id: 'AC-1', text: 'It works', proofs: ['e2e:fixture'] }] });
  await call(adminToken, `work/${item.id}/ready`, { reason: 'Seeded' });
  await store.pool.query('UPDATE work_items SET document = document || $2::jsonb WHERE id=$1', [item.id, JSON.stringify({
    stage: 'done', stageEnteredAt: ago(mergedAgo), delivery: { mergedAt: ago(mergedAgo), mergeSha, authorizationRevision: 1 },
    nextAction: null, queue: null, lease: null, actionQueue: { actions: [] }, sessions: [],
    pipeline: { attempts: [{ epoch: 1, owner: 'worker', claimedAt: ago(mergedAgo + 30 * minute), endedAt: ago(mergedAgo + 10 * minute), end: 'submitted' }], submittedAt: null, resubmittedAt: null, reworkRounds: 0, interventions: { blocked: 0, requirements: 0 } },
  })]);
  return item as Work;
}

async function leadStatus(config: MasterConfig) {
  return masterStatusReport(repoRoot, config, coordinatorRead, async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${git(repoRoot, 'rev-parse', 'HEAD')}\n`);
}
const fresh = async () => { forgetFlow(store); return measuredFlow(url, adminToken); };
const overview = (flow: any) => renderToStaticMarkup(createElement(OutcomeLine, { readings: flow.outcomes })).replace(/<[^>]+>/g, '');

let record: GateRecord;

test('e2e:outcome-limits-alarm — /api/flow reports red-main minutes for each window: a passing day reads 0 and a 40-minute red spell reads 40', async () => {
  record = gateRecord(sha(1), { repository });
  const now = Date.now();
  // GY-5727: a release check record with no check outcome yet (an install just upgraded) records no red spell, so the day reads 0, never a dash.
  await writeGateRecord(gateRecordPath(repoRoot), record);
  assert.deepEqual((await fresh()).outcomes.find((reading: any) => reading.name === 'redMain').value, 0);
  // A red spell 30 hours ago: held on one tip at -30 h, a later tip passed 40 minutes after; then a day of passing checks.
  assert.equal(await check(record, now - 30 * hour, sha(2), true), 'held');
  assert.equal(await check(record, now - 30 * hour + 40 * minute, sha(3), false), 'verified');
  assert.equal(await check(record, now - 3 * hour, sha(4), false), 'verified');
  await writeGateRecord(gateRecordPath(repoRoot), record);
  const passing = await fresh();
  assert.deepEqual([passing['6h'].redMainMinutes, passing['24h'].redMainMinutes, passing['7d'].redMainMinutes], [0, 0, 40], 'a passing day reads 0; the week holds the old 40 minutes');

  // A 40-minute red spell inside the last 6 hours: a check holds at -100 min, the next tip still fails at -80 min, a later tip passes at -60 min.
  assert.equal(await check(record, now - 100 * minute, sha(5), true), 'held');
  assert.equal(await check(record, now - 80 * minute, sha(6), true), 'held');
  assert.equal(await check(record, now - 60 * minute, sha(7), false), 'verified');
  await writeGateRecord(gateRecordPath(repoRoot), record);
  const red = await fresh();
  assert.deepEqual([red['6h'].redMainMinutes, red['24h'].redMainMinutes, red['7d'].redMainMinutes], [40, 40, 80]);
  assert.equal(red['24h'].redSpells[0].minutes, 40);
  assert.equal(red['24h'].redSpells[0].tip, sha(5), 'the spell counts from the tip whose check first failed');

  // A check that fails now opens a spell that runs to the read.
  assert.equal(await check(record, Date.now() - 10 * minute, sha(8), true), 'held');
  await writeGateRecord(gateRecordPath(repoRoot), record);
  const standing = await fresh();
  assert.ok(Math.abs(standing['24h'].redMainMinutes - 50) <= 1, `a standing spell counts to now: ${standing['24h'].redMainMinutes}`);
  assert.equal(await check(record, Date.now(), sha(9), false), 'verified');
  await writeGateRecord(gateRecordPath(repoRoot), record);
});

test('e2e:outcome-limits-alarm — each outcome number past its master-config limit wakes the Lead once that day with the number, the limit and its worst items; lead status and the Overview show the four beside their limits', async () => {
  // Merges of the last day: one merged 5 hours ago has not gone live, one is a reactive fix live 100 minutes after its merge, and one is reverted.
  const base = git(repoRoot, 'rev-parse', 'HEAD');
  const commit = async (name: string) => { await writeFile(join(repoRoot, name), `${name}\n`); git(repoRoot, 'add', name); git(repoRoot, 'commit', '-q', '-m', name); return git(repoRoot, 'rev-parse', 'HEAD'); };
  const m2 = await commit('m2.txt'), m3 = await commit('m3.txt'), m1 = await commit('m1.txt');
  const slow = await seedMerged('Not live yet', m1, 300 * minute);
  const fix = await seedMerged('Repair the export', m2, 200 * minute, 0);
  const reverted = await seedMerged('Quick change', m3, 50 * minute);
  await mkdir(join(repoRoot, '.mainworks'), { recursive: true });
  await writeFile(join(repoRoot, '.mainworks', 'deploy-history.jsonl'), [
    JSON.stringify({ commit: base, at: ago(400 * minute), repository }),
    JSON.stringify({ commit: m2, at: ago(100 * minute), repository }),
    JSON.stringify({ commit: m3, at: ago(40 * minute), repository }),
  ].join('\n') + '\n');
  await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload) VALUES ($1, 'master', 'merge.serve-revert', $2)`, [reverted.id, JSON.stringify({ outcome: 'reverted', mergeSha: m3 })]);

  // The loop's config at its defaults; its dispatch tick hands the limits to the flow.
  const { config: defaults, directory } = await loopConfigWithToken('outcome-limits-alarm-cfg', { url, repository, hostId: 'test-host', masterAgentName: 'master', cliPath: '/bin/mainworks', run: { masterHeartbeatMinutes: 240 } }, coordinatorToken);
  const tick = async (config: MasterConfig) => runDispatchTick(config, await readDispatchCursor(directory, config), dispatchEffectsFixture({ persist: cursor => writeDispatchCursor(config, cursor) }));
  await tick(defaults);
  const flow = await fresh();
  const byName = Object.fromEntries(flow.outcomes.map((reading: any) => [reading.name, reading]));
  assert.deepEqual(flow.limits, { mergeToLiveLimitMinutes: 60, redMainLimitMinutes: 15, revertsLimitPer1000: 5, reactiveLimitPercent: 30 });
  assert.equal(byName.redMain.value, 50, 'the 40-minute spell and the 10-minute one before the last check passed');
  assert.equal(byName.reverts.value, 333, 'one revert in three merges');
  assert.equal(byName.reactive.value, 33);
  // A merge still waiting to go live counts its wait so far: 5 hours, the slowest of the three.
  assert.ok(Math.abs(byName.mergeToLive.value - 300) <= 1, `merge to live p90 ${byName.mergeToLive.value}`);
  assert.deepEqual(flow.outcomes.map((reading: any) => reading.past), [true, true, true, true]);
  assert.deepEqual(byName.mergeToLive.worst, [slow.key, fix.key, reverted.key], 'the slowest merges to go live first, the one still waiting among them');
  assert.deepEqual(byName.reverts.worst, [reverted.key]);
  assert.deepEqual(byName.reactive.worst, [fix.key]);

  // AC-3: lead status and the Overview show the four on one line, beside their limits, each past one marked.
  const line = `Last 24 h: Slowest merges to go live ${byName.mergeToLive.value} min (limit 60 min, past) · Main red 50 min (limit 15 min, past) · Reverts per 1,000 merges 333 (limit 5, past) · Fixes 33% (limit 30%, past)`;
  assert.equal((await leadStatus(defaults)).outcomes, line);
  assert.equal(overview(flow), line);
  assert.equal((renderToStaticMarkup(createElement(OutcomeLine, { readings: flow.outcomes })).match(/data-past/g) ?? []).length, 4);

  // AC-2: the loop's first cycle of the day wakes the Lead once, naming each number, its limit and its worst items.
  const wakes: string[] = [];
  const open = await seedMerged('Open work', sha(9), 0);
  await store.pool.query(`UPDATE work_items SET document = document || '{"stage":"build","delivery":null}'::jsonb WHERE id=$1`, [open.id]);
  const loop = (config: MasterConfig) => ({ config, effects: loopEffects({
    snapshot: async () => ({ work: (await call(coordinatorToken, 'work-snapshot', undefined, { [coordinationViewHeader]: 'coordination' })).work as Work[], now: new Date().toISOString() }),
    flow: leadFlowRead(coordinatorRead),
    herdr: () => ({ agents: [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }], available: true }),
    dispatch: async () => {},
    masterSession: { wake: async (_target, text) => { wakes.push(text); }, launch: async () => { assert.fail('the master is already visible'); } },
  }) });
  const state = emptyDaemonState(defaults);
  const outcomeWakes = () => wakes.filter(text => /over the last 24 hours, past its limit/.test(text));
  const morning = Date.parse(`${new Date().toISOString().slice(0, 10)}T08:00:00Z`);
  const first = loop(defaults);
  await runCycle(first.config, state, first.effects, () => morning);
  assert.equal(outcomeWakes().length, 1, wakes.join('\n---\n'));
  const wake = outcomeWakes()[0]!;
  assert.ok(wake.includes(`Slowest merges to go live: ${byName.mergeToLive.value} min over the last 24 hours, past its limit of 60 min. Worst: ${byName.mergeToLive.worst.join('; ')}.`), wake);
  assert.ok(wake.includes(`Main red: 50 min over the last 24 hours, past its limit of 15 min. Worst: ${byName.redMain.worst.join('; ')}.`), wake);
  assert.ok(wake.includes(`Reverts per 1,000 merges: 333 over the last 24 hours, past its limit of 5. Worst: ${reverted.key}.`), wake);
  assert.ok(wake.includes(`Fixes: 33% over the last 24 hours, past its limit of 30%. Worst: ${fix.key}.`), wake);

  // The rest of the day wakes nobody again.
  await runCycle(first.config, state, first.effects, () => morning + 3 * hour);
  assert.equal(outcomeWakes().length, 1, 'once that day');

  // The next day the master config's limits are raised: only the numbers still past theirs wake the Lead, once.
  const raised = { ...defaults, run: { ...defaults.run, ...masterSettingsFromArgs(['mergeToLiveLimitMinutes=600', 'redMainLimitMinutes=60', 'revertsLimitPer1000=400']) } } as MasterConfig;
  await tick(raised);
  const next = await fresh();
  assert.deepEqual(next.outcomes.map((reading: any) => [reading.name, reading.past]), [['mergeToLive', false], ['redMain', false], ['reverts', false], ['reactive', true]]);
  assert.match((await leadStatus(raised)).outcomes ?? '', /^Last 24 h: Slowest merges to go live \d+ min \(limit 600 min\) · Main red 50 min \(limit 60 min\) · Reverts per 1,000 merges 333 \(limit 400\) · Fixes 33% \(limit 30%, past\)$/);
  const second = loop(raised);
  await runCycle(second.config, state, second.effects, () => morning + 24 * hour);
  await runCycle(second.config, state, second.effects, () => morning + 26 * hour);
  assert.equal(outcomeWakes().length, 2, wakes.join('\n---\n'));
  assert.match(outcomeWakes()[1]!, /Fixes: 33% over the last 24 hours, past its limit of 30%/);
  assert.doesNotMatch(outcomeWakes()[1]!, /Slowest merges to go live:|Main red:|Reverts per 1,000 merges:/);

  // Numbers within their limits wake nobody.
  const calm = { ...raised, run: { ...raised.run, reactiveLimitPercent: 50 } } as MasterConfig;
  await tick(calm);
  assert.deepEqual((await fresh()).outcomes.map((reading: any) => reading.past), [false, false, false, false]);
  const third = loop(calm);
  await runCycle(third.config, state, third.effects, () => morning + 48 * hour);
  await runCycle(third.config, state, third.effects, () => morning + 50 * hour);
  assert.equal(outcomeWakes().length, 2, 'no wake when every number is within its limit');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateCauses, readGateRecord } from '../src/batch-gate.js';
import { waitsForGreenMain } from '../src/batch-gate-status.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { heldRevertItem } from '../src/daemon/control-plane.js';
import { gatePushHold } from '../src/daemon/gate-revert-hold.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { Engine } from '../src/engine.js';
import { commands } from '../src/engine/commands/schemas.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { tipRevertsMerge } from '../src/merge-writer/serve-revert.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import type { Principal, Work } from '../src/model.js';
import { isGateRepair, isHotfix } from '../src/model/merge-queue.js';
import { RefusedResponse } from '../src/model/refusal.js';
import { whyAndSimplestRefusal } from '../src/model-boundary/work.js';
import { mainworksRepository } from '../src/scenarios.js';
import { api, apiOk } from './helpers/api.js';
import { gateWorld, passingTrial } from './helpers/gate-world.js';
import { git } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { withDatabase } from './helpers/postgres.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5626: on 12-10 the batch gate held with "the revert of GY-N's merge does not apply cleanly" and nothing was
// filed, so main stayed red until the Lead read the hold. A culprit whose revert does not apply on main's tip now
// files one priority-0 hotfix before the gate holds, once per culprit and failing check, and the hold names it.

const proof = 'unit:tests/held-revert-forward-fix.test.ts';
const page = 'e2e:page';
const key = 'held-revert:GY-2:e2e:page', buildKey = 'held-revert:GY-2:build';
const item = (name: string, proofs: readonly string[] = ['unit:works']): Work => workFixture({ key: name, title: `${name} change`, description: `${name} change`, criteria: [{ id: 'AC-1', text: 'works', proofs: [...proofs] }], mergeLedger: null });
const failingBuild = { ...passingTrial, build: 'fail', failingCase: 'the build step npm run build failed: tsc exited 1', logTail: '> tsc --noEmit\nsrc/app.ts(1,10): error TS2305: Module has no exported member.' } as MergeTrialRun;
const failingPage = { ...passingTrial, e2e: [{ proof: page, case: 'page', executed: 1, failed: 1,
  failingStep: 'step 2 module a works: exit 1', failedStep: { index: 1, name: 'module a works', reason: 'exit 1' }, output: ['a.test.ts: exit 1'] }] } as MergeTrialRun;
/** A revert that builds worse than the tip did: a failure of its own, never the tip's own break read as the base still failing. */
const failingOtherwise = { ...passingTrial, build: 'fail', failingCase: 'the build step npm run build failed: vite exited 1', logTail: 'vite: build failed' } as MergeTrialRun;
const short = (sha: string) => sha.slice(0, 12);

/** The control plane as the loop reaches it, stood in for: the items filed, the notes on them and every write it was asked. */
function plane() {
  const items: Work[] = [], notes: { item: string; text: string }[] = [], asked: { item: Record<string, unknown>; key: string }[] = [];
  let refusal: Error | null = null;
  const createWork: NonNullable<MergeWriterReads['createWork']> = async (input, idempotencyKey) => {
    asked.push({ item: input as unknown as Record<string, unknown>, key: idempotencyKey ?? '' });
    if (refusal) throw refusal;
    // create.ts: an open item that already has the title refuses a second one, naming it.
    const open = items.find(entry => entry.stage !== 'done' && entry.title === input.title);
    if (open) throw new RefusedResponse(`Mainworks refused work (409): An open item already has this title: ${open.key}`, 409, { code: 'duplicate-title', key: open.key, error: `An open item already has this title: ${open.key}` });
    const at = new Date().toISOString(), filed = `GY-${100 + items.length}`;
    items.push(workFixture({ ...input, key: filed, stage: 'backlog', createdAt: at, updatedAt: at, stageEnteredAt: at } as Partial<Work> & Record<string, unknown>));
    return { key: filed };
  };
  const note: NonNullable<MergeWriterReads['note']> = async (target, text) => {
    if (refusal) throw refusal;
    const found = items.find(entry => entry.id === target.id);
    assert.ok(found, `a note names an item the plane holds: ${target.key}`);
    notes.push({ item: found.key, text });
  };
  return { items, notes, asked, createWork, note, refuse: (error: Error | null) => { refusal = error; } };
}

/** What the loop uses to reach the control plane; none of it when the install has no identity to file work with. */
type Board = Partial<Pick<ReturnType<typeof plane>, 'createWork' | 'note' | 'items'>>;

interface Scene {
  /** The check GY-2's merge breaks: the build, or the e2e case GY-1 binds (default the build). */
  check?: typeof page;
  /** GY-1 adds the case it binds, so the gate may fall back to reverting GY-1. */
  introduced?: boolean;
  /** The repository the install manages (default Mainworks's own). */
  repository?: string;
  /** A later merge rewrote GY-2's own file, so GY-2's revert no longer applies (default); without it the revert applies. */
  rewritten?: boolean;
  /** What each revert's own trial answers (default a pass). */
  revertTrial?: MergeTrialRun;
}

/**
 * Main past its verified base holds GY-1, GY-2 and GY-3 as merges, GY-2's breaking the scene's check on every commit
 * that holds it un-reverted. The gate runs as the loop's own step over the coordinator checkout, its checks answered
 * from git and its filings and notes going through `board`. Each `gate()` is one loop cycle.
 */
async function world(label: string, board: Board, scene: Scene = {}) {
  const check = scene.check ?? 'build', breaking = scene.check === page ? failingPage : failingBuild;
  const yard = await gateWorld(label, {
    repository: scene.repository ?? mainworksRepository,
    files: {
      'package.json': JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }),
      ...(scene.check === page && !scene.introduced ? { 'e2e/cases/page.json': '{}' } : {}),
    },
    change: async land => {
      await land.merge('gy-1', scene.introduced ? 'e2e/cases/page.json' : 'one.ts', scene.introduced ? '{}' : 'one\n', 'GY-1: change', 'Merge GY-1: change');
      await land.merge('gy-2', 'two.ts', 'two\n', 'GY-2: change', 'Merge GY-2: change');
      if (scene.rewritten !== false) await land.merge('gy-3', 'two.ts', 'rewritten\n', 'GY-3: rewrite', 'Merge GY-3: rewrite');
    },
  });
  const { coordinator, tip } = yard;
  const [first, culpritSha] = git(coordinator, 'log', '--first-parent', '--format=%H', `${yard.verified}..${tip}`).split('\n').reverse();
  const pushes: string[] = [];
  const broken = async (commit: string) => {
    const holds = await yard.git(['merge-base', '--is-ancestor', culpritSha!, commit]).then(() => true, () => false);
    return holds && !await tipRevertsMerge(yard.git, commit, culpritSha!);
  };
  const reads = yard.reads({
    trial: async (commit, _files, trialled, _base, onStep) => {
      onStep?.('install');
      return trialled.key === gateTrialKey ? (await broken(commit) ? breaking : passingTrial) : (scene.revertTrial ?? passingTrial);
    },
    push: async (commit, baseTip) => {
      try { git(coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${commit}:refs/heads/main`); pushes.push(commit); return 'pushed' as const; }
      catch { return 'rejected' as const; }
    },
  });
  const cycle = yard.cycle({ ...reads, createWork: board.createWork, note: board.note });
  const landed = [item('GY-1', scene.check === page ? [page] : undefined), item('GY-2'), ...(scene.rewritten === false ? [] : [item('GY-3')])];
  return {
    ...yard, check, culpritSha: culpritSha!, first, pushes, landed, get state() { return cycle.state; },
    /** One loop cycle over main as it stands; `read` is what that cycle read of the board (default the landings and the stood-in plane's items). */
    gate: async (read?: () => readonly Work[] | Promise<readonly Work[]>) => {
      cycle.snapshot.work = [...(read ? await read() : [...landed, ...board.items ?? []])];
      const flight = (await batchGateStep(cycle))!;
      await flight.gate; await flight.diagnostics;
    },
    /** A merge lands on main, as a later batch holds it. */
    land: async (name: string) => { const at = await yard.merge(name.toLowerCase(), `${name.toLowerCase()}.ts`, `${name.toLowerCase()}\n`, `${name}: change`, `Merge ${name}: change`); landed.push(item(name)); return at; },
    /** The install gains its identity to file work with. */
    wire: (identity: Board) => { Object.assign(cycle.effects.mergeWriter, { createWork: identity.createWork, note: identity.note }); },
    /** What the loop's standing lines say. */
    said: () => Object.values(cycle.state.actions).map(action => action.detail),
  };
}

const holdOf = (culpritSha: string, tip: string) => `the revert of GY-2's merge ${short(culpritSha)} does not apply cleanly on ${short(tip)}: two.ts`;
const held = (hotfix: string, tip: string, culpritSha: string, again = false) => `${holdOf(culpritSha, tip)}; hotfix ${hotfix} ${again ? 'is already filed' : 'is filed'}`;

test(`${proof} — the hotfix is a priority-0 bug titled 'Hotfix: main fails CHECK since GY-N', keyed per culprit and check, whose criterion is the loop's own word that the check passes on main again; it lands while main is red, and the create route takes it`, () => {
  const hotfix = heldRevertItem({ title: 'Hotfix: main fails e2e:smoke since GY-2', description: 'Main fails smoke.', key: 'held-revert:GY-2:e2e:smoke' }, 'e2e:smoke',
    'main', mainworksRepository, { unitRunner: true, preMergeChecks: ['browser-tests/', 'test'], coreCase: 'create-work-item' });
  assert.deepEqual([hotfix.title, hotfix.type, hotfix.priority, hotfix.faultKey], ['Hotfix: main fails e2e:smoke since GY-2', 'bug', 0, 'held-revert:GY-2:e2e:smoke']);
  assert.deepEqual(hotfix.criteria, [
    { id: 'AC-1', text: 'The fault is fixed at its cause, not skipped or weakened; a new test pins it and fails without the fix', proofs: ['unit:e2e-smoke-pinned'] },
    { id: 'AC-2', text: 'The batch gate passes e2e:smoke on main again and creating a work item still works', proofs: ['manual:batch-gate-repaired', 'e2e:work-item-intake'] },
  ], 'the fix binds the pinning proof a gate filing names from its check, and the gate passing that check on main is the loop\'s own attestation');
  assert.deepEqual([isHotfix(hotfix), isGateRepair(hotfix), waitsForGreenMain(hotfix)], [true, true, false], 'it lands while main is red, ahead of ordinary work');
  assert.equal(whyAndSimplestRefusal(hotfix), null);
  commands.create.parse({ ...hotfix, reason: 'Filed by the batch gate on main' });

  // Another culprit failing another check is its own item, and a repository without a unit runner binds proofs it can run.
  const build = heldRevertItem({ title: 'Hotfix: main fails build since GY-3', description: 'Main fails the build.', key: 'held-revert:GY-3:build' }, 'build', 'main', 'owner/project', { unitRunner: false });
  assert.deepEqual([build.faultKey, build.priority, build.criteria[0]!.proofs, build.criteria[1]], ['held-revert:GY-3:build', 0, ['e2e:build-pinned'],
    { id: 'AC-2', text: 'The batch gate passes build on main again and a new E2E case build-pinned passes', proofs: ['manual:batch-gate-repaired', 'e2e:build-pinned'] }]);
  const red = heldRevertItem({ title: `Hotfix: main fails ${page} since GY-3`, description: 'Main fails the page.', key: 'held-revert:GY-3:e2e:page' }, page, 'main', 'owner/project', { unitRunner: false });
  assert.deepEqual(red.criteria.map(criterion => criterion.proofs), [[page], ['manual:batch-gate-repaired', page]], 'without a unit runner the failing case is its own proof');
  commands.create.parse({ ...build, reason: 'Filed by the batch gate on main' });
});

test(`e2e:held-revert-files-forward-fix — a culprit's revert that does not apply on main's tip holds the release check only after it files one priority-0 hotfix naming the culprit's merge, the failing check and step and the conflicting paths, and the hold names it; a later hold for the same culprit and check notes the new tip on that open item instead of filing another`, { timeout: 180_000 }, async () => {
  const board = plane();
  const yard = await world('held-revert-forward-fix', board, { check: page });
  await yard.gate();

  // GY-3 rewrote GY-2's file after it, so GY-2 cannot be taken back out: the gate held and pushed nothing.
  let record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.tip, record.held?.tip, yard.pushes], ['held', yard.tip, yard.tip, []], `the gate held: ${JSON.stringify(record.lastOutcome)}`);
  // One priority-0 bug was filed, once, through the loop's own create path.
  assert.deepEqual(board.asked.map(entry => entry.key), [key]);
  const hotfix = board.asked[0]!.item;
  assert.deepEqual([hotfix.title, hotfix.type, hotfix.priority, hotfix.faultKey, board.items.map(entry => entry.key)], [`Hotfix: main fails ${page} since GY-2`, 'bug', 0, key, ['GY-100']]);
  assert.equal(hotfix.description, [
    `Main's tip ${short(yard.tip)} fails ${page} since GY-2's merge ${short(yard.culpritSha)}, and the batch gate cannot take that merge back out: its revert does not apply cleanly on ${short(yard.tip)}, conflicting at two.ts. It failed at step 2 module a works.`,
    `Fix main so ${page} passes on its tip again: resolve the conflict on those paths and take the merge back out, or fix the failure forward. Until then the batch gate holds every release. The failing run reported: step 2 module a works: exit 1.\n\nThe last lines of its output:\n\n\`\`\`\na.test.ts: exit 1\n\`\`\``,
  ].join('\n\n'), "the description names the tip, the check and its failing step, the culprit's merge and the conflicting paths, then what failed and what to do");
  assert.deepEqual(hotfix.criteria, [
    { id: 'AC-1', text: 'The fault is fixed at its cause, not skipped or weakened; a new test pins it and fails without the fix', proofs: ['unit:e2e-page-pinned'] },
    { id: 'AC-2', text: `The batch gate passes ${page} on main again and creating a work item still works`, proofs: ['manual:batch-gate-repaired', 'e2e:work-item-intake'] },
  ], 'its criteria require the check to pass on main');
  commands.create.parse({ ...hotfix, reason: 'Filed by the batch gate on main' });
  // The hold names the filed key, wherever the hold is read.
  assert.deepEqual([record.held?.reason, record.lastOutcome?.reason, record.filed?.[key]?.item, gateCauses(record).map(cause => cause.detail)],
    [held('GY-100', yard.tip, yard.culpritSha), held('GY-100', yard.tip, yard.culpritSha), 'GY-100', [`Batch gate held: ${held('GY-100', yard.tip, yard.culpritSha)}`]], 'the record, the outcome, the cause that wakes the Lead');
  assert.ok(yard.said().includes(`Batch gate on ${short(yard.tip)}: held: ${held('GY-100', yard.tip, yard.culpritSha)}`), `the loop's standing line names the hotfix: ${JSON.stringify(yard.said())}`);

  // The held tip waits for main to move: nothing runs and nothing is filed again.
  await yard.gate();
  assert.equal(board.asked.length, 1, 'the held tip files nothing more');

  // Main moves and the gate run on the new tip holds the same way: the open hotfix is noted, not filed twice.
  const later = await yard.land('GY-7');
  await yard.gate();
  record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.held?.tip], ['held', later], `the new tip holds too: ${JSON.stringify(record.lastOutcome)}`);
  assert.deepEqual([board.items.length, board.asked.length, board.notes[0]!.item], [1, 1, 'GY-100'], 'nothing new is filed while the hotfix is open; the create path is not asked again');
  assert.equal(board.notes.length, 1);
  assert.equal(board.notes[0]!.text, (hotfix.description as string).replace(`Main's tip ${short(yard.tip)} fails`, `Main's tip ${short(later)} fails`).replace(`on ${short(yard.tip)}, conflicting`, `on ${short(later)}, conflicting`),
    'the open hotfix is noted with the same facts on the new tip');
  assert.equal(record.held?.reason, held('GY-100', later, yard.culpritSha, true), 'the hold still names the hotfix');
  assert.deepEqual([yard.pushes, board.items[0]!.stage, gatePushHold(yard.state)], [[], 'backlog', null], 'nothing was pushed, the hotfix stays open and no push is held');
});

test(`${proof} — over the real control plane the hotfix is the item the create route stores, a later hold's note lands on it, and the repeat the plane refuses for that open item's title files nothing`, { timeout: 180_000 }, async () => {
  const store = await withDatabase('held-revert-forward-fix');
  await store.init();
  const engine = new Engine(store, 120, 'owner/project');
  const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' }, loop: Principal = { id: 'mainworks-master', role: 'coordinator' };
  const tokenOf = (principal: Principal) => `${principal.id}-token-${'x'.repeat(32)}`, agent = `held-revert-operator-agent-${'z'.repeat(32)}`;
  const { server } = await import('../src/server.js');
  const { url, close } = await listen(server(engine, [admin, loop].map(principal => ({ ...principal, token: tokenOf(principal) }))));
  try {
    // The operator agent the loop files work as, set up as an install sets one up.
    await apiOk(url, tokenOf(admin), 'operator-agents', { body: { id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: agent, reason: 'File the loop\'s hotfixes' } });
    // The loop's own calls, as daemon/effects-production.ts makes them: a create as the operator agent, a note as the coordinator, a refusal carrying the plane's body.
    const call = async (path: string, token: string, body: unknown, idempotencyKey: string) => {
      const { status, body: answer } = await api(url, token, path, { body, key: idempotencyKey });
      if (status !== 200) throw new RefusedResponse(`Mainworks refused ${path} (${status}): ${answer?.error}`, status, answer);
      return answer;
    };
    const yard = await world('held-revert-forward-fix-plane', {
      createWork: (input, idempotencyKey) => call('work', agent, input, idempotencyKey),
      note: (target, text, idempotencyKey) => call(`work/${target.id}/request`, tokenOf(loop), { type: 'note', reason: text }, idempotencyKey),
    }, { check: page, repository: 'owner/project' });
    const hotfixes = async () => (await store.pool.query('SELECT document FROM work_items WHERE document->>\'faultKey\' = $1', [key])).rows.map(row => row.document as Work);
    /** The board as each cycle reads it from the plane. */
    const boardView = async () => [...yard.landed, ...(await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work)];

    await yard.gate(boardView);
    let record = readGateRecord(yard.file)!;
    assert.equal(record.held?.reason, held('GY-1', yard.tip, yard.culpritSha), 'the hold names the item the plane filed');
    const [hotfix] = await hotfixes();
    assert.deepEqual([hotfix!.key, hotfix!.title, hotfix!.type, hotfix!.priority, hotfix!.stage, hotfix!.faultKey, hotfix!.criteria.map(criterion => criterion.proofs)],
      ['GY-1', `Hotfix: main fails ${page} since GY-2`, 'bug', 0, 'backlog', key, [['unit:e2e-page-pinned'], ['manual:batch-gate-repaired', page]]], 'the create route stored the hotfix as filed');
    assert.ok(hotfix!.description.startsWith(`Main's tip ${short(yard.tip)} fails ${page} since GY-2's merge ${short(yard.culpritSha)}`), `its description names the tip, the check and the culprit's merge: ${hotfix!.description}`);

    // Main moves and the next cycle's board holds the hotfix: the note lands on the stored item and nothing else is filed.
    const later = await yard.land('GY-7');
    await yard.gate(boardView);
    record = readGateRecord(yard.file)!;
    assert.deepEqual([record.held?.reason, (await hotfixes()).length], [held('GY-1', later, yard.culpritSha, true), 1]);
    assert.deepEqual(((await hotfixes())[0]!.agentRequests ?? []).map(request => [request.type, request.reason.slice(0, `Main's tip ${short(later)} fails`.length)]),
      [['note', `Main's tip ${short(later)} fails`]], 'the new tip is noted on the open hotfix');

    // That cycle's board predates the hotfix: the plane's own refusal names the open item, and nothing new is filed.
    const last = await yard.land('GY-9');
    await yard.gate(() => yard.landed);
    record = readGateRecord(yard.file)!;
    assert.deepEqual([record.held?.reason, (await hotfixes()).length], [held('GY-1', last, yard.culpritSha, true), 1]);
    assert.deepEqual(yard.pushes, [], 'nothing was pushed throughout');
  } finally { await close(); await store.close(); }
});

test(`${proof} — a hold whose snapshot predates the hotfix still names it and files nothing new; once the hotfix closes, the same hold files a new one`, { timeout: 180_000 }, async () => {
  const board = plane();
  const yard = await world('held-revert-forward-fix-snapshot', board);
  await yard.gate();
  const build = board.asked[0]!.item;
  assert.deepEqual([board.asked.map(entry => entry.key), build.title, build.priority], [[buildKey], 'Hotfix: main fails build since GY-2', 0]);
  assert.ok((build.description as string).includes(`conflicting at two.ts. It failed at the build step npm run build.`), `the build's failing step is named: ${build.description}`);
  assert.equal(readGateRecord(yard.file)!.held?.reason, held('GY-100', yard.tip, yard.culpritSha));

  // The loop's next cycle read the board before the hotfix existed: the plane's own refusal names the open item.
  const later = await yard.land('GY-7');
  await yard.gate(() => yard.landed);
  let record = readGateRecord(yard.file)!;
  assert.deepEqual([record.held?.tip, record.held?.reason], [later, held('GY-100', later, yard.culpritSha, true)], 'the hold still names the hotfix');
  assert.deepEqual([board.items.length, board.notes, board.asked.map(entry => [entry.key, entry.item.title])], [1, [], [[buildKey, build.title], [`${buildKey}:GY-100`, build.title]]],
    'the plane refused the second create because the open item already has the title, so nothing new is filed');

  // The hotfix closes without repairing main: the same hold on a newer tip files a new one.
  board.items[0]!.stage = 'done';
  const last = await yard.land('GY-9');
  await yard.gate();
  record = readGateRecord(yard.file)!;
  assert.deepEqual([record.held?.tip, record.held?.reason, board.items.map(entry => entry.key)], [last, held('GY-101', last, yard.culpritSha), ['GY-100', 'GY-101']]);
  assert.deepEqual(board.asked.slice(1).map(entry => entry.key), [`${buildKey}:GY-100`, `${buildKey}:GY-100:1`], 'the refused repeat and then the refile, each under a key naming the closed item');
  assert.deepEqual(yard.pushes, [], 'nothing was pushed throughout');
});

test(`${proof} — a control plane that refuses the create still gets its hold, which says the hotfix was not filed and why; the next hold on a newer tip files it and the record's note goes`, { timeout: 180_000 }, async () => {
  const board = plane();
  const yard = await world('held-revert-forward-fix-refused', board);
  board.refuse(new Error('fetch failed'));
  await yard.gate();
  let record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.held?.reason, record.filed, record.notes], ['held', `${holdOf(yard.culpritSha, yard.tip)}; the hotfix was not filed (fetch failed)`, {}, [`${buildKey}: fetch failed`]],
    'the gate holds all the same, and its reason and record say what was not done');
  assert.deepEqual(gateCauses(record).map(cause => cause.detail), [`Batch gate held: ${record.held!.reason}`], 'the cause that wakes the Lead carries it');

  board.refuse(null);
  const later = await yard.land('GY-7');
  await yard.gate();
  record = readGateRecord(yard.file)!;
  assert.deepEqual([record.held?.reason, board.items.map(entry => entry.key), record.notes, record.filed?.[buildKey]?.item], [held('GY-100', later, yard.culpritSha), ['GY-100'], [], 'GY-100'], 'the next hold files the hotfix and clears the note');
});

test(`${proof} — a control plane that refuses the later hold's note leaves the hold naming the open hotfix, and says the tip was not noted on it; the hold after that notes its own tip`, { timeout: 180_000 }, async () => {
  const board = plane();
  const yard = await world('held-revert-forward-fix-note', board, { check: page });
  await yard.gate();
  board.refuse(new Error('fetch failed'));
  const later = await yard.land('GY-7');
  await yard.gate();
  let record = readGateRecord(yard.file)!;
  assert.equal(record.held?.reason, `${holdOf(yard.culpritSha, later)}; hotfix GY-100 is already filed; this tip was not noted on it (fetch failed)`, 'the hotfix stands; only its note failed');
  assert.deepEqual([board.items.length, board.notes, board.asked.length, record.notes], [1, [], 1, [`${key}: fetch failed`]], 'nothing is filed or noted, and the record keeps the failure');

  board.refuse(null);
  const last = await yard.land('GY-9');
  await yard.gate();
  record = readGateRecord(yard.file)!;
  assert.deepEqual([record.held?.reason, record.notes], [held('GY-100', last, yard.culpritSha, true), []], "the next hold notes its tip and the record's note goes");
  assert.deepEqual(board.notes.map(note => note.text.slice(0, `Main's tip ${short(last)} fails ${page}`.length)), [`Main's tip ${short(last)} fails ${page}`]);
});

test(`${proof} — a loop with no identity to file work with holds all the same and says no hotfix was filed; once it has the identity, the next hold files it`, { timeout: 180_000 }, async () => {
  const board = plane();
  const yard = await world('held-revert-forward-fix-unwired', {}, { check: page });
  await yard.gate();
  let record = readGateRecord(yard.file)!;
  assert.deepEqual([record.held?.reason, record.filed?.[key]?.item, board.asked], [`${holdOf(yard.culpritSha, yard.tip)}; the hotfix was not filed`, null, []], 'the gate holds and its reason says nothing was filed');

  yard.wire(board);
  const later = await yard.land('GY-7');
  await yard.gate();
  record = readGateRecord(yard.file)!;
  assert.deepEqual([record.held?.reason, board.items.map(entry => entry.key)], [held('GY-100', later, yard.culpritSha), ['GY-100']], 'the next hold files the hotfix');
});

test(`${proof} — a hold for any other reason files no hotfix: a revert that applies but fails its own trial holds as before`, { timeout: 180_000 }, async () => {
  const board = plane();
  const yard = await world('held-revert-forward-fix-trial', board, { rewritten: false, revertTrial: failingOtherwise });
  await yard.gate();
  const record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, board.asked, board.items, yard.pushes], ['held', [], [], []], 'nothing is filed');
  const reason = record.held?.reason ?? '';
  assert.ok(reason.startsWith(`the revert of GY-2's merge ${short(yard.culpritSha)} failed its trial: `), `the hold names its own reason: ${reason}`);
  assert.ok(!reason.includes('hotfix'), `no hotfix is spoken of: ${reason}`);
});

test(`${proof} — a culprit's revert that does not apply while the landing that added the case can be reverted files nothing: the gate reverts that landing instead of holding`, { timeout: 180_000 }, async () => {
  const board = plane();
  const yard = await world('held-revert-forward-fix-fallback', board, { check: page, introduced: true });
  await yard.gate();
  const record = readGateRecord(yard.file)!;
  assert.equal(record.lastOutcome?.outcome, 'reverted', JSON.stringify(record.lastOutcome));
  assert.equal(record.held, null, 'no hold');
  assert.equal(record.lastOutcome?.reason, `reverted GY-1 for failing ${page} (${holdOf(yard.culpritSha, yard.tip)}; reverted GY-1, which added ${page}, instead)`);
  assert.deepEqual(board.asked.map(entry => entry.key), [`gate-reland:${yard.first}`], 'only the re-land of the reverted landing is filed');
  assert.deepEqual(yard.pushes, [git(yard.origin, 'rev-parse', 'main')], 'that landing came off main');
});

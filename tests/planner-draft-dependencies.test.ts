import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { runPlanner } from '../src/master/planner.js';
import { plannerPrompt } from '../src/daemon/planner.js';
import { RefusedResponse } from '../src/model/refusal.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { api, apiOk } from './helpers/api.js';
import { adminToken, pipelineWorld, pipelineLoop, cycleUntil, git } from './helpers/pipeline-world.js';

const proof = 'unit:planner-draft-dependencies';
const draft = (title: string, dependencies?: string[]) => ({ title, why: 'Build the next stage.', simplest: 'Reuse the preceding stage.', type: 'chore', ...(dependencies ? { dependencies } : {}) });

test(`${proof} — files a three-draft chain and dispatches each stage only after its predecessor really merges`, { timeout: 120_000 }, async () => {
  const world = await pipelineWorld('planner-draft-dependencies');
  try {
    const file = (drafts: ReturnType<typeof draft>[]) => runPlanner(world.checkout, world.config, { brief: 'Build a dependency chain.', openTitles: [], freeSlots: 4 }, {
      flow: async () => null, workSnapshot: async () => ({ work: await world.work() }), growingSourceFiles: () => [],
      select: async () => ({ account: { name: 'planner', kind: 'claude', environment: {} } as never, health: null, skipped: [] }),
      headless: async () => JSON.stringify(drafts),
      createWork: async (body, key) => {
        const result = await api(world.url, adminToken, 'work', { body, key });
        if (result.status !== 200) throw new RefusedResponse(result.body.error, result.status, result.body);
        return result.body;
      },
    });
    const outcome = await file([draft('Create the shared stage'), draft('Use the shared stage', ['Create the shared stage']), draft('Expose the composed stage', ['Use the shared stage'])]);
    assert.ok('filed' in outcome);
    const items = await world.work();
    assert.equal(items.length, 3);
    assert.deepEqual(items.map(item => item.dependencies), [[], [items[0]!.id], [items[1]!.id]]);
    const criteria = [{ id: 'AC-1', text: 'The stage works', proofs: ['unit:declared', 'e2e:fixture'] }];
    for (const item of items) {
      await apiOk(world.url, adminToken, `work/${item.id}/requirements`, { body: { expectedPolicyRevision: item.policyRevision, reason: 'Sharpen the draft', criteria, dependencies: item.dependencies, exclusiveResources: [] } });
      await apiOk(world.url, adminToken, `work/${item.id}/ready`, { body: { reason: 'Release the chain' } });
    }
    const worker = { id: 'worker', role: 'worker' } as const;
    const pull = async () => { await world.engine.reconcile(); return world.engine.pullAssignment(worker, {}, randomUUID()); };
    const loop = pipelineLoop({ ...world, snapshot: world.work }, { gate: false });
    for (const [index, expected] of items.entries()) {
      const assigned = (await pull()).assigned;
      assert.equal(assigned?.key, expected.key, 'dispatch follows dependency order');
      assert.equal((await pull()).assigned, null, 'the next stage cannot dispatch while its predecessor builds');
      git(world.checkout, 'fetch', '-q', 'origin', 'main');
      const branch = `mainworks/chain-${index}-1`;
      const checkout = await temporaryDirectory(`stage-${index}`, world.root);
      git(world.checkout, 'worktree', 'add', '-qb', branch, checkout, 'origin/main');
      await writeFile(join(checkout, `stage-${index}.txt`), `Stage ${index}\n`);
      git(checkout, 'add', '-A'); git(checkout, 'commit', '-qm', expected.title);
      const head = git(checkout, 'rev-parse', 'HEAD');
      await world.engine.execute(worker, 'workspace', expected.id, { epoch: assigned!.epoch, host: 'fixture', path: checkout, branch }, randomUUID());
      await world.engine.execute(worker, 'submit', expected.id, { epoch: assigned!.epoch, head }, randomUUID());
      assert.equal((await pull()).assigned, null, 'submission alone does not unblock the next stage');
      await cycleUntil(loop, `${expected.key} merges`, async () => (await world.work()).find(item => item.id === expected.id)?.stage === 'done');
      assert.ok((await world.work()).find(item => item.id === expected.id)?.delivery?.mergedAt);
      assert.equal(git(world.origin, 'show', `main:stage-${index}.txt`), `Stage ${index}`);
    }
    // Unavailable references must never silently turn dependent work into parallel work.
    await assert.rejects(file([draft('Missing prerequisite consumer', ['Unknown draft'])]), /Unknown draft/);
    assert.equal((await world.work()).length, 3);
    await file([draft('Independent foundation')]);
    await assert.rejects(file([draft('Independent foundation'), draft('Duplicate prerequisite consumer', ['Independent foundation'])]), /Independent foundation/);
    assert.equal((await world.work()).length, 4);
    const independent = await file([draft('Independent follow-up'), draft('Unrelated improvement')]);
    assert.ok('filed' in independent && independent.filed.length === 2);
    assert.deepEqual((await world.work()).filter(item => independent.filed.includes(item.key)).map(item => item.dependencies), [[], []]);
    await assert.rejects(file([draft('Forward consumer', ['Later prerequisite']), draft('Later prerequisite')]), /Later prerequisite/);
    await assert.rejects(file([draft('Self consumer', ['Self consumer'])]), /Self consumer/);
    assert.equal((await world.work()).length, 6, 'invalid references create no work');
    await assert.rejects(file([{ ...draft('Malformed consumer'), dependencies: 'Independent foundation' as unknown as string[] }]), /dependencies must be an array/);
    const sweeps = await file([draft('Migrate tests a-* through m-*'), draft('Migrate tests h-* through z-*', ['Migrate tests a-* through m-*'])]);
    assert.ok('filed' in sweeps && sweeps.filed.length === 2);
    const sweepItems = (await world.work()).filter(item => sweeps.filed.includes(item.key));
    assert.deepEqual(sweepItems[1]!.dependencies, [sweepItems[0]!.id], 'explicit and inferred sweep dependencies share one edge');
  } finally { await world.close(); }
});

test(`${proof} — prompt describes earlier-title references, code dependency chains and independent parallel work`, () => {
  const prompt = plannerPrompt({ brief: null, flow6h: null, openTitles: [] });
  assert.match(prompt, /"dependencies".*earlier.*title/i);
  assert.match(prompt, /chain.*code.*builds on/i);
  assert.match(prompt, /independent.*parallel/i);
});

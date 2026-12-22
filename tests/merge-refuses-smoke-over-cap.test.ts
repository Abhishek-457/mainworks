import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeOne, smokeStepCap, smokeStepCount } from '../src/merge-writer/executor.js';
import { gitRepo } from './helpers/git-repo.js';
import { mergePortsFixture, testStageItem } from './helpers/merge-writer-cycle.js';

// Two heads each leaving smoke at its cap merged into 26 steps on main (GY-4751 after GY-4842): with no
// per-head trial, the merge writer counts the merged tree's smoke steps and refuses the head that takes it over.
const step = (name: string) => ({ kind: 'command', name, run: 'true' });

test('unit:merge-refuses-smoke-over-cap — a head whose merge takes e2e:smoke over its cap is refused for rework before its push; one that stays at the cap lands', async () => {
  const repo = await gitRepo({ label: 'smoke-cap', files: {
    'e2e/cases/smoke.json': JSON.stringify({ id: 'smoke', title: 'smoke', steps: Array.from({ length: smokeStepCap - 2 }, (_, at) => step(`s${at}`)) }),
    'e2e/cases/smoke.d/GY-1.json': JSON.stringify(step('one')),
  } });
  const base = repo.head;
  repo.git('checkout', '-q', '-b', 'at-cap');
  writeFileSync(join(repo.root, 'e2e/cases/smoke.d/GY-2.json'), JSON.stringify([step('two')]));
  repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'one step: at the cap');
  const atCap = repo.git('rev-parse', 'HEAD');
  writeFileSync(join(repo.root, 'e2e/cases/smoke.d/GY-3.json'), JSON.stringify([step('three'), step('four')]));
  repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'two more: over the cap');
  const over = repo.git('rev-parse', 'HEAD');
  const smokeSteps = (commit: string) => smokeStepCount(async (...args) => repo.git(...args), commit);
  assert.deepEqual(await Promise.all([base, atCap, over].map(smokeSteps)), [smokeStepCap - 1, smokeStepCap, smokeStepCap + 2]);

  const land = async (mergeSha: string) => {
    const pushed: string[] = [];
    const ports = mergePortsFixture({ fetch: async () => base, merge: async () => ({ mergeSha, files: ['e2e/cases/smoke.d/GY-3.json'] }), smokeSteps,
      push: async sha => { pushed.push(sha); return 'pushed'; } });
    return { outcome: await mergeOne(ports, testStageItem('GY-3', 1, Date.now(), { head: mergeSha, baseTip: base })), pushed };
  };
  const refused = await land(over);
  assert.equal(refused.outcome.outcome, 'refused');
  assert.equal(refused.outcome.outcome === 'refused' && refused.outcome.cause, 'trial-failed', 'the refusal grounds a rework');
  assert.match(refused.outcome.outcome === 'refused' ? refused.outcome.reason : '', /e2e:smoke would have 27 steps on main after this merge, over its cap of 25 .*pin your test instead with e2e\/cases\/smoke\.d\/GY-N\.json/);
  assert.deepEqual(refused.pushed, [], 'nothing is pushed');
  assert.equal((await land(atCap)).outcome.outcome, 'merged', 'a merge that stays at the cap lands');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannerE2eWorld } from './helpers/planner-fixture.js';
import { coordinatorToken, cycleUntil, worldLoop } from './helpers/pipeline-world.js';
import { apiOk } from './helpers/api.js';
import { until } from './helpers/until.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './helpers/git-repo.js';

const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `export const ${prefix}${i} = ${i};\n`).join('');

// GY-3845: on a running test install the planner prompt contains a recently delivered item's title.
test('e2e:planner-sees-delivered — on a running test install the planner prompt contains a recently delivered item title and skips moved lines in its growing files', { timeout: 120_000 }, async () => {
  const p = await plannerE2eWorld('planner-sees-delivered', { openOnlySnapshot: true });
  try {
    // Deliver one real item through the running test install.
    const deliveredTitle = 'Record per-file trial test timings';
    const submitted = await p.world.submit(deliveredTitle, { 'site/note.txt': 'delivered\n' });
    const mergeLoop = worldLoop(p.world, { gate: false });
    await cycleUntil(mergeLoop, `${submitted.key} delivered`, async () => (await p.world.work()).find(item => item.id === submitted.id)?.stage === 'done');
    const afterMerge = (await p.world.work()).find(item => item.id === submitted.id)!;
    assert.equal(afterMerge.stage, 'done', 'submitted item was delivered on the running test install');
    assert.ok(afterMerge.delivery?.mergedAt, 'delivered item records mergedAt');
    // GY-5603: the planner reads the flow numbers lead status reads; wait until the install has measured the merge.
    await until(async () => {
      const flow = await apiOk(p.world.url, coordinatorToken, 'flow') as { measured?: false; '6h'?: { merges: number } };
      return !('measured' in flow) && flow['6h']?.merges === 1;
    }, 'the install measured the merge');

    // GY-5604: the planner's root has a growth commit, then a commit that only moves 300 lines between src files.
    const root = p.world.root;
    git(root, 'init', '-q', '-b', 'main');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/grown.ts'), lines('g', 300));
    git(root, 'add', 'src'); git(root, 'commit', '-qm', 'grow');
    writeFileSync(join(root, 'src/grown.ts'), '');
    writeFileSync(join(root, 'src/moved-into.ts'), lines('g', 300));
    git(root, 'add', 'src'); git(root, 'commit', '-qm', 'move');

    await p.cycle();

    const { prompts } = p;
    assert.equal(prompts.length, 1, 'planner session launched once');
    const prompt = prompts[0]!;
    assert.ok(prompt.includes(`${submitted.key}: ${deliveredTitle}`), 'planner prompt contains the recently delivered item key and title');
    assert.match(prompt, /delivered in the last (?:7|seven) days/i, 'planner prompt lists delivered items under their own heading');
    // GY-5603: the flow line states approval to live and the Lead load in place of a trials count; this install tracks no deploys, so the merge is not yet live.
    const flowLine = prompt.split('\n').find(line => line.startsWith('6-hour flow:')) ?? '';
    assert.match(flowLine, /\(1 merges\)/, `the flow line counts the delivered merge:\n${flowLine}`);
    assert.match(flowLine, /; no merge went live in 6 hours \(1 merged, not yet live\); Lead load (peak [\d.]+ on \d+ cores \(median [\d.]+\)|unmeasured); cost per merge not measured\.$/, flowLine);
    assert.doesNotMatch(flowLine, /trials/, 'the trials count is gone');
    assert.ok(prompt.includes('src/grown.ts (+300 lines)'), 'the growth commit counts toward the growing list');
    assert.ok(!prompt.includes('src/moved-into.ts'), 'a commit that only moved lines adds nothing to the file it moved them into');
  } finally {
    await p.close();
  }
});

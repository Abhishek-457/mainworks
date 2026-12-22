import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannerE2eWorld } from './helpers/planner-fixture.js';
import { adminToken, coordinatorToken, cycleUntil, worldLoop } from './helpers/pipeline-world.js';
import { apiOk, measuredFlow } from './helpers/api.js';
import { until } from './helpers/until.js';
import { gitRepo } from './helpers/git-repo.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';

// GY-5627: on a running test install, the planner's 6-hour flow line and lead status's flow show cost per merged item
// for today and the last 7 days, read from the Costs summary's per-shipped figure; with no cost recorded they say it is not measured.
test('e2e:flow-line-cost-per-merge — the planner flow line and lead status show cost per merge from the Costs summary', { timeout: 150_000 }, async () => {
  const p = await plannerE2eWorld('flow-line-cost-per-merge', { openOnlySnapshot: true });
  try {
    const submitted = await p.world.submit('Shipped and priced', { 'site/note.txt': 'priced\n' });
    await cycleUntil(worldLoop(p.world, { gate: false }), `${submitted.key} delivered`, async () => (await p.world.work()).find(item => item.id === submitted.id)?.stage === 'done');
    await until(async () => {
      const flow = await apiOk(p.world.url, coordinatorToken, 'flow') as { measured?: false; '6h'?: { merges: number } };
      return !('measured' in flow) && flow['6h']?.merges === 1;
    }, 'the install measured the merge');

    const { root } = await gitRepo({ label: 'flow-line-cost-per-merge-root' });
    const read = (path: string) => path === 'flow' ? measuredFlow(p.world.url, coordinatorToken) : apiOk(p.world.url, coordinatorToken, path);
    const status = () => masterStatusReport(root, p.config, read, async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
    const before = await status();
    assert.equal(before.flow?.costPerMerge, 'cost per merge not measured', `no cost recorded yet (${before.flowError})`);

    // The price sheet and the sessions the loop reports: $4.00 of a Builder and $2.00 of a reviewer on the shipped item, and $9.00 on an item not shipped.
    await apiOk(p.world.url, adminToken, 'agent-registry/apply', { body: { runtimes: [], accounts: [], roles: [], reason: 'flow cost fixture',
      models: [{ name: 'opus', id: 'claude-opus-5-5', cost: { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.4, cacheWritePerMTok: 5, asOf: new Date().toISOString().slice(0, 10) } }] } });
    const at = new Date().toISOString(), row = (id: string, work: string, role: string, input: number, output: number) =>
      ({ id, work, role, account: null, runtime: 'claude', model: 'claude-opus-5-5', reported: true, input, output, cacheRead: 0, cacheWrite: 0, at });
    await apiOk(p.world.url, coordinatorToken, 'usage', { body: { rows: [
      row('builder', submitted.key, 'worker', 1_000_000, 0), row('reviewer', submitted.key, 'reviewer', 0, 100_000), row('unshipped', 'GY-99999', 'worker', 0, 450_000),
    ] } });

    await p.cycle();
    assert.equal(p.prompts.length, 1, 'planner session launched once');
    const flowLine = p.prompts[0]!.split('\n').find(line => line.startsWith('6-hour flow:')) ?? '';
    assert.match(flowLine, /\(1 merges\)/, flowLine);
    assert.match(flowLine, /; cost per merge \$6\.00 today, \$6\.00 7 d\.$/, flowLine);
    assert.doesNotMatch(p.prompts[0]!.split('\n').find(line => line.startsWith('24-hour flow:')) ?? '', /cost per merge/, 'shown once, on the 6-hour line');

    assert.equal((await status()).flow?.costPerMerge, 'cost per merge $6.00 today, $6.00 7 d');
  } finally {
    await p.close();
  }
});

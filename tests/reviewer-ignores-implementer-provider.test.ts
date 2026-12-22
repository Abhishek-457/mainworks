import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDatabase } from './helpers/postgres.js';
import { registryApplyFixture } from './helpers/registry-fixture.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { emptyRegistry } from '../src/model/registry.js';
import type { Principal } from '../src/model.js';
import { launchReview, readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import type { HeadlessExec } from '../src/headless-session.js';
import {
  now, productReviewCoordinator, runGit, useProductReviewFixture,
} from './helpers/product-review-fixture.js';

/**
 * GY-5465: a review needs a clean context, not a different provider. A reviewer launch for an item
 * built on provider P takes the first eligible reviewer account, on P too, and never waits for a
 * slot on another provider. The one account it passes over is the one whose session built the item.
 * Each case goes through the select route a reviewer launch calls, on a real registry.
 */
const HOST = 'build-host-1';
const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'master', role: 'coordinator' };

/** Two providers: claude-w builds on anthropic; claude-r reviews on anthropic and codex-r on openai, in that order. */
const fleet = (reviewer: string[], codex: { maxSessions?: number } = {}, roles: Record<string, { accounts: string[]; concurrency: number }> = {}) => registryApplyFixture({
  models: [{ name: 'opus', provider: 'anthropic' }, { name: 'gpt', provider: 'openai' }], host: HOST,
  accounts: [{ name: 'claude-w', model: 'opus' }, { name: 'claude-r', model: 'opus' }, { name: 'codex-r', model: 'gpt', ...codex }],
  roles: { worker: { accounts: ['claude-w'], concurrency: 5 }, reviewer: { accounts: reviewer, concurrency: 5 }, ...roles },
});
const select = (registry: AgentRegistry, role: 'worker' | 'reviewer' | 'producer', work: string) =>
  registry.select(coordinator, { role, host: HOST, work, principal: role === 'worker' ? 'implementer' : null, observations: [] }, randomUUID());

const store = await withDatabase('reviewer-ignores-implementer-provider', { migrated: true });
await store.init();
after(() => store.close());
const registry = new AgentRegistry(store);
/** Each case starts from an empty registry: reset the stored document directly between cases. */
const reset = async () => {
  await store.pool.query('INSERT INTO agent_registry(id,document) VALUES(true,$1) ON CONFLICT (id) DO UPDATE SET document = EXCLUDED.document', [JSON.stringify(emptyRegistry())]);
};

test('unit:reviewer-ignores-implementer-provider — a review of an item built on anthropic takes the first eligible reviewer account, on anthropic too; a busy account on another provider is passed over, never waited for', async () => {
  await reset();
  // codex-r leads the reviewer role but takes one session at a time; claude-r is on the implementer's provider.
  await registry.mutate(operator, 'apply', fleet(['codex-r', 'claude-r'], { maxSessions: 1 }, { producer: { accounts: ['codex-r'], concurrency: 1 } }), randomUUID());

  // Both reviewers hold one session: codex-r is proving another item, claude-r reviewed one.
  assert.equal((await select(registry, 'producer', 'GY-OTHER')).session?.account, 'codex-r');
  assert.equal((await select(registry, 'reviewer', 'GY-A')).session?.account, 'claude-r');
  assert.equal((await select(registry, 'worker', 'GY-1')).session?.account, 'claude-w', 'claude-w built GY-1 on anthropic');

  const review = await select(registry, 'reviewer', 'GY-1');
  assert.equal(review.selected, true, `the review launches now; it does not wait: ${review.reason}`);
  assert.equal(review.session?.account, 'claude-r', 'the first eligible reviewer account serves, on the implementer\'s provider');
  assert.deepEqual(review.skipped, [{ account: 'codex-r', reason: 'codex-r is at its session limit (1 of 1 live)' }]);
  assert.equal(review.reason, 'claude-r is the first eligible account for reviewer (preference 2 of 2; 2 of 5 concurrent) — passed over codex-r is at its session limit (1 of 1 live)');
  assert.doesNotMatch(review.reason, /providers other than|waits for/);
});

test('unit:reviewer-ignores-implementer-provider — the one account a review passes over is the one whose session built the item; another provider is not preferred', async () => {
  await reset();
  await registry.mutate(operator, 'apply', fleet(['claude-w', 'claude-r', 'codex-r']), randomUUID());

  // The build finished before the review, as a submitted item's has: its ended session still names the builder.
  const built = await select(registry, 'worker', 'GY-3');
  assert.equal(built.session?.account, 'claude-w');
  await registry.endSession(coordinator, built.session!.id, { reason: 'the build finished' }, randomUUID());
  const review = await select(registry, 'reviewer', 'GY-3');
  assert.equal(review.session?.account, 'claude-r', 'claude-w built GY-3, so claude-r serves; codex-r, on another provider, is not preferred');
  assert.deepEqual(review.skipped, [{ account: 'claude-w', reason: 'claude-w built GY-3' }]);
  assert.equal(review.reason, 'claude-r is the first eligible account for reviewer (preference 2 of 3; 1 of 5 concurrent) — passed over claude-w built GY-3');

  // The builder is passed over only for its own item: the next item's review takes it first, as the role's order says.
  assert.equal((await select(registry, 'reviewer', 'GY-5')).session?.account, 'claude-w');
});

/** A stub runtime: it records what it was started with and answers the given JSON. */
function runtime(answer: string) {
  const runs: { command: string; args: string[] }[] = [];
  const exec: HeadlessExec = async (command, args) => { runs.push({ command, args }); return answer; };
  return { exec, runs };
}
const fx = useProductReviewFixture('reviewer-ignores-provider', {
  files: { 'README.md': 'Named spec file.\n' },
  headFiles: { 'feature.ts': 'export const flag = "held";\n' },
  browserTool: false,
  registry: false,
  worktreeRoot: 'mainworks',
  file: 'feature.ts',
  fileStatus: 'added',
  async afterSetup(fx) {
    // A claude builder, a claude reviewer and a free codex reviewer, in that order.
    await fx.registry.mutate(productReviewCoordinator, 'apply', registryApplyFixture({
      models: [{ name: 'opus', provider: 'anthropic' }, { name: 'gpt', provider: 'openai' }], host: fx.hostId,
      accounts: [{ name: 'claude-w', model: 'opus' }, { name: 'claude-r', model: 'opus' }, { name: 'codex-r', model: 'gpt' }],
      roles: { worker: { accounts: ['claude-w'], concurrency: 5 }, reviewer: { accounts: ['claude-r', 'codex-r'], concurrency: 4 } },
      reason: 'a claude builder, a claude reviewer and a codex reviewer',
    }), randomUUID());
    await saveReviewerProfile(fx.root, { name: 'reviewer-any', agentName: 'reviewer-any-1', kind: 'claude', agentArgs: [] });
  },
});

test('unit:reviewer-ignores-implementer-provider — a real review launch of an item claude built runs the claude reviewer first, though a codex reviewer is free', async () => {
  const item = await fx.insert('GY-9601', fx.head);
  assert.equal((await fx.registry.select(productReviewCoordinator, { role: 'worker', host: fx.hostId, work: item.key, principal: 'implementer', observations: [] }, randomUUID())).session?.account, 'claude-w', 'claude-w built the item');

  const fake = runtime(`{"verdict": "APPROVE", "body": "Reviewed head ${fx.head} against base ${fx.base}. AC-1 met: feature.ts sets the flag.", "findings": []}`);
  const launched = await launchReview(fx.root, item, 'reviewer-any', [], now(), { run: runGit, headless: fake.exec, requestId: 'reviewer-ignores-provider-1' });
  await fx.settled(launched.review);
  const record = (await readReviewLedger(fx.root)).reviews.find(entry => entry.id === launched.review)!;
  assert.equal(record.verdict?.state, 'APPROVED');
  assert.deepEqual(fake.runs.map(run => run.command), ['claude'], 'the claude reviewer ran first, on the implementer\'s provider; the free codex reviewer is not preferred');
});

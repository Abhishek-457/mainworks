import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import type { Store } from '../src/store.js';
import type { Work } from '../src/model.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { selectAccount } from '../src/master/environments.js';
import type { FleetClient } from '../src/fleet.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { dispatchEffectsFixture } from './helpers/dispatch-fixture.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';

/**
 * GY-5125: a product review of GY-5107 launched on codex while its quota was exhausted until
 * 12-12, and the launch failed after its 300 s bound. Every review launch — code and product —
 * takes the reviewer account the registry finds eligible (quota, login, session limit), as a worker
 * dispatch does; with none eligible the review waits, and its status names each account and why.
 */

const actor = { id: 'executor', role: 'coordinator' as const };
const HOST = 'review-skip-host';
let store: Store, registry: AgentRegistry, root: string;
useTestStore('review-launch-skips-exhausted', {}, async ctx => { root = await temporaryDirectory('review-launch-skips-exhausted'); store = ctx.store; registry = new AgentRegistry(store); });

const fleet = (): FleetClient => ({
  document: () => registry.document(actor),
  select: request => registry.select(actor, request, randomUUID()) as ReturnType<FleetClient['select']>,
  end: async (id, reason) => { await registry.endSession(actor, id, { reason }, randomUUID()); },
  observe: request => registry.observe(actor, request, randomUUID()),
});

/** A head with a standing code review request and a standing product review request. */
function reviewed(): Work {
  const at = new Date().toISOString(), candidate = { sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), pr: 64, branch: 'mainworks/gy-64-1', author: 'implementer' };
  const item = workFixture({ id: 'work-64', key: 'GY-64', type: 'feature', title: 'Skips', priority: 0, criteria: [{ id: 'AC-1', text: 'Unit', proofs: ['unit:skips'] }],
    policy: { checks: ['test'], review: true, reviewProvider: 'github' }, stage: 'review', revision: 7, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1, candidate, submission: { epoch: 1, pr: 64 },
    evidence: [], observation: observationFixture(candidate, { at }),
    gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }] });
  reconcileAutoDispatch(item, [item], new Date());
  item.autoDispatch!.product = { id: 'product-64', kind: 'product', sha: candidate.sha, baseSha: candidate.baseSha, policyRevision: 1, pr: 64, requestedAt: at, reason: 'product review', state: 'requested' } as NonNullable<Work['autoDispatch']>['product'];
  return item;
}

test('unit:review-launch-skips-exhausted — code and product review launches go to the eligible reviewer account; with none eligible both wait, naming each account and why', async () => {
  const { config } = await loopConfigWithToken('review-skip', { url: 'https://unused.example', hostId: HOST, cliPath: join(root, 'mainworks.mjs'), masterAgentName: 'master', githubAppId: undefined,
    reviewers: [{ name: 'reviewer', agentName: 'review-1', kind: 'codex' }] }, 'fixture-token');
  const client = fleet();
  await registry.mutate(actor, 'apply', {
    runtimes: proposedRuntimes.filter(runtime => ['claude', 'codex'].includes(runtime.name)),
    models: [{ name: 'opus', id: 'claude-opus-5', provider: 'anthropic' }, { name: 'gpt', id: 'gpt-5.2-codex', provider: 'openai' }],
    accounts: [
      { name: 'codex', runtime: 'codex', model: 'gpt', credential: { host: HOST, home: null } },
      { name: 'claude', runtime: 'claude', model: 'opus', credential: { host: HOST, home: null } },
    ],
    // codex is the reviewer role's first preference, as on 12-06.
    roles: [{ name: 'reviewer', accounts: ['codex', 'claude'], concurrency: 4 }],
    reason: 'two reviewer accounts',
  }, randomUUID());
  const resetsAt = new Date(Date.now() + 5 * 86_400_000).toISOString();
  await registry.mutate(actor, 'account.quota', { name: 'codex', quota: { loggedIn: true, state: 'exhausted', usage: [], resetsAt, reason: 'usage limit reached' }, reason: 'codex quota exhausted' }, randomUUID());
  // Each account's live request answers as its provider would: codex refuses until its reset.
  const smoke = async (account: { name: string }) => account.name === 'codex' ? { ok: false, error: `You've hit your usage limit; try again at ${resetsAt}` } : { ok: true, error: null };

  // The dispatcher's launches select exactly as launchReview does: role reviewer, the item's key, product in its own group.
  const launched: [string, string][] = [];
  const launch = (kind: 'code' | 'product') => async (work: Work, _request: unknown, profile: { name: string }) => {
    const selected = await selectAccount(config, 'reviewer', profile, { registry: client, work: work.key, quota: false, smoke, ...(kind === 'product' ? { group: 'product' } : {}) });
    launched.push([kind, selected.account!.name]);
    return selected;
  };
  const effects = dispatchEffectsFixture({ snapshot: async () => ({ work: [reviewed()], now: new Date().toISOString() }), launchReview: launch('code'), launchProductReview: launch('product') });

  // One account exhausted, another eligible: both review kinds go to the eligible one.
  const first = await runDispatchTick(config, emptyDispatchCursor(config), effects, Date.now);
  assert.deepEqual(launched.sort(), [['code', 'claude'], ['product', 'claude']], 'neither review launches on the exhausted account');
  assert.deepEqual(first.refused, []);
  const document = await registry.document(actor);
  for (const session of document.sessions.filter(entry => !entry.endedAt)) await client.end(session.id, 'case one done');

  // None eligible: codex is exhausted and claude is at its session limit, held by another item's review.
  await registry.mutate(actor, 'account.set', { account: { name: 'claude', runtime: 'claude', model: 'opus', credential: { host: HOST, home: null }, enabled: true, maxSessions: 1 }, reason: 'one session at a time' }, randomUUID());
  const held = await selectAccount(config, 'reviewer', { name: 'reviewer' }, { registry: client, work: 'GY-65', quota: false, smoke });
  assert.equal(held.account!.name, 'claude');
  launched.length = 0;
  const cursor = emptyDispatchCursor(config);
  const second = await runDispatchTick(config, cursor, effects, Date.now);
  assert.equal(launched.length, 0, 'no review launches on an ineligible account');
  assert.deepEqual(second.refused, [], 'no eligible account is a wait, not a refusal');
  assert.deepEqual(cursor.failures, {}, 'the wait is not counted against either request');
  const waits = second.waiting.filter(entry => entry.kind === 'review');
  assert.equal(waits.length, 2, 'the code and the product review both wait');
  for (const entry of waits) {
    assert.match(entry.reason, new RegExp(`codex quota is exhausted until ${resetsAt.replace(/[.]/g, '\\.')}`), entry.reason);
    assert.match(entry.reason, /claude is at its session limit \(1 of 1 live\)/, entry.reason);
  }

  // Once claude's one session frees, the next tick launches a review there and the other keeps waiting for it.
  await held.release!('the other review ended');
  const third = await runDispatchTick(config, cursor, effects, Date.now);
  assert.deepEqual(launched.map(([, account]) => account), ['claude']);
  assert.equal(third.launched.filter(entry => entry.kind === 'review').length, 1);
  assert.deepEqual(third.refused, []);
  assert.match(third.waiting.find(entry => entry.kind === 'review')!.reason, /claude is at its session limit \(1 of 1 live\)/);
});

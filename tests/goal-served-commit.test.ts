import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Engine } from '../src/engine.js';
import { observedServing } from '../src/deploy-watch.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { releaseView } from '../src/model/release.js';
import { save } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import { deliveryCheck } from '../web/pages/goals.js';
import { apiOk } from './helpers/api.js';
import { listen } from './helpers/http-server.js';
import { filedAndDelivered } from './helpers/merge-ledger.js';
import { withDatabase } from './helpers/postgres.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { servedReleaseWorld } from './helpers/served-release.js';
import { until } from './helpers/until.js';

// GY-5428: a goal's Verified live counts from the commit Delivery counts 'awaiting release' from. Where the repository
// declares app.healthUrl that is the endpoint's observation, stale or not: a deploy record ahead of it, or an endpoint
// that stops answering, never counts a merge users do not have as live, and the Outcome check is not Met while one waits.
// A target naming a flow measure keeps reading that measure (GY-5177); this goal, as the review's, names none.
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
const goal = 'Statuses tell the truth';

test('e2e:ui-goals — GY-5428: a goal\'s Verified live and Outcome check read the commit Delivery counts awaiting release from, while a deploy record is ahead of it and after the health endpoint stops answering', async () => {
  const world = await servedReleaseWorld('goal-served-commit');
  const restore = pointRepositoryRoot(world.repo.root);
  const store = await withDatabase('goal-served-commit');
  try {
    await store.init();
    const engine = new Engine(store, 120, 'owner/project');
    engine.gitRunner = gitRunnerFor(world.repo.root);
    const token = `goal-served-commit-${randomUUID()}`;
    const { server } = await import('../src/server.js');
    const plane = await listen(server(engine, [{ ...operator, token }]));
    try {
      // Three changes of the goal, each delivered by its merge the way the merge writer delivers one; the second is
      // also recorded verified in production by an environment release, as a release's verification writes on an item.
      const items: Work[] = [];
      for (const [n, mergeSha] of [world.first, world.second, world.third].entries())
        items.push(await filedAndDelivered(engine, operator, worker, { type: 'chore', title: `Change ${n + 1}`, goal, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:works', 'e2e:fixture'] }] }, mergeSha));
      await store.transaction(async (db, now) => {
        const second = (await store.workItem(items[1]!.id))!;
        second.releaseDeliveries = [{ environment: 'production', policyRevision: second.policyRevision, releaseId: 'rel-1', releaseRevision: 1, generation: 1, verifiedAt: now.toISOString(), interval: { from: now.toISOString(), to: now.toISOString() } }];
        await save(db, second, 'mainworks', 'delivery.verified', now, { delivery: second.releaseDeliveries[0], mergeSha: world.second });
        items[1] = second;
      });
      const sorted = (keys: string[]) => [...keys].sort();
      const read = async () => {
        const status = await apiOk(plane.url, token, 'status');
        const { counts } = await apiOk(plane.url, token, 'work-snapshot?view=dashboard');
        return { status, verifiedLive: counts.goals[goal].verifiedLive as number, outcome: deliveryCheck(items, releaseView(status)) };
      };
      const agrees = ({ status, verifiedLive, outcome }: Awaited<ReturnType<typeof read>>) => {
        assert.equal(verifiedLive, 1, 'Verified live counts the one merge the served commit holds');
        assert.equal(outcome, '1 of 3 live', 'the Outcome check is not Met while a merge waits for release');
        assert.equal(status.deliveryStatus.pending, 2, 'Delivery counts the two merges past the served commit');
        assert.deepEqual(sorted(status.live.waiting), sorted([items[1]!.key, items[2]!.key]), 'both name the same two changes as waiting');
      };

      // The deploy record names main; users have the release serving the first merge only.
      agrees(await read());

      // The endpoint stops answering: Delivery keeps its last observation, stale, and the goal page keeps reading it.
      world.stopAnswering();
      await observedServing(world.repo.root, Date.now() + 61_000);
      const stale = await until(async () => { const current = await read(); return current.status.deliveryStatus.observed?.stale ? current : null; }, 'the observation reads stale', 5_000, 50);
      assert.equal(stale.status.deliveryStatus.observed.commit, world.served);
      agrees(stale);

      // The endpoint answers again with main: nothing waits, and the goal reads Met.
      world.answer(world.third);
      await observedServing(world.repo.root, Date.now() + 122_000);
      const live = await until(async () => { const current = await read(); return current.status.deliveryStatus.observed?.commit === world.third ? current : null; }, 'the observation reads main', 5_000, 50);
      assert.equal(live.verifiedLive, 3);
      assert.equal(live.outcome, 'Met');
      assert.equal(live.status.deliveryStatus.pending, 0);
      assert.deepEqual(live.status.live.waiting, []);
    } finally { await plane.close(); }
  } finally { await store.close(); restore(); await world.close(); }
});

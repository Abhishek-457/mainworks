import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryRegistry, registryApplyFixture } from './helpers/registry-fixture.js';
import { fleetView } from '../src/model/registry.js';
import { workersCommand } from '../src/cli/master-registry.js';

/**
 * GY-5511: an account's own session limit replaces the worker role's per-account cap. pi-d, API-billed,
 * declares maxSessions 10 and is offered ten concurrent Builders while the worker role's concurrency is 4;
 * claude-a, with no limit of its own, still stops at 4. The role's limit counts 10 + 4.
 */
const HOST = 'build-host-1';
const fleet = () => {
  const mem = memoryRegistry(undefined, { fold: false });
  mem.mutate('apply', registryApplyFixture({
    host: HOST, accounts: [{ name: 'pi-d', maxSessions: 10 }, 'claude-a'],
    roles: { worker: { accounts: ['pi-d', 'claude-a'], concurrency: 4 } },
  }));
  const select = (work: string) => mem.client.select({ role: 'worker', host: HOST, work, principal: 'implementer', group: null, observations: [] });
  const live = (name: string) => mem.live().filter(session => session.account === name).length;
  return { ...mem, select, live };
};

test('unit:account-max-sessions-raises-worker-cap — maxSessions 10 takes a sixth Builder past the role concurrency 4; maxSessions null stops at 4; the role limit counts 10', async () => {
  const { select, live, current } = fleet();
  for (let index = 1; index <= 14; index++) {
    const chosen = await select(`GY-${index}`);
    assert.equal(chosen.selected, true, chosen.reason);
  }
  assert.equal(live('pi-d'), 10, 'pi-d is offered a sixth, and up to its tenth, concurrent worker session');
  assert.equal(live('claude-a'), 4, 'claude-a, maxSessions null, stops at the role concurrency 4');

  const refused = await select('GY-OVER');
  assert.equal(refused.selected, false);
  assert.match(refused.reason, /concurrency limit \(14 of 14 live/);

  const view = fleetView(current(), Date.now(), null).roles.find(role => role.role === 'worker')!;
  assert.equal(view.limit, 14, 'master registry counts 10 for pi-d and 4 for claude-a');
  const workers = await workersCommand([], { read: async () => current(), write: async () => ({}) } as never);
  assert.equal(workers.allowed, 14);
  assert.match(workers.line, /^14 workers allowed: 2 accounts × 4 each, pi-d 10;/);
});

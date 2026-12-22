// GY-5503: on 12-09 03:30-03:40Z one release check woke the Lead three times as its banner flipped between
// 'waiting on test slots' and 'release check still running'. The release-delay wake is keyed on the tip under
// check, not the banner's wording: one wake per tip while it only waits or runs; a failing check or a held
// batch on that tip still wakes the Lead. Read through /api/status and the loop's wake step.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Principal, Work } from '../src/model.js';
import { bootstrapGate, gateRecordPath, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { test } from './helpers/loop-state.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40), minute = 60_000, repository = 'owner/project';
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const credentials = [operator, coordinator].map(principal => ({ ...principal, token: `release-delay-once-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(entry => entry.id === principal.id)!.token;
let url = '';
useTestStore('release-delay-wakes-once-per-tip', { repository, credentials }, ctx => { url = ctx.url; });

test('unit:release-delay-wakes-once-per-tip — a release check alternating between waiting on test slots and still running wakes the Lead once; a failing check or hold on that tip still wakes it', async () => {
  const base = await temporaryDirectory('release-delay-wakes-once-per-tip');
  const { root } = await gitRepo({ root: await temporaryDirectory('checkout', base) });
  const startedAt = new Date(Date.now() - 47 * minute).toISOString();
  const gate = { ...bootstrapGate(repository, a), verified: b, verifiedAt: startedAt };
  const restore = pointRepositoryRoot(root);
  const call = (as: Principal, path: string, headers: Record<string, string> = {}) => apiOk(url, token(as), path, { headers });

  const config = loopConfig({ credentialFile: join(base, 'coordinator.token'), cliPath: '/bin/mainworks', hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } });
  const state = emptyDaemonState(config), wakes: string[] = [];
  let now = Date.now();
  const effects = loopEffects({
    snapshot: async () => ({ work: (await call(coordinator, 'work-snapshot', { [coordinationViewHeader]: 'coordination' })).work as Work[], now: new Date(now).toISOString() }),
    flow: async () => ({ ...await call(coordinator, 'not-moving'), bottleneck: (await call(coordinator, 'status')).bottleneck ?? null }),
    herdr: () => ({ agents: [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }], available: true }),
    dispatch: async () => { throw new Error('no worker launches in this test'); },
    masterSession: { wake: async (_target, text) => { wakes.push(text); }, launch: async () => { assert.fail('the master is already visible'); } },
  });
  const releaseWakes = () => wakes.filter(text => text.includes('The Overview shows "Release delayed'));
  const cycle = async (record: GateRecord, minutes: number) => {
    await writeGateRecord(gateRecordPath(root), record);
    now += minutes * minute;
    await runCycle(config, state, effects, () => now);
    return (await call(operator, 'status')).bottleneck?.title as string;
  };
  const slots = { ...gate, inFlight: { tip: c, startedAt, waitedMs: 43 * minute, step: `running 3 check(s) on ${c.slice(0, 12)}` } };
  const running = { ...gate, inFlight: { tip: c, startedAt, waitedMs: 5 * minute, step: `running 3 check(s) on ${c.slice(0, 12)}` } };
  try {
    assert.equal(await cycle(slots, 0), 'Release delayed: waiting on test slots');
    assert.equal(releaseWakes().length, 1, wakes.join('\n---\n'));
    assert.match(releaseWakes()[0]!, /Release delayed: waiting on test slots/);

    // The banner flips back and forth on the same tip, then stands past the hourly repeat: no further wake.
    assert.equal(await cycle(running, 3), 'Release delayed: release check still running');
    assert.equal(await cycle(slots, 3), 'Release delayed: waiting on test slots');
    assert.equal(await cycle(running, 3), 'Release delayed: release check still running');
    assert.equal(await cycle(running, 90), 'Release delayed: release check still running');
    assert.equal(releaseWakes().length, 1, releaseWakes().join('\n---\n'));

    // A failing check on that tip wakes the Lead.
    const failing = { ...gate, inFlight: { ...running.inFlight, results: { [`${c} e2e:smoke`]: ['e2e:smoke'] }, step: 're-running e2e:smoke' } };
    assert.equal(await cycle(failing, 1), 'Release delayed: e2e:smoke failing on main');
    assert.equal(releaseWakes().length, 2, releaseWakes().join('\n---\n'));
    assert.match(releaseWakes()[1]!, /e2e:smoke failing on main/);

    // A held batch on that tip wakes the Lead.
    const held = { ...gate, inFlight: null, held: { tip: c, reason: 'e2e:smoke failed on newest main and no batch merge caused it', at: startedAt } };
    assert.equal(await cycle(held, 1), 'Release delayed: release check held');
    assert.equal(releaseWakes().length, 3, releaseWakes().join('\n---\n'));
    assert.match(releaseWakes()[2]!, /release check held/);
  } finally { restore(); }
});

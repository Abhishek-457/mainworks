// GY-5610: on 12-09 the release check timed out round after round for 15 hours before anyone took its own fix live.
// Two timed-out rounds in a row raise one cause: the Overview banner and lead status name the round's longest step and
// the upgrade command, and the Lead is woken once; one timeout, or a round that passes, shows none. The rounds are run
// by runGate itself; the banner is read through /api/status and the wake through the loop's wake step.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Principal, Work } from '../src/model.js';
import { bootstrapGate, gateBoundMs, gateRecordPath, gateTimeoutAttention, runGate, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import { batchGateCauses } from '../src/daemon/master-stalled-delivery.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { apiOk } from './helpers/api.js';
import { gatePortsFixture } from './helpers/gate-world.js';
import { gitRepo } from './helpers/git-repo.js';
import { test } from './helpers/loop-state.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { workFixture } from './helpers/work-fixture.js';

const a = 'a'.repeat(40), c = 'c'.repeat(40), minute = 60_000, repository = 'owner/project';
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const credentials = [operator, coordinator].map(principal => ({ ...principal, token: `gate-timeouts-cause-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(entry => entry.id === principal.id)!.token;
let url = '';
useTestStore('gate-timeouts-raise-cause', { repository, credentials }, ctx => { url = ctx.url; });

const landings: ServeLanding[] = [{ sha: c, before: a, subject: 'Merge GY-9', item: workFixture({ id: 'work-GY-9', key: 'GY-9', title: 'GY-9 change', mergeLedger: null, criteria: [{ id: 'AC-1', text: 'works', proofs: ['e2e:case-9'] }] }) }];

test('unit:gate-timeouts-raise-cause — two timed-out rounds in a row show one cause naming the longest step and mainworks upgrade on the banner and lead status and wake the Lead once; one timeout or a passing round shows none', async () => {
  const base = await temporaryDirectory('gate-timeouts-raise-cause');
  const { root } = await gitRepo({ root: await temporaryDirectory('checkout', base) });
  const restore = pointRepositoryRoot(root);
  const call = (as: Principal, path: string, headers: Record<string, string> = {}) => apiOk(url, token(as), path, { headers });
  // Main was verified six hours ago; the rounds since run on the gate's own clock.
  let now = Date.now() - 6 * 60 * minute;
  const record: GateRecord = { ...bootstrapGate(repository, a), verifiedAt: new Date(now).toISOString() };
  const bound = gateBoundMs(record);
  // Each round runs the batch for `batchMs` and fails its case; the verified-commit probe then runs past the bound when `stuck`.
  const steps: string[] = [];
  const round = (batchMs: number, stuck: boolean) => runGate(gatePortsFixture({
    now: () => now, fetch: async () => c, landings: async () => landings, files: async () => ['src/a.ts'],
    catalog: async () => ['create-work-item', 'case-9'], core: async () => ['create-work-item'],
    run: async commit => {
      steps.push(record.inFlight?.step ?? '');
      if (commit === c) { now += batchMs; return batchMs > bound ? [] : ['e2e:case-9']; }
      now += stuck ? bound + minute : minute;
      return stuck ? [] : ['e2e:case-9'];
    },
  }), record);

  const config = loopConfig({ credentialFile: join(base, 'coordinator.token'), cliPath: '/bin/mainworks', hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } });
  const state = emptyDaemonState(config), wakes: string[] = [];
  const effects = loopEffects({
    snapshot: async () => ({ work: (await call(coordinator, 'work-snapshot', { [coordinationViewHeader]: 'coordination' })).work as Work[], now: new Date(now).toISOString() }),
    flow: async () => ({ ...await call(coordinator, 'not-moving'), bottleneck: (await call(coordinator, 'status')).bottleneck ?? null }),
    herdr: () => ({ agents: [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }], available: true }),
    dispatch: async () => { throw new Error('no worker launches in this test'); },
    // As the Lead's session reads it (src/master/master-session.ts): the gate record's causes.
    masterSession: { wake: async (_target, text) => { wakes.push(text); }, launch: async () => { assert.fail('the master is already visible'); }, pendingCauses: async () => batchGateCauses(record) },
  });
  const timeoutWakes = () => wakes.filter(text => /timed out \d+ times in a row/.test(text));
  // The loop starts the next round at once: the record carries its flight while the banner and the wake are read.
  const cycle = async () => {
    const shown: GateRecord = { ...record, inFlight: { tip: c, startedAt: new Date(now).toISOString(), step: `running 2 check(s) on ${c.slice(0, 12)}` } };
    await writeGateRecord(gateRecordPath(root), shown);
    await runCycle(config, state, effects, () => now);
    return (await call(operator, 'status')).bottleneck as { title: string; next: string } | null;
  };
  try {
    // One timed-out round: no such cause.
    assert.equal((await round(bound + minute, false)).outcome, 'timeout');
    let banner = await cycle();
    assert.doesNotMatch(banner?.title ?? '', /timed out/);
    assert.deepEqual(gateTimeoutAttention(record), []);
    assert.equal(timeoutWakes().length, 0, wakes.join('\n---\n'));

    // A second one in a row: its batch ran 10 minutes, its verified-commit probe ran past the bound, so the probe is the longest step.
    steps.length = 0;
    assert.equal((await round(10 * minute, true)).outcome, 'timeout');
    const probe = steps.at(-1)!;
    assert.match(probe, /^probing .* on the verified commit$/, steps.join('\n'));
    banner = await cycle();
    assert.equal(banner?.title, 'Release delayed: timed out 2 times in a row');
    assert.equal(banner?.next, `Longest step: ${probe} (${Math.round((bound + minute) / minute)} min). The Lead takes the release check's own fixes live with mainworks upgrade`);
    const [line, ...more] = gateTimeoutAttention(record);
    assert.equal(more.length, 0);
    assert.equal(line!.text, `The release check timed out 2 times in a row; its longest step was ${probe} (${Math.round((bound + minute) / minute)} min)`);
    assert.match(line!.next, /^The Lead takes the release check's own fixes live with mainworks upgrade/);
    assert.equal(timeoutWakes().length, 1, wakes.join('\n---\n'));
    assert.ok(timeoutWakes()[0]!.includes(probe) && timeoutWakes()[0]!.includes('mainworks upgrade'), timeoutWakes()[0]);

    // A third timeout (the batch run's result kept from the last round, GY-5592): the banner counts it, and the Lead is not woken again.
    assert.equal((await round(10 * minute, true)).outcome, 'timeout');
    banner = await cycle();
    assert.equal(banner?.title, 'Release delayed: timed out 3 times in a row');
    assert.match(banner?.next ?? '', /^Longest step: probing /);
    await cycle();
    assert.equal(timeoutWakes().length, 1, timeoutWakes().join('\n---\n'));

    // A round that passes: no such cause; a single timeout after it shows none either.
    assert.equal((await round(minute, false)).outcome !== 'timeout', true);
    assert.equal(record.attempt.timeouts, 0);
    banner = await cycle();
    assert.doesNotMatch(banner?.title ?? '', /timed out/);
    assert.deepEqual(gateTimeoutAttention(record), []);
    assert.equal(batchGateCauses(record).some(cause => cause.key === 'release-timeouts'), false);
  } finally { restore(); }
});

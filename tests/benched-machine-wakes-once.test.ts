import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Principal, Work } from '../src/model.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { overviewBottleneck } from '../src/model/overview-bottleneck.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { apiOk } from './helpers/api.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5557: a benched test machine returns on its own. Its banner stands, but it wakes the Lead once per
// bench episode (not hourly while it stands), and not at all while no work is affected.

const minute = 60_000;
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const credentials = [operator, coordinator].map(principal => ({ ...principal, token: `bench-wake-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(entry => entry.id === principal.id)!.token;
let url = '';
useTestStore('benched-machine-wakes-once', { leaseSeconds: 300, repository: 'owner/bench-wake', credentials }, ctx => { url = ctx.url; });
const call = (as: Principal, path: string, body?: unknown) => apiOk(url, token(as), path, { method: body === undefined ? 'GET' : 'POST', body, headers: body === undefined ? { [coordinationViewHeader]: 'coordination' } : {} });

test('unit:benched-machine-wakes-once-and-never-at-zero-affected — a bench wakes the Lead once per episode across cycles, never with 0 affected; the banner still shows it', async () => {
  const start = Date.now();
  let now = start, since = new Date(start).toISOString(), until = new Date(start + 600 * minute).toISOString();
  const hosts = () => [{ host: 'gy-compute@bench', away: true, since, bench: { reason: 'shard 3 silent for 5 min', until } }];
  const work = async () => (await call(coordinator, 'work-snapshot')).work as Work[];
  const banner = async () => overviewBottleneck({ hosts: hosts() }, await work(), now);

  const directory = await temporaryDirectory('benched-machine-wakes-once');
  const config = loopConfig({ credentialFile: join(directory, 'coordinator.token'), cliPath: '/bin/mainworks', hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } });
  const state = emptyDaemonState(config), wakes: string[] = [];
  const effects = loopEffects({
    snapshot: async () => ({ work: await work(), now: new Date(now).toISOString() }),
    flow: async () => ({ ...await call(coordinator, 'not-moving'), bottleneck: await banner() }),
    herdr: () => ({ agents: [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }], available: true }),
    dispatch: async () => { throw new Error('no worker launches in this test'); },
    masterSession: { wake: async (_target, text) => { wakes.push(text); }, launch: async () => { assert.fail('the master is already visible'); } },
  });
  const benchWakes = () => wakes.filter(text => text.includes('Test machine benched'));
  const cycleAt = async (at: number) => { now = at; await runCycle(config, state, effects, () => now); };

  // No open work: the banner shows the bench, but nothing is affected, so the Lead is never woken.
  for (const at of [31, 95, 160]) await cycleAt(start + at * minute);
  const idle = await banner();
  assert.equal(idle?.title, 'Test machine benched', 'the Overview banner still shows the bench');
  assert.equal(idle?.count, 0);
  assert.equal(benchWakes().length, 0, wakes.join('\n---\n'));

  // Work is filed while the same bench stands: one wake for the episode, none on later cycles hours on.
  const filed = await call(operator, 'work', { type: 'chore', title: 'Export the monthly report', why: 'Owners need it', simplest: 'Export it', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }], policy: { checks: ['test'], review: true } }) as Work;
  await call(operator, `work/${filed.id}/ready`, { expectedRevision: filed.revision, reason: 'Ready to build' });
  for (const at of [170, 240, 320, 400]) await cycleAt(start + at * minute);
  assert.equal((await banner())?.count, 1);
  assert.equal(benchWakes().length, 1, benchWakes().join('\n---\n'));
  assert.match(benchWakes()[0]!, /The Overview shows "Test machine benched · \d+h \d+m", 1 affected\. Next action: Test machine gy-compute@bench is benched until/);

  // A new bench episode, under 30 minutes old: no wake yet; once it has stood 30 minutes, one more wake.
  since = new Date(start + 410 * minute).toISOString();
  await cycleAt(start + 420 * minute);
  assert.equal(benchWakes().length, 1, 'a bench under 30 minutes old does not wake');
  for (const at of [445, 510, 580]) await cycleAt(start + at * minute);
  assert.equal(benchWakes().length, 2, benchWakes().join('\n---\n'));
});

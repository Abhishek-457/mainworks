import test from 'node:test';
import assert from 'node:assert/strict';
import { leadRepairAttention, leadRepairStep, resolveLoopEnvValue, writeLoopEnvDropIn } from '../src/daemon/lead-repair.js';
import { emptyDaemonState } from '../src/daemon/state.js';

test('GY-4572: merged repair-step path preserves invalid-step skip, refusals and identity checks', async () => {
  const state = emptyDaemonState({ url: 'http://localhost', repository: 'owner/repo', hostId: 'host-1' } as never);
  const logs: string[] = [];
  const completions: unknown[] = [];

  await leadRepairStep({
    config: { repository: 'owner/repo', baseBranch: 'main' } as never,
    state,
    clock: Date.now(),
    log: line => logs.push(line),
    snapshot: { work: [], now: new Date().toISOString() },
    effects: {
      leadRepairs: {
        pending: async () => [
          { id: 'bad-1', kind: 'toolchain', step: 'deploy-restart', reason: 'mismatch', requestedBy: 'lead', requestedAt: new Date().toISOString(), faultFingerprint: null },
          { id: 'refuse-1', kind: 'toolchain', step: 'review:GY-99', reason: 'no failure', requestedBy: 'lead', requestedAt: new Date().toISOString(), faultFingerprint: null },
        ],
        complete: async (_id: string, payload: unknown) => { completions.push(payload); },
        runCommand: async () => '',
        rerunDeployRestart: async () => {},
        rerunTrialImage: async () => {},
      },
    } as never,
  });

  assert.ok(logs.some(l => l.includes('skipping invalid lead repair bad-1')), 'invalid kind/step pair must be skipped');
  assert.equal(completions.length, 1);
  assert.equal((completions[0] as { verdict: string }).verdict, 'failed');
  assert.match((completions[0] as { escalation: string }).escalation, /was refused/);
  assert.equal(leadRepairAttention(state).length, 1);

  await assert.rejects(
    () => resolveLoopEnvValue('HOME' as never, 'node', async () => '/usr/bin'),
    /PATH/,
  );
  await assert.rejects(
    () => writeLoopEnvDropIn({ unit: 'other.service', ownUnit: 'mainworks-master-a.service', unitDirectory: '/tmp', envVar: 'PATH', value: '/usr/bin', miseReported: '/usr' }),
    /own loop unit/i,
  );
});

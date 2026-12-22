import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { liveEffects, renderPlan, runUpgrade, skipChecksReason, upgradeFailure, upgradePlan, type UpgradeInputs } from '../src/cli/upgrade.js';
import type { runMergeTrial } from '../src/merge-writer/executor.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// A manual upgrade builds the target and runs the batch gate's e2e:smoke on it before the backup, so a deploy
// that bypasses a stuck gate runner still never ships a commit whose main journey fails; only the owner skips it.
test('unit:upgrade-checks-before-backup — a failing smoke on the target stops the upgrade before the backup, and --skip-checks without a reason is refused', async () => {
  const directory = await temporaryDirectory('upgrade-checks');
  const inputs: UpgradeInputs = { cliRoot: directory, repoRoot: directory, current: { version: '2026.12.4', revision: 'a'.repeat(40), released: true },
    target: { version: '2026.12.5', revision: 'b'.repeat(40), schema: 4 }, databaseSchema: 4, install: null, url: 'http://127.0.0.1:1',
    backupFile: join(directory, 'backups', 'before.json'), cliChanges: [], databaseUrl: 'postgres://nobody@127.0.0.1:1/none' };
  const plan = upgradePlan(inputs);
  assert.equal(plan.steps[0]!.id, 'checks', 'the checks come first');
  assert.match(renderPlan(plan), /1\. checks +Build b{12} and run e2e:smoke on it/);

  const asked: string[] = [];
  const trial = (async (input: Parameters<typeof runMergeTrial>[0]) => {
    asked.push(`${input.mergeSha} ${input.e2eProofs?.join(',')}`);
    return { build: 'pass', tests: { passed: 0, failed: [], files: 0 }, logTail: '', proofs: {}, files: [],
      e2e: [{ proof: 'e2e:smoke', case: 'smoke', executed: 1, failed: 1, failingStep: 'step 3 (sign in) failed: HTTP 500' }] };
  }) as unknown as typeof runMergeTrial;
  const live = liveEffects(inputs, join(directory, 'upgrade.json'), undefined, { trial });
  const ran: string[] = [];
  const result = await runUpgrade(plan, { record: live.record, run: step => { ran.push(step.id); return live.run(step); } });
  assert.deepEqual(asked, [`${'b'.repeat(40)} e2e:smoke`], 'the target commit ran the shared smoke case');
  assert.deepEqual(ran, ['checks'], 'nothing runs after the failing check');
  assert.ok(!existsSync(inputs.backupFile), 'no backup was taken');
  assert.ok(!result.ok);
  assert.equal(upgradeFailure(result), 'upgrade stopped at checks: trial failed: e2e case smoke: step 3 (sign in) failed: HTTP 500 on bbbbbbbbbbbb; nothing was changed');

  assert.throws(() => skipChecksReason(['upgrade', '--skip-checks']), /--skip-checks needs the owner's reason/);
  assert.throws(() => skipChecksReason(['upgrade', '--skip-checks', '--plan']), /--skip-checks needs the owner's reason/);
  assert.equal(skipChecksReason(['upgrade', '--skip-checks', 'gate runner stuck']), 'gate runner stuck');
  assert.match(renderPlan(upgradePlan({ ...inputs, skipChecks: 'gate runner stuck' })), /1\. checks +Skipped by the owner: gate runner stuck/);
});

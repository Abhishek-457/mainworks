import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gateSummary, runGate } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import type { Work } from '../src/model.js';
import { gatePortsFixture, gateRecord } from './helpers/gate-world.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

const repository = 'acme/app';
const baseStillFailsText = 'the base tip fails the same checks, so the revert proves nothing yet';
const item = (key: string, proofs: string[]): Work =>
  workFixture({ id: `work-${key}`, key, title: `${key} change`, description: `${key} change`, criteria: [{ id: 'AC-1', text: `${key} works`, proofs }], mergeLedger: null });
const sha = (n: number) => `${n}`.repeat(40).slice(0, 40);
const landing = (n: number): ServeLanding => ({
  sha: sha(n), before: sha(n - 1), subject: `Merge GY-${n}`, item: item(`GY-${n}`, [`e2e:case-${n}`]),
});

test('integration:bisect-without-culprit-ends — the gate never displays a finished run step: a late revert step never overwrites the bisect step, and an exited run shows no step', async () => {
  const verified = sha(1);

  // GY-5429: newest main failing on every re-check no longer ends the bisect; it goes on to revert the culprit
  // (tests/batch-gate-reverts-culprit-while-newest-main-fails.test.ts).

  // 3. The gate's displayed step always belongs to a run that is still running:
  //    (a) a late onStep from a finished revert cannot overwrite the current step, and step clears between runs;
  //    (b) a detached run directory whose exit file exists is never displayed as still running.
  {
    const batch = [landing(2), landing(3)];
    let lateRevertStep: ((line: string) => void) | undefined;
    const stepsSeenDuringBisect: (string | null | undefined)[] = [];
    const record = gateRecord(verified, { repository });
    const ports = gatePortsFixture({
      fetch: async () => sha(3),
      landings: async () => batch,
      catalog: async () => ['create-work-item', 'smoke'],
      core: async () => ['create-work-item', 'smoke'],
      run: async (commit, checks) => {
        if (commit === sha(8)) {
          // Fire the stale revert callback while bisecting the reverted tip; it must be ignored.
          lateRevertStep?.('scan');
          stepsSeenDuringBisect.push(record.inFlight?.step);
        }
        const expanded = checks;
        return expanded.filter(check => check === 'e2e:create-work-item' && (commit === sha(2) || commit === sha(3)));
      },
      revert: async (_culprit, _tip, _check, _prior, onStep) => {
        lateRevertStep = onStep;
        onStep?.('scan');
        return { retry: baseStillFailsText, revertSha: sha(8) };
      },
      file: async () => ({ item: 'GY-201' }),
    });
    await runGate(ports, record);
    assert.equal(stepsSeenDuringBisect.length, 1);
    assert.match(stepsSeenDuringBisect[0] ?? '', /^bisecting e2e:create-work-item/, `stale revert step leaked into bisect: ${stepsSeenDuringBisect[0]}`);
    assert.doesNotMatch(stepsSeenDuringBisect[0] ?? '', /reverting|scan/);

    // (b) A detached run that has exited on disk is never shown as running in gateSummary.
    const runDir = await temporaryDirectory('bisect-exited-run');
    const exited = gateRecord(verified, {
      repository,
      inFlight: {
        tip: sha(4), startedAt: '2026-12-04T22:11:00.000Z',
        step: 'reverting GY-4901 for e2e:create-work-item: scan',
        progress: 'tests',
        run: { commit: sha(4), input: 'abc', directory: runDir },
      },
    });
    assert.equal(gateSummary(exited)!.inFlight!.step, 'reverting GY-4901 for e2e:create-work-item: scan', 'live run shows its step');
    assert.ok(gateSummary(exited)!.inFlight!.run, 'live run shows its run id');
    await writeFile(join(runDir, 'exit'), '0\n');
    assert.equal(gateSummary(exited)!.inFlight!.step, null, 'exited run never displays a stale step');
    assert.equal(gateSummary(exited)!.inFlight!.progress, null, 'exited run never displays stale progress');
    assert.equal(gateSummary(exited)!.inFlight!.run, null, 'exited run never displays a finished run id');
    await rm(runDir, { recursive: true, force: true });
  }

});

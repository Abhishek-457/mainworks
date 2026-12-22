import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapGate, gateChecks, runGate, type GatePorts, type GateRecord } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';

// GY-5268: the batch gate runs e2e:page-guard when a batch changes web/ and skips it otherwise.

test('unit:page-guard-gate — gateChecks includes e2e:page-guard when batch files touch web/ and skips it otherwise', async () => {
  const record = { merges: [], notes: [] } as unknown as Pick<GateRecord, 'merges' | 'notes'>;
  const ports = { catalog: async () => ['smoke', 'page-guard'], core: async () => ['smoke'] };
  const landings: ServeLanding[] = [];

  assert.deepEqual(
    await gateChecks(ports, record, 'tip', landings, ['web/pages/home.tsx']),
    ['build', 'e2e:smoke', 'e2e:page-guard'],
    'a batch touching web/ includes e2e:page-guard',
  );
  assert.deepEqual(
    await gateChecks(ports, record, 'tip', landings, ['src/server/index.ts', 'tests/foo.test.ts']),
    ['build', 'e2e:smoke'],
    'a batch not touching web/ skips e2e:page-guard',
  );
  assert.deepEqual(
    await gateChecks(ports, record, 'tip', landings, []),
    ['build', 'e2e:smoke'],
    'an empty file list skips e2e:page-guard',
  );
  const withoutCase = { catalog: async () => ['smoke'], core: async () => ['smoke'] };
  assert.deepEqual(
    await gateChecks(withoutCase, record, 'tip', landings, ['web/style.css']),
    ['build', 'e2e:smoke'],
    'a repository without e2e/cases/page-guard.json in its catalog does not require e2e:page-guard',
  );
});

test('integration:page-guard-gate — runGate passes e2e:page-guard to ports.run for a web/ batch and omits it for a non-web/ batch', async () => {
  const base = 'a'.repeat(40);
  const webTip = 'b'.repeat(40);
  const srcTip = 'c'.repeat(40);

  const runFor = async (tip: string, files: string[]) => {
    const ran: string[][] = [];
    const record = bootstrapGate('owner/repo', base);
    const ports: GatePorts = {
      now: () => Date.now(),
      fetch: async () => tip,
      landings: async () => [],
      files: async () => files,
      catalog: async () => ['smoke', 'page-guard'],
      core: async () => ['smoke'],
      run: async (_commit, checks) => { ran.push([...checks]); return []; },
      revert: async () => ({ held: 'not used' }),
      file: async () => undefined,
    };
    const outcome = await runGate(ports, record);
    assert.equal(outcome.outcome, 'verified');
    return ran;
  };

  const webRuns = await runFor(webTip, ['web/components/top-bar.tsx']);
  assert.equal(webRuns.length, 1);
  assert.ok(webRuns[0]!.includes('e2e:page-guard'), `web/ batch runs e2e:page-guard (got ${webRuns[0]!.join(', ')})`);

  const srcRuns = await runFor(srcTip, ['src/batch-gate.ts']);
  assert.equal(srcRuns.length, 1);
  assert.ok(!srcRuns[0]!.includes('e2e:page-guard'), `non-web/ batch skips e2e:page-guard (got ${srcRuns[0]!.join(', ')})`);
});

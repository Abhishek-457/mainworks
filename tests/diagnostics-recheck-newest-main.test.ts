import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapGate, runDiagnostics } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5325: a daily-diagnostics failure is filed only after its case still fails on newest main.

test('unit:diagnostics-recheck-newest-main — a case a later merge fixed is not filed; one still failing on newest main is (GY-5325)', async () => {
  const verified = 'a'.repeat(40), newest = 'b'.repeat(40);
  const filed: string[] = [], reruns: string[] = [];
  const reads = mergeWriterReadsFixture({
    now: () => Date.parse('2026-12-07T04:00:00Z'), git: async () => '', fetch: async () => newest,
    createWork: async (input, idempotencyKey) => { filed.push(idempotencyKey); return { key: `GY-${filed.length}` }; },
    note: async () => {},
  });
  const record = bootstrapGate('owner/project', verified);
  const ports = {
    ...batchGatePorts(reads, []),
    diagnose: async () => ({ failed: ['e2e:fixed-on-main', 'test:tests/still-red.test.ts'], catalogMs: 1, details: { 'e2e:fixed-on-main': 'expected 200, got 500', 'test:tests/still-red.test.ts': 'expected 1, got 2' } }),
    // The fixed case fails only on the hours-old verified commit; the other fails everywhere.
    run: async (commit: string, checks: readonly string[]) => { reruns.push(commit); return checks.filter(check => check !== 'e2e:fixed-on-main' || commit === verified); },
  };
  assert.deepEqual(await runDiagnostics(ports, record), ['test:tests/still-red.test.ts']);
  assert.deepEqual(reruns, [newest], 'the failing cases rerun once on newest main');
  assert.deepEqual(filed, ['diagnostic:test:tests/still-red.test.ts'], 'only the case still failing on newest main is filed');
  assert.deepEqual(Object.keys(record.diagnosticFailures ?? {}), ['test:tests/still-red.test.ts']);
  assert.deepEqual(record.flakes ?? [], [], 'a case fixed on newest main is not a flake');
});

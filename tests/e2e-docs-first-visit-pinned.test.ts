import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrapGate, runDiagnostics } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { loadCase } from '../src/e2e/case.js';
import { runCases } from '../src/e2e/runner.js';
import { runProcess, type ProcessRunner } from '../src/e2e/steps.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { listen } from './helpers/http-server.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5853 was filed with only "the run was cancelled" and a rerun that never completed.
// Make that result by cancelling a running command, then pass it through the real catalog ports.
test('unit:e2e-docs-first-visit-pinned — cancellation mid-step files no product fault or flake, while a real failure still does', { timeout: 60_000 }, async () => {
  const root = await temporaryDirectory('docs-first-visit-cancelled');
  const { url, close } = await listen((_request, response) => { response.writeHead(200); response.end(); });
  const proof = 'e2e:docs-first-visit', verified = 'b'.repeat(40);
  const execute = async (cancel: boolean) => {
    await writeFile(join(root, 'docs-first-visit.json'), JSON.stringify({ id: 'docs-first-visit', title: 'Docs first visit', target: 'any', required: false,
      steps: [{ kind: 'command', name: 'the Docs page at desktop and phone widths', run: cancel ? 'echo docs-started; exec sleep 600' : 'echo docs-assertion-failed; exit 1', timeoutSeconds: 30 }] }));
    const controller = new AbortController();
    const processRunner: ProcessRunner = (command, args, options) => runProcess(command, args, { ...options, onOutput: text => {
      options.onOutput?.(text);
      if (cancel && text.includes('docs-started')) controller.abort();
    } });
    const report = await runCases([await loadCase(root, 'docs-first-visit.json')], { url, token: 't', root, processRunner, signal: controller.signal,
      lanes: [{ name: 'here', slots: 1, run: processRunner }], hostEnvironment: { PATH: process.env.PATH! } });
    const step = report.cases[0]!.failingStep!;
    assert.ok(step);
    return `step ${step.index + 1} ${step.name}: ${step.reason}`;
  };
  try {
    const interrupted = await execute(true), assertion = await execute(false);
    assert.match(interrupted, /: the run was cancelled$/);
    assert.match(assertion, /docs-assertion-failed/);
    for (const daily of [true, false]) for (const first of [interrupted, assertion]) for (const second of ['throws', 'passes', interrupted, assertion]) {
      const filed: { key: string; description: string }[] = [], runs: boolean[] = [];
      const reads = mergeWriterReadsFixture({
        now: () => Date.parse('2026-12-12T08:00:00Z'), fetch: async () => verified,
        git: async args => args[0] === 'ls-tree' ? 'docs-first-visit.json' : '',
        trial: async (_commit, _files, item) => {
          const proofs = item.criteria.flatMap(criterion => criterion.proofs);
          if (!proofs.length) return mergeTrialRunFixture();
          runs.push(!!item.rerun);
          if (item.rerun && second === 'throws') throw new Error('rerun budget exhausted');
          const failingStep = item.rerun ? second : first;
          return mergeTrialRunFixture({ e2e: [{ proof, case: 'docs-first-visit', executed: 1, failed: failingStep === 'passes' ? 0 : 1,
            ...(failingStep === 'passes' ? {} : { failingStep }) }] });
        },
        createWork: async (input, key) => { filed.push({ key, description: input.description }); return { key: `GY-${filed.length}` }; },
      });
      const record = { ...bootstrapGate('owner/project', verified), swept: 'a'.repeat(40),
        diagnosticsAt: daily ? '2026-12-11T08:00:00.000Z' : '2026-12-12T08:00:00.000Z' };
      const failed = await runDiagnostics(batchGatePorts(reads, []), record);
      const shouldFile = second !== 'passes' && (first === assertion || second === assertion);
      assert.deepEqual(runs, [false, true], 'the catalog always attempts the rerun');
      assert.deepEqual(failed, shouldFile ? [proof] : [], `${first} / ${second}`);
      assert.equal(filed.length, shouldFile ? 1 : 0);
      assert.equal(Object.keys(record.diagnosticFailures ?? {}).length, shouldFile ? 1 : 0);
      assert.equal(record.flakes?.length ?? 0, first === assertion && second === 'passes' ? 1 : 0);
      if (shouldFile) assert.match(filed[0]!.description, /docs-assertion-failed/, 'a real failure is retained, including one found only by the rerun');
      else assert.deepEqual(record.journeysRed ?? [], []);
    }
  } finally { await close(); }
});

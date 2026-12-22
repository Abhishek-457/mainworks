import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gateLimitMs } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { criterionProofs, e2eProofsOf, runMergeTrial } from '../src/merge-writer/executor.js';
import { shardReportMs } from '../src/merge-writer/remote-shards.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { gitRepo } from './helpers/git-repo.js';
import { mergeGateConfigFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5144: the post-verify sweep of 120fc76ce458 failed e2e-catalog with "The trial timed out during its
// selection after 2700s". A local e2e-catalog lane ran the repository's test selection beside its e2e lane
// even though it had no test checks or changed files, overwriting the trial's phase and step to "selection"
// while the e2e lane ran for the rest of the 2700 s budget; and the e2e lane's own budget ran right up to
// the 2700 s kill, leaving no margin to stop and report the unfinished case.

const smokeCase = JSON.stringify({
  id: 'smoke', title: 'Home responds', target: 'any', required: false,
  steps: [{ kind: 'http', method: 'GET', path: '/', status: 200 }],
});

async function catalogRepo(label: string) {
  return gitRepo({
    label,
    files: {
      'package.json': JSON.stringify({ name: label, type: 'module', scripts: { test: 'node --eval 0' } }),
      'mainworks.json': mergeGateConfigFixture([
        { check: 'test', command: 'node --import tsx tests/helpers/run-tests.ts', selection: { command: 'node scripts/select.mjs' } },
      ], { top: { e2e: { serve: { command: 'node serve.js', url: 'http://127.0.0.1:4391', readySeconds: 10 } } } }),
      'e2e/cases/smoke.json': smokeCase,
      'README.md': '# catalog test\n',
    },
  });
}

test('unit:e2e-catalog-pinned — a local e2e-catalog lane runs no test selection and keeps tests: e2e as its active step and phase', { timeout: 60_000 }, async () => {
  const { root, head } = await catalogRepo('e2e-catalog-no-selection');
  const base = await temporaryDirectory('e2e-catalog-no-selection-base');
  const steps: string[] = [];
  let inCatalog = false, catalogSelectorCalls = 0;

  const run: ChildRun = async (command, args, options) => {
    const uncontained = () => defaultChildRun(command, args, { ...options, wrapper: undefined });
    if (command === 'node' && args[0] === 'scripts/select.mjs') {
      if (inCatalog) catalogSelectorCalls++;
      return '';
    }
    if (command === 'node' && (args.at(-1) ?? '').endsWith('/run.mjs')) {
      await new Promise(done => setTimeout(done, 150));
      return `mainworks-verdict:${(options?.input ?? '').trim()} ${JSON.stringify([{ proof: 'e2e:smoke', case: 'smoke', executed: 1, failed: 0 }])}\n`;
    }
    if (command === 'npm') return '';
    return uncontained();
  };

  const reads = mergeWriterReadsFixture({
    git: async args => String(await defaultChildRun('git', ['-C', root, ...args])),
    trial: async (commit, files, item, baseTip, onStep, onTiming, _heads, _share, signal, timeoutMs) => {
      const isCatalog = e2eProofsOf(item).length > 0;
      if (isCatalog) inCatalog = true;
      try {
        return await runMergeTrial({
          root, base, mergeSha: commit, changedFiles: [...files],
          proofs: criterionProofs(item), e2eProofs: e2eProofsOf(item), proofFiles: [],
          key: item.key, reproduce: false, ...(baseTip ? { baseTip } : {}),
          ...(item.localOnly ? { remote: { hosts: [] } } : {}),
          ...(item.boundOnly ? { boundOnly: true } : {}),
          timeoutMs: timeoutMs ?? 30_000, run, signal,
          onStep: step => { if (isCatalog) steps.push(step); onStep?.(step); },
          onTiming,
        });
      } finally { if (isCatalog) inCatalog = false; }
    },
    gate: { root, repository: 'o/r', catalogHosts: async () => ({ hosts: [], close: async () => {}, run: async () => [] }) },
  });

  const result = await batchGatePorts({ ...reads, git: reads.git! }, []).diagnose(head);
  assert.deepEqual(result.failed, [], `the catalog passes: ${JSON.stringify(result.details)}`);
  assert.equal(catalogSelectorCalls, 0, `an e2e-catalog local lane never runs test selection (ran ${catalogSelectorCalls} time(s); steps: ${steps.join(' -> ')})`);
  assert.ok(!steps.includes('selection'), `selection never overwrites the catalog lane's active step: ${steps.join(' -> ')}`);
  assert.equal(steps.at(-1), 'tests: e2e', `the active step stays tests: e2e: ${steps.join(' -> ')}`);
});

test('unit:e2e-catalog-pinned — when parallel selection finishes with zero tests while the e2e lane is still running, phase and step return to tests: e2e', { timeout: 60_000 }, async () => {
  const { root, head } = await catalogRepo('e2e-catalog-phase-restore');
  const base = await temporaryDirectory('e2e-catalog-phase-restore-base');
  const steps: string[] = [];
  let stepDuringE2eWait: string | undefined;

  const run: ChildRun = async (command, args, options) => {
    const uncontained = () => defaultChildRun(command, args, { ...options, wrapper: undefined });
    if (command === 'node' && args[0] === 'scripts/select.mjs') return '';
    if (command === 'node' && (args.at(-1) ?? '').endsWith('/run.mjs')) {
      await new Promise(done => setTimeout(done, 450));
      stepDuringE2eWait = steps.at(-1);
      return `mainworks-verdict:${(options?.input ?? '').trim()} ${JSON.stringify([{ proof: 'e2e:smoke', case: 'smoke', executed: 1, failed: 0 }])}\n`;
    }
    if (command === 'npm') return '';
    return uncontained();
  };

  const verdict = await runMergeTrial({
    root, base, mergeSha: head, changedFiles: ['README.md'],
    proofs: [], e2eProofs: ['e2e:smoke'], proofFiles: [],
    key: gateTrialKey, reproduce: false, retries: 0,
    remote: { hosts: [] }, timeoutMs: 30_000, run,
    onStep: step => steps.push(step),
  });

  assert.equal(stepDuringE2eWait, 'tests: e2e', `while awaiting e2e after empty selection, active step returned to tests: e2e (was ${stepDuringE2eWait}; steps: ${steps.join(' -> ')})`);
  assert.ok((verdict.phases?.tests ?? 0) >= 300, `e2e wait time is charged to tests phase (${verdict.phases?.tests} ms), not selection (${verdict.phases?.selection} ms)`);
});

test('unit:e2e-catalog-pinned — a local gate e2e lane reserves shardReportMs before the trial deadline so cases stop and report instead of being killed', { timeout: 60_000 }, async () => {
  const { root, head } = await catalogRepo('e2e-catalog-local-budget');
  const base = await temporaryDirectory('e2e-catalog-local-budget-base');
  let runnerTimeoutMs: number | undefined;
  let innerBudgetMs: number | undefined;

  const run: ChildRun = async (command, args, options) => {
    const uncontained = () => defaultChildRun(command, args, { ...options, wrapper: undefined });
    if (command === 'node' && (args.at(-1) ?? '').endsWith('/run.mjs')) {
      runnerTimeoutMs = options?.timeoutMs;
      const script = await readFile(args.at(-1)!, 'utf8');
      const match = /"budgetMs":(\d+)/.exec(script);
      innerBudgetMs = match ? Number(match[1]) : undefined;
      return `mainworks-verdict:${(options?.input ?? '').trim()} ${JSON.stringify([{ proof: 'e2e:smoke', case: 'smoke', executed: 1, failed: 0 }])}\n`;
    }
    if (command === 'npm') return '';
    return uncontained();
  };

  await runMergeTrial({
    root, base, mergeSha: head, changedFiles: [],
    proofs: [], e2eProofs: ['e2e:smoke'], proofFiles: [],
    key: gateTrialKey, reproduce: false, boundOnly: true,
    remote: { hosts: [] }, timeoutMs: gateLimitMs, run,
  });

  assert.ok(runnerTimeoutMs !== undefined && innerBudgetMs !== undefined, 'captured both runner timeoutMs and inner budgetMs');
  assert.ok(runnerTimeoutMs! <= gateLimitMs - shardReportMs + 1_000,
    `local gate e2e runner timeout (${runnerTimeoutMs} ms) leaves at least shardReportMs (${shardReportMs} ms) before the ${gateLimitMs} ms deadline`);
  assert.ok(innerBudgetMs! < runnerTimeoutMs!,
    `inner e2e suite budget (${innerBudgetMs} ms) ends before the runner child kill (${runnerTimeoutMs} ms) so the verdict line is written`);
});

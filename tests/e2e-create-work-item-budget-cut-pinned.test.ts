import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runCases, type RunOptions } from '../src/e2e/runner.js';
import { runProcess, type ProcessRunner } from '../src/e2e/steps.js';
import { loadCase } from '../src/e2e/case.js';
import { runMergeTrial } from '../src/merge-writer/executor.js';
import { TrialTimeoutError } from '../src/merge-writer/trial-log.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { listen } from './helpers/http-server.js';

// GY-5300: the batch gate on eb5b18730118 failed e2e:create-work-item at step 52 (tests/quick-exit-cools-account.test.ts)
// with "the command exited by signal" after only "test file started", and the re-run passed. The E2E run's own budget
// ran out while that step ran: the runner killed the step's process group as its cancel does, then blamed the step,
// so the gate re-ran the case and filed a flake. A step the run's cancel killed is the run's time running out, not a
// failure of the step, and the trial reports it as its timeout.

const startedLine = 'mainworks: test file started: tests/quick-exit-cools-account.test.ts';

test('unit:e2e-create-work-item-pinned — a command step the run\'s own budget kills mid-run is reported as the run cancelled, not as the step exiting by signal', { timeout: 60_000 }, async () => {
  const root = await temporaryDirectory('gy-5300-budget-cut', tmpdir());
  await writeFile(join(root, 'create-work-item.json'), JSON.stringify({ id: 'create-work-item', title: 'Create a work item', target: 'any', required: true,
    steps: [{ kind: 'command', name: 'a quick exit cools its account (GY-5069)', run: `echo '${startedLine}'; exec sleep 600`, timeoutSeconds: 660 }] }));
  const entry = await loadCase(root, 'create-work-item.json');
  const { url, close } = await listen((_request, response) => { response.writeHead(404); response.end(); });
  // The seam: the run's budget runs out (its signal aborts) the moment the step's test file has started, on the real process runner.
  const budget = new AbortController();
  let killedBySignal = false;
  const processRunner: ProcessRunner = (command, args, options) => runProcess(command, args, { ...options, onOutput: text => {
    options.onOutput?.(text);
    if (text.includes(startedLine)) budget.abort();
  } }).then(result => { killedBySignal = result.code === null && !result.timedOut; return result; });
  try {
    const report = await runCases([entry], { url, token: 't', root, processRunner, signal: budget.signal, lanes: [{ name: 'here', slots: 1, run: processRunner }], hostEnvironment: { PATH: process.env.PATH! } } as RunOptions);
    assert.ok(killedBySignal, 'the run\'s cancel killed the step\'s process mid-run');
    const failing = report.cases[0]!.failingStep;
    assert.equal(failing?.index, 0);
    assert.equal(failing?.reason, 'the run was cancelled', `the step is not blamed: ${failing?.reason}`);
  } finally { await close(); }
});

test('unit:e2e-create-work-item-pinned — a gate trial whose E2E case the run\'s budget cut is a trial timeout, not a failed check the gate re-runs and files as flaky', { timeout: 60_000 }, async () => {
  const { root, head } = await gitRepo({ label: 'gy-5300-budget-cut-trial', files: {
    'package.json': JSON.stringify({ name: 'gy-5300', type: 'module', scripts: { test: 'node --eval 0' } }),
    'mainworks.json': mergeGateConfigFixture([{ check: 'test', command: 'node --eval 0' }], { top: { e2e: { serve: { command: 'node serve.js', url: 'http://127.0.0.1:4391', readySeconds: 10 } } } }),
    'e2e/cases/create-work-item.json': JSON.stringify({ id: 'create-work-item', title: 'Create a work item', target: 'any', required: true, steps: [{ kind: 'http', method: 'GET', path: '/', status: 200 }] }),
  } });
  const base = await temporaryDirectory('gy-5300-budget-cut-trial-base');
  // The in-container runner's verdict for a case its budget cut at step 52, as e2e-trial.ts writes it from the runner's failing step.
  const cut = { proof: 'e2e:create-work-item', case: 'create-work-item', executed: 1, failed: 1, failingStep: 'step 52 a quick exit cools its account (GY-5069): the run was cancelled' };
  const run: ChildRun = async (command, args, options) => {
    if (command === 'node' && (args.at(-1) ?? '').endsWith('/run.mjs')) return `mainworks-verdict:${(options?.input ?? '').trim()} ${JSON.stringify([cut])}\n`;
    if (command === 'npm') return '';
    return defaultChildRun(command, args, { ...options, wrapper: undefined });
  };
  await assert.rejects(runMergeTrial({
    root, base, mergeSha: head, changedFiles: [], proofs: [], e2eProofs: ['e2e:create-work-item'], proofFiles: [],
    key: gateTrialKey, reproduce: false, retries: 0, boundOnly: true, remote: { hosts: [] }, timeoutMs: 30_000, run,
  }), (error: unknown) => error instanceof TrialTimeoutError && error.phase === 'tests');
});

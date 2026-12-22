import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { containerTrialE2e } from '../src/merge-writer/trial-container.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5193: e2e:create-work-item failed on the batch gate when its trial container waited on the
// machine-wide cap: the wait ran out the E2E runner's kill bound, so the runner was killed right
// after its container started. A wait for a container slot is capacity, not the runner's time.
test('unit:e2e-create-work-item-pinned — an E2E runner whose container waits on the machine-wide cap past its budget is not killed and reports its verdict', { timeout: 60_000 }, async () => {
  const scratch = await temporaryDirectory('gy-5193-admission-wait', tmpdir());
  const { root, head } = await gitRepo({ root: join(scratch, 'repo'), files: {
    'package.json': JSON.stringify({ name: 'fixture' }),
    'mainworks.json': JSON.stringify({ e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'node serve.js', url: 'http://127.0.0.1:4391', readySeconds: 10 } } }),
    'e2e/cases/create-work-item.json': JSON.stringify({ id: 'create-work-item', title: 'Create a work item', target: 'any', required: false, steps: [{ kind: 'http', method: 'GET', path: '/', status: 200 }] }),
  } });
  const release = join(scratch, 'slot-free');
  const budgetMs = 1_500;
  // The seam: a real launcher process that holds its container start on the cap until the test frees a slot, then runs the case.
  const launcher = `
    const { existsSync } = require('node:fs');
    let nonce = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { nonce += chunk; });
    process.stdin.on('end', () => {
      process.stderr.write('mainworks trial container: waiting: the machine-wide cap of 6 trial containers is reached\\n');
      const poll = setInterval(() => {
        if (!existsSync(${JSON.stringify(release)})) return;
        clearInterval(poll);
        process.stderr.write('mainworks trial container: starting\\n');
        process.stdout.write('\\n' + 'mainworks-verdict:' + nonce.trim() + ' ' + JSON.stringify([{ proof: 'e2e:create-work-item', case: 'create-work-item', executed: 1, failed: 0 }]) + '\\n');
      }, 20);
    });
  `;
  let waiting = false;
  const run: ChildRun = (command, args, options) => {
    if (!args.at(-1)?.endsWith('run.mjs')) return defaultChildRun(command, args, { ...options, wrapper: undefined });
    return defaultChildRun(process.execPath, ['-e', launcher], { ...options, wrapper: undefined,
      onStderr: chunk => { if (chunk.includes('waiting: the machine-wide cap')) waiting = true; options?.onStderr?.(chunk); } });
  };
  const started = Date.now();
  const outcome = containerTrialE2e({
    worktree: root, mergeSha: head, proofs: ['e2e:create-work-item'], env: { PATH: process.env.PATH!, HOME: process.env.HOME! },
    scratch, budgetMs, wrapper: [], networkWrapper: () => [], run, log: () => {},
  });
  // The slot frees only once the container has waited on the cap for longer than the runner's whole budget.
  const freeSlot = (async () => {
    while (!waiting || Date.now() - started <= budgetMs + 1_000) {
      if (existsSync(release)) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    writeFileSync(release, '');
  })();
  const cases = await outcome;
  writeFileSync(release, '');
  await freeSlot;

  assert.equal(waiting, true, 'the container waited on the cap');
  assert.deepEqual(cases.map(entry => ({ proof: entry.proof, executed: entry.executed, failed: entry.failed, failingStep: entry.failingStep })),
    [{ proof: 'e2e:create-work-item', executed: 1, failed: 0, failingStep: undefined }], 'the runner reports its verdict once its container starts');
});

test('unit:e2e-create-work-item-pinned — a started E2E runner that outlasts its budget is still killed', { timeout: 60_000 }, async () => {
  const scratch = await temporaryDirectory('gy-5193-budget-kept', tmpdir());
  const { root, head } = await gitRepo({ root: join(scratch, 'repo'), files: {
    'package.json': JSON.stringify({ name: 'fixture' }),
    'mainworks.json': JSON.stringify({ e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'node serve.js', url: 'http://127.0.0.1:4391', readySeconds: 10 } } }),
    'e2e/cases/create-work-item.json': JSON.stringify({ id: 'create-work-item', title: 'Create a work item', target: 'any', required: false, steps: [{ kind: 'http', method: 'GET', path: '/', status: 200 }] }),
  } });
  const hang = `process.stderr.write('mainworks trial container: starting\\n'); setInterval(() => process.stdout.write('[e2e] still going\\n'), 100);`;
  const run: ChildRun = (command, args, options) => args.at(-1)?.endsWith('run.mjs')
    ? defaultChildRun(process.execPath, ['-e', hang], { ...options, wrapper: undefined })
    : defaultChildRun(command, args, { ...options, wrapper: undefined });
  const cases = await containerTrialE2e({
    worktree: root, mergeSha: head, proofs: ['e2e:create-work-item'], env: { PATH: process.env.PATH!, HOME: process.env.HOME! },
    scratch, budgetMs: 1_500, wrapper: [], networkWrapper: () => [], run, log: () => {},
  });
  assert.equal(cases.length, 1);
  assert.equal(cases[0]!.failed, 1);
  assert.match(cases[0]!.failingStep ?? '', /did not finish within \d+ms and was killed/);
});

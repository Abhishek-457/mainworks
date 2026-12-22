import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { containerTrialE2e, trialHarness } from '../src/merge-writer/trial-container.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5280: the daily catalog's local lanes timed out at 2700 s with no verdict ("The trial timed out
// during its tests after 2700s"). A lane's E2E runner was handed its budget as a duration, which its
// cases only start counting once the trial container leaves its wait on the machine-wide cap, so
// after a wait the cases ran past the trial's own deadline and the detached run was killed before
// it could report. The runner's cases now stop by the deadline the trial gave them, whatever the wait.

const root = fileURLToPath(new URL('..', import.meta.url));

test('unit:e2e-catalog-pinned — an E2E runner whose container waited on the machine-wide cap still reports inside its budget (GY-5280)', { timeout: 120_000 }, async () => {
  const scratch = await temporaryDirectory('gy-5280-cap-wait', tmpdir());
  const port = await new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const { root: worktree, head } = await gitRepo({ root: join(scratch, 'repo'), files: {
    'package.json': JSON.stringify({ name: 'fixture' }),
    'serve.js': `require('node:http').createServer((_, res) => res.end('ok')).listen(${port}, '127.0.0.1');`,
    'mainworks.json': JSON.stringify({ e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'node serve.js', url: `http://127.0.0.1:${port}`, readySeconds: 10 } } }),
    'e2e/cases/slow-case.json': JSON.stringify({ id: 'slow-case', title: 'A slow case', target: 'any', required: false,
      steps: [{ kind: 'command', name: 'a long step', run: 'sleep 60', timeoutSeconds: 120 }] }),
  } });
  const budgetMs = 8_000, waitMs = 5_000;
  // The seam: the container launcher. It holds the start on the cap for `waitMs`, then runs the real runner script
  // against this checkout's harness, as the container runs it against /mainworks-harness.
  const run: ChildRun = (command, args, options) => {
    const script = args.at(-1)!;
    if (!script.endsWith('run.mjs')) return defaultChildRun(command, args, { ...options, wrapper: undefined });
    writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, root.replace(/\/$/, '')));
    const launcher = `
      process.stderr.write('mainworks trial container: waiting: the machine-wide cap of 6 trial containers is reached\\n');
      setTimeout(() => {
        process.stderr.write('mainworks trial container: starting\\n');
        const child = require('node:child_process').spawn(process.execPath, ['--import', 'tsx', ${JSON.stringify(script)}], { stdio: 'inherit', cwd: ${JSON.stringify(root)} });
        child.on('exit', code => process.exit(code ?? 1));
      }, ${waitMs});
    `;
    return defaultChildRun(process.execPath, ['-e', launcher], { ...options, wrapper: undefined });
  };
  const started = Date.now();
  const cases = await containerTrialE2e({
    worktree, mergeSha: head, proofs: ['e2e:slow-case'], env: { PATH: process.env.PATH!, HOME: process.env.HOME! },
    scratch, budgetMs, wrapper: [], networkWrapper: () => [], run, log: () => {},
  });
  const elapsed = Date.now() - started;

  assert.ok(elapsed < budgetMs + 3_000, `the runner reported ${elapsed} ms in, past its ${budgetMs} ms budget: its cases kept running after its container's ${waitMs} ms wait on the cap`);
  assert.deepEqual(cases.map(entry => ({ proof: entry.proof, executed: entry.executed, failed: entry.failed, step: entry.failedStep?.name })), [{ proof: 'e2e:slow-case', executed: 1, failed: 1, step: 'a long step' }],
    'the case started and the step the budget cut short is reported, not left to a trial timeout');
});

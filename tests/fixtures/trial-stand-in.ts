// GY-4971: a stand-in for the detached trial process (src/merge-writer/trial-main.ts). It runs the real
// runTrial on a real checkout under the given trials folder, cancelled by SIGTERM as trial-main is; any
// step past git hangs on a real child that, like a step tearing down containers, does not stop on SIGTERM.
// GY-5750: mode `fail` fails the build step; mode `wait` hangs on a child that stops on SIGTERM, so the
// loop's stop ends the trial through its own cancellation. Given a run directory, it records its steps and
// its verdict there as trial-main does (steps.jsonl, result.json).
import { appendFileSync, writeFileSync } from 'node:fs';
import { defaultChildRun } from '../../src/child-runner.js';
import { runTrial } from '../../src/merge-writer/trial.js';
import { serializeTrialError, trialRunFiles } from '../../src/merge-writer/trial-run.js';
import { TrialCancelledError, trialAttempts } from '../../src/merge-writer/trial-log.js';

const [repo, mergeSha, base, trials, temporary, mode, ready, runDirectory] = process.argv.slice(2) as [string, string, string, string, string, 'complete' | 'fail' | 'hang' | 'wait', string, string | undefined];
const files = runDirectory ? trialRunFiles(runDirectory) : null;
const record = (line: object) => { if (files) appendFileSync(files.steps, `${JSON.stringify(line)}\n`); };
const outcome = (value: object) => { if (files) writeFileSync(files.result, `${JSON.stringify(value)}\n`); };
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort(new TrialCancelledError('the trial run was stopped')));
try {
  const run = await runTrial({
    root: repo, base, mergeSha, changedFiles: [], timeoutMs: Number(process.env.STAND_IN_TIMEOUT_MS ?? 120_000), key: 'GY-4971', retries: 0,
    environment: { PATH: process.env.PATH! }, temporaryRoots: [temporary], checkoutRoots: [trials], probe: async path => ({ probed: path, volatile: null, freeBytes: 1e12 }),
    signal: stop.signal, onStep: step => record({ step, at: new Date().toISOString() }), onLog: line => record({ log: line }),
    run: async (command, args, options) => {
      if (command === 'git') return defaultChildRun(command, args, options);
      if (mode === 'complete') return '';
      if (mode === 'fail') {
        if (command === 'npm' && args.join(' ') === 'run build') throw Object.assign(new Error('Command failed: npm run build'), { status: 1, stdout: '', stderr: 'the build failed\n' });
        return '';
      }
      writeFileSync(ready, `${command} ${args.join(' ')}\n`);
      return defaultChildRun('sh', ['-c', mode === 'hang' ? 'trap "" TERM; exec sleep 600' : 'exec sleep 600'], { group: true, timeoutMs: options?.timeoutMs, ...(options?.signal ? { signal: options.signal } : {}) });
    },
  });
  outcome({ ok: true, run });
  console.log('verdict');
} catch (error) {
  outcome({ ok: false, error: serializeTrialError(error, trialAttempts(error)) });
  console.log(`ended: ${error instanceof Error ? error.name : String(error)}`);
}

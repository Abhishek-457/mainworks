import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptTrialRun, serializeTrialError, trialRunFiles } from '../src/merge-writer/trial-run.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { trialAttempts, TrialTimeoutError } from '../src/merge-writer/trial-log.js';
import { directTrialRunner, timingsFixtureRepo } from './helpers/merge-writer-cycle.js';

const boundedTests = fileURLToPath(new URL('./helpers/bounded-tests.mjs', import.meta.url));

// GY-4773: the stub shard runs the real per-file runner (bounded-tests.mjs) over a file that passes
// and a file that never finishes; the trial's deadline arrives first.
test('integration:trial-timeout-names-files — a tests step that hits its deadline names the file still running, with its shard and host', { timeout: 60_000 }, async () => {
  const files = ['tests/alpha.test.ts', 'tests/hangs.test.ts'];
  const fixture = await timingsFixtureRepo('timeout-names-files', files, { selectScript: `console.log(${JSON.stringify(files.join('\n'))});\n` });
  await writeFile(join(fixture.root, 'tests/alpha.test.ts'), "import { test } from 'node:test';\ntest('passes', () => {});\n");
  await writeFile(join(fixture.root, 'tests/hangs.test.ts'), "import { test } from 'node:test';\ntest('never ends', () => new Promise(() => { setInterval(() => {}, 1000); }));\n");
  await writeFile(join(fixture.root, 'scripts/run-tests.mjs'), `
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2), at = args.indexOf('--files-from');
const files = readFileSync(args[at + 1], 'utf8').split('\\n').filter(Boolean);
args.splice(at, 2);
const child = spawn(process.execPath, [${JSON.stringify(boundedTests)}, ...args, '--test-concurrency=2', ...files], { stdio: 'inherit' });
child.on('close', code => process.exit(code ?? 1));
`);
  execFileSync('git', ['add', '.'], { cwd: fixture.root });
  execFileSync('git', ['commit', '-qm', 'one file never finishes'], { cwd: fixture.root });
  const mergeSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.root, encoding: 'utf8' }).trim();
  const error = await runTrial({ ...fixture, mergeSha, changedFiles: files, timeoutMs: 12_000, run: directTrialRunner(), retries: 0, cores: 1, remote: { hosts: [] } })
    .then(value => value, failure => failure);
  assert.ok(error instanceof TrialTimeoutError && error.phase === 'tests', String(error));
  const host = hostname();
  assert.match(error.message, new RegExp(`tests/hangs\\.test\\.ts \\(shard \\d+ on ${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`), error.message);
  assert.doesNotMatch(error.message, /alpha\.test\.ts/, 'a file that finished is not named');
  assert.match(trialAttempts(error).at(-1)!.reason, /tests\/hangs\.test\.ts/, 'the refusal reason names the file');
  // The detached run's recorded error, read back by the loop (the diagnostics' and refusal's source), keeps the names.
  const directory = await mkdtemp(join(tmpdir(), 'timeout-names-run-'));
  await writeFile(trialRunFiles(directory).spec, JSON.stringify({ key: 'GY-1', head: mergeSha, mergeSha }));
  await writeFile(trialRunFiles(directory).result, JSON.stringify({ ok: false, error: serializeTrialError(error, trialAttempts(error)) }));
  const adopted = await adoptTrialRun({ key: 'GY-1', head: mergeSha, mergeSha, directory });
  const reread = await adopted!.trial().then(value => value, failure => failure);
  assert.ok(reread instanceof TrialTimeoutError, String(reread));
  assert.equal(reread.message, error.message);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startPostgres } from './helpers/postgres.js';

const files = [
  'tests/flow-ledger-fast.test.ts',
  'tests/item-status-read-is-indexed-and-bounded.test.ts',
];

const root = fileURLToPath(new URL('..', import.meta.url));

function runTestFile(file: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--test', file], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: string[] = [];
    child.stdout.on('data', chunk => chunks.push(String(chunk)));
    child.stderr.on('data', chunk => chunks.push(String(chunk)));
    child.on('close', code => resolve({ code, output: chunks.join('') }));
  });
}

test('unit:db-speed-tests-assert-plans-static — neither of the two database speed tests uses performance.now() and each asserts EXPLAIN (ANALYZE, BUFFERS)', async () => {
  const helper = await readFile(new URL('./helpers/query-plan.ts', import.meta.url), 'utf8');
  assert.match(helper, /EXPLAIN\s*\(\s*ANALYZE\s*,\s*BUFFERS/i, 'query-plan helper must run EXPLAIN (ANALYZE, BUFFERS)');
  for (const file of files) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\bperformance\.now\s*\(/, `${file} still contains performance.now()`);
    assert.match(source, /\bexplainAnalyzeBuffers\s*\(/, `${file} must assert query plans with explainAnalyzeBuffers()`);
  }
});

test('unit:db-speed-tests-assert-plans-pinned — the item-status readers run only the history page whose plan the file bounds, and count their queries on the client', async () => {
  // GY-3913: on a loaded trial one of twenty full-document history reads ran past the server's 5 s statement timeout (422), and sampling the database's activity misses short reads.
  // Each concurrent reader must request the page the file plans (payload=details).
  const source = await readFile(new URL('./item-status-read-is-indexed-and-bounded.test.ts', import.meta.url), 'utf8');
  const readers = source.match(/const readers = [^\n]*/)?.[0] ?? '';
  const history = readers.match(/`events\?[^`]*`/g) ?? [];
  assert.ok(history.length > 0, 'the readers read the history page');
  for (const path of history) assert.equal(path, '`events?work=${id}&payload=details`', `a concurrent reader requests ${path}, not the planned page`);
  assert.match(source, /parseEventHistoryQuery\(new URLSearchParams\(\{ work: id, payload: 'details' \}\)\)/, 'the planned page is payload=details');
  assert.doesNotMatch(source, /FROM pg_stat_activity/, 'history queries are counted on the client, not sampled');
});

test('integration:db-speed-tests-assert-plans — the two database speed tests assert query plans and rows/buffers instead of wall-clock milliseconds, and pass under a two-core CPU burner', { timeout: 900_000 }, async () => {
  // AC-2: run the two files while a CPU burner holds two cores busy; neither fails.
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT'));
  const burners = Array.from({ length: 2 }, () =>
    spawn(process.execPath, ['-e', 'let x = 1; while (true) { x = Math.sqrt(x * x + 1); }'], { stdio: 'ignore' }));
  try {
    const owned = process.env.MAINWORKS_TEST_DATABASE_URL ? null : await startPostgres();
    const env: NodeJS.ProcessEnv = { ...baseEnv, MAINWORKS_TEST_DATABASE_URL: process.env.MAINWORKS_TEST_DATABASE_URL ?? owned!.url };
    try {
      // Both files side by side, each on its own isolated database.
      const runs: string[] = [];
      await Promise.all(files.map(async file => {
        runs.push(file);
        const result = await runTestFile(file, env);
        assert.equal(result.code, 0, `${file} failed under 2-core CPU load:\n${result.output.slice(-2000)}`);
        assert.match(result.output, /pass [1-9]\d*/, `${file} executed no tests:\n${result.output.slice(-1000)}`);
      }));
      // GY-3915: each speed test runs once under the burner. Six seeded runs side by side made this file the trial's slowest (60.7 s, its subjects 10.8 s and 12.3 s).
      assert.deepEqual(runs.sort(), [...files].sort(), 'each database speed test runs once under the burner');
    } finally {
      await owned?.stop();
    }
  } finally {
    for (const burner of burners) burner.kill('SIGKILL');
  }
});

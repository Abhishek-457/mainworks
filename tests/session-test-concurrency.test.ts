import { legacyPrefix } from '../bin/legacy-names.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { sessionTestBudget } from '../src/runner/registry.js';
import { sessionScopeProperties } from '../src/session-share.js';
import { systemdContainment } from '../src/session-watch.js';
import { hostSuiteBreadth } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5059: on 12-06 the Lead host sat at load 70-86 because each Builder's test run started one
// worker per core inside a scope capped to a quarter of the cores. A session's test run now uses at
// most its scope's CPU quota / 100 workers, under node --test and vitest (VITEST_MAX_WORKERS);
// outside a session nothing changes. Driven through the real Builder launch and the real runner.

const proof = 'unit:session-test-concurrency';
const runner = fileURLToPath(new URL('./helpers/run-tests.ts', import.meta.url));
/** The caller's own session settings stay out: the runner sees only what the launch gives it. */
const outside = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT' && !new RegExp(`^(VITEST_|PLAYWRIGHT_|${legacyPrefix}_|MAINWORKS_|HERDR_)`).test(name)));

/** Start the suite runner through a watched Builder's launch with `properties` on its scope; the most files at once and the VITEST_MAX_WORKERS each saw. */
async function runThroughLaunch(properties: string[], count: number) {
  const root = await temporaryDirectory('session-test-concurrency'), log = join(root, 'log');
  const names = Array.from({ length: count }, (_, index) => `f${index}.test.mjs`);
  for (const name of names) await writeFile(join(root, name), `
    import { test } from 'node:test';
    import { appendFileSync } from 'node:fs';
    test('${name}', async () => {
      appendFileSync(${JSON.stringify(log)}, 'start ' + (process.env.VITEST_MAX_WORKERS ?? '-') + '\\n');
      await new Promise(done => setTimeout(done, 1500));
      appendFileSync(${JSON.stringify(log)}, 'end\\n');
    });
  `);
  const launch = systemdContainment(process.execPath, ['--import', import.meta.resolve('tsx'), runner, ...names], (() => '') as unknown as typeof execFileSync, properties);
  // The scope's command line, as systemd-run starts it inside the scope.
  const [command, ...args] = launch.args.slice(launch.args.indexOf('--') + 1);
  const child = spawn(command!, args, { cwd: root, env: outside(), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  assert.equal(await new Promise<number | null>(done => child.on('close', done)), 0, output);
  let now = 0, most = 0;
  const workers = new Set<string>();
  for (const line of (await readFile(log, 'utf8')).trim().split('\n')) {
    if (line.startsWith('start ')) { now++; workers.add(line.slice(6)); } else now--;
    most = Math.max(most, now);
  }
  return { most, workers: [...workers] };
}

test(`${proof} — a Builder launched in a 600% scope runs at most 6 test files at once and hands vitest 6 workers; with no quota it keeps today's breadth`, async () => {
  const quota = sessionScopeProperties(1, 24, 64 * 2 ** 30);
  assert.ok(quota.includes('CPUQuota=600%'), JSON.stringify(quota));
  const capped = await runThroughLaunch(quota, 8);
  assert.deepEqual(capped.workers, ['6'], 'vitest is handed the quota as VITEST_MAX_WORKERS');
  assert.ok(capped.most <= 6 && capped.most >= 1, `node --test ran ${capped.most} files at once in a 600% scope`);

  // No quota on the scope: nothing is handed over and the runner keeps its own breadth.
  const today = (await hostSuiteBreadth(outside())) ?? availableParallelism() - 1;
  const free = await runThroughLaunch(quota.filter((word, index) => !word.startsWith('CPUQuota=') && quota[index + 1]?.startsWith('CPUQuota=') !== true), 10);
  assert.deepEqual(free.workers, ['-'], 'no VITEST_MAX_WORKERS without a quota');
  if (today > 6) assert.ok(free.most > 6, `without a quota node --test ran only ${free.most} files at once (today's breadth ${today})`);
});

test(`${proof} — a headless Builder, reviewer or producer gets at most its scope's quota / 100 as its test budget`, () => {
  assert.equal(sessionTestBudget(24, 1), 6, 'one session on 24 cores: CPUQuota=600%, so 6, not 24');
  assert.equal(sessionTestBudget(24, 9), 2, 'its share of the host still applies below the quota');
  assert.equal(sessionTestBudget(4, 1), 2, 'a quota of 200% at least');
});

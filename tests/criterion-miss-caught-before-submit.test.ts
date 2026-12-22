import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { completePreflight } from '../src/cli/complete.js';
import { listen } from './helpers/http-server.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-5073: the five 'criterion unmet' code-review refusals in the 6 h before filing
// (2026-12-06T05:54:47Z → 11:54:47Z; 5 of 7 review reworks):
// - GY-5056 AC-1: proof-producer and Lead sessions launch without launch.loginHome while other
//   launches take the refresh lease.
// - GY-5062 AC-1/AC-2: catalogHosts computes BUDGET_MS before ensureReady while the local shard
//   budget path was fixed.
// - GY-5053 AC-1: new unit:e2e-master-mission-line-pinned duplicates counts and never exercises
//   tests/master-mission-line.test.ts, so it passes on the base tip.
// - GY-5046 AC-1: trialAndPushRevert try/finally has no catch for mid-trial abort while the happy
//   path yields.
// - GY-5047 AC-1: Promise.race wraps step('architecture') from outside unlike sibling
//   tickWaitMs/writeWaitMs bounds inside the step.
// Shared Builder miss: claiming a criterion met after fixing only the primary path while a sibling
// caller, fallback, inverse/abort path, or the fixed test a new pin should exercise stays unmet.
// complete refuses a new bound *-pinned.test.ts that still passes on the base tip (GY-5053's shape),
// and review self states the sibling-path rule before complete.

const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const siblingOpening = 'Before complete, for each criterion make every sibling caller, fallback and inverse/abort path';
const stubEnv = (port: number) => ({
  ...process.env,
  MAINWORKS_URL: `http://127.0.0.1:${port}`,
  MAINWORKS_TOKEN: 'g'.repeat(40),
});

test('unit:criterion-miss-caught-before-submit — complete refuses a GY-5053-shaped pin that passes on the base tip, leaves the base tip unrefused, and accepts a pin that fails without the fix', async () => {
  // Base already has the production value fixed (value=2) while the named test still expects 1 —
  // GY-5053's shape: the module the bad pin reads is already correct on the base tip.
  const { root, git } = await gitRepo({
    label: 'criterion-miss-caught-before-submit',
    files: {
      'package.json': '{"type":"module"}\n',
      'src/feature.js': 'export const value = 2;\n',
      'tests/feature.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { value } from '../src/feature.js';",
        "test('unit:feature', () => { assert.equal(value, 1); });",
        '',
      ].join('\n'),
    },
  });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const baseTip = git('rev-parse', 'HEAD').trim();
  git('checkout', '-qb', 'mainworks/gy-5073-1');

  const work = {
    key: 'GY-5073',
    type: 'bug',
    criteria: [{ id: 'AC-1', text: 'Pin fails on the base tip', proofs: ['unit:feature-pinned'] }],
  };

  // Base tip: no new bound pin in range → the pin-on-base check is a no-op (unrefused). Criteria
  // that name a missing proof still refuse, so this call uses no criteria.
  await completePreflight(root, { key: 'GY-5073', type: 'bug', criteria: [] }, baseTip);

  // Bad head: fix the primary test, add a new bound pin that only asserts the already-correct
  // module value — passes when overlaid on the base tip.
  writeFileSync(
    join(root, 'tests/feature.test.ts'),
    [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { value } from '../src/feature.js';",
      "test('unit:feature', () => { assert.equal(value, 2); });",
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'tests/feature-pinned.test.ts'),
    [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { value } from '../src/feature.js';",
      "test('unit:feature-pinned', () => { assert.equal(value, 2); });",
      '',
    ].join('\n'),
  );
  git('add', 'tests/feature.test.ts', 'tests/feature-pinned.test.ts');
  git('commit', '-qm', [
    'GY-5073: bad pin',
    '',
    'AC-1 — met: value expectation fixed and pinned',
    'tests/feature.test.ts:4 — kept meaning: expected value tracks the fixed module',
  ].join('\n'));
  const badHead = git('rev-parse', 'HEAD').trim();

  await assert.rejects(completePreflight(root, work, badHead), (error: Error) => {
    assert.match(error.message, /feature-pinned\.test\.ts/);
    assert.match(error.message, /base tip/i);
    assert.match(error.message, /pass(?:es)? on the base/i);
    return true;
  });

  // Pin that exercises the fixed test fails on the base tip (old expected value) and is accepted.
  writeFileSync(
    join(root, 'tests/feature-pinned.test.ts'),
    [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "import { fileURLToPath } from 'node:url';",
      "test('unit:feature-pinned', () => {",
      "  const text = readFileSync(fileURLToPath(new URL('./feature.test.ts', import.meta.url)), 'utf8');",
      "  assert.match(text, /assert\\.equal\\(value, 2\\)/);",
      '});',
      '',
    ].join('\n'),
  );
  git('commit', '-qam', [
    'GY-5073: pin exercises the fixed test',
    '',
    'AC-1 — met: pin reads tests/feature.test.ts so it fails on base',
    'tests/feature.test.ts:4 — kept meaning: expected value tracks the fixed module',
  ].join('\n'));
  await completePreflight(root, work, git('rev-parse', 'HEAD').trim());
});

test('unit:criterion-miss-caught-before-submit — review self states the sibling-path rule once when the item has criteria', async t => {
  const { root: workRoot, head: base, git } = await gitRepo({
    label: 'criterion-miss-review-self',
    files: { 'README.md': 'base\n', 'src/feature.ts': 'base\n' },
  });
  git('update-ref', 'refs/remotes/origin/main', base);
  git('checkout', '-q', '-b', 'mainworks/gy-5073-1');
  mkdirSync(dirname(join(workRoot, 'src/feature.ts')), { recursive: true });
  writeFileSync(join(workRoot, 'src/feature.ts'), 'changed\n');
  git('add', '--', 'src/feature.ts');
  git('commit', '--no-gpg-sign', '-q', '-m', 'change');

  const { port } = await listen((request, response) => {
    const body = request.url === '/api/status' ? { baseBranch: 'main' }
      : request.url === '/api/work/GY-5073'
        ? { key: 'GY-5073', title: 'Close sibling miss', criteria: [{ id: 'AC-1', text: 'Siblings match', proofs: ['unit:criterion-miss-caught-before-submit'] }] }
        : {};
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(body));
  }, t);

  const child = spawn(process.execPath, [launcher, 'review', 'self', 'GY-5073'], {
    cwd: workRoot,
    env: stubEnv(port),
  });
  t.after(() => child.kill());
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    let out = '', err = '';
    child.stdout.on('data', chunk => out += chunk);
    child.stderr.on('data', chunk => err += chunk);
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: out, stderr: err }));
  });
  assert.equal(code, 0, `review self exits 0: ${stderr}`);
  const lessons = stdout.split('\n').filter(line => line.startsWith(siblingOpening));
  assert.equal(lessons.length, 1, `sibling lesson once:\n${stdout}`);
  assert.match(lessons[0]!, /sibling caller, fallback and inverse\/abort path/);
  assert.match(lessons[0]!, /-pinned\.test\.ts/);
  assert.match(lessons[0]!, /base tip/);
});

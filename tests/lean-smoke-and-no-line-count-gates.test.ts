import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCases } from '../src/e2e/case.js';
import { changedDeclarations, changedExports, dependencyMap, listTestFiles, selectAffected } from '../scripts/ci-tests.mjs';
import { git, gitRepo } from './helpers/git-repo.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const testsDir = join(root, 'tests');

const MAX_SMOKE_STEPS = 25;

/**
 * Detect hardcoded source/test file line-count budget assertions such as:
 *   const lines = readFileSync('src/...', 'utf8').split('\n').length ...
 *   assert.ok(lines <= 1038, ...)
 * or inline `source.split('\n').length ... <= N`.
 */
function findLineCountGates(source: string): string[] {
  const findings: string[] = [];
  const readsSourceFile = /readFile(?:Sync)?\([^)]*(?:\.\.\/(?:src|web|scripts)\/|['"](?:src|web|scripts)\/|['"][^'"]*\.test\.ts['"]|new URL\([^,]+,\s*(?:directory|import\.meta\.url)\))/.test(source);
  if (!readsSourceFile) return findings;

  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*\/\//.test(line)) continue;
    // Direct inline check: split('\n').length ... <= <digits>
    if (/\.split\(['"`]\\n['"`]\)\.length(?:\s*-\s*1)?\s*<=?\s*\d+/.test(line)) {
      findings.push(`L${i + 1}: ${line.trim()}`);
      continue;
    }
    // Variable check: assert.ok(lines <= <digits>, ...) when file computes lines via split('\n')
    if (/\bassert(?:\.ok)?\(\s*lines\s*<=?\s*\d+/.test(line) && /\.split\(['"`]\\n['"`]\)\.length/.test(source)) {
      findings.push(`L${i + 1}: ${line.trim()}`);
    }
  }
  return findings;
}

test('unit:lean-smoke-and-no-line-count-gates — no test in tests/ enforces a hardcoded source line-count budget (AC-1)', async () => {
  const entries = await readdir(testsDir, { recursive: true });
  const offenders: string[] = [];
  for (const rel of entries) {
    if (!rel.endsWith('.test.ts')) continue;
    if (rel === 'lean-smoke-and-no-line-count-gates.test.ts') continue;
    const source = await readFile(join(testsDir, rel), 'utf8');
    const hits = findLineCountGates(source);
    for (const hit of hits) offenders.push(`tests/${rel}:${hit}`);
  }
  assert.deepEqual(offenders, [], `Found brittle hardcoded line-count gate assertions:\n${offenders.join('\n')}`);

  // Behavioral, export, and prompt-digest assertions remain intact in the cleaned test files.
  const reviewerTest = await readFile(join(testsDir, 'reviewer-size.test.ts'), 'utf8');
  assert.match(reviewerTest, /assert\.deepEqual\(actualDigests, expectedDigests\)/, 'reviewer-size.test.ts keeps prompt-digest assertions');
  const plannerTest = await readFile(join(testsDir, 'planner-prompt-byte-identical.test.ts'), 'utf8');
  assert.match(plannerTest, /assert\.equal\(sha\(plannerPrompt\(input\)\), golden\[name\]/, 'planner-prompt-byte-identical.test.ts keeps prompt-digest assertions');
  const hostsTest = await readFile(join(testsDir, 'hosts-shrink.test.ts'), 'utf8');
  assert.match(hostsTest, /probeHost\('gy-compute@box:2222'/, 'hosts-shrink.test.ts keeps behavioral SSH command assertions');
  const remoteSessionTest = await readFile(join(testsDir, 'remote-session-hosts-helpers.test.ts'), 'utf8');
  assert.match(remoteSessionTest, /spawnSshSession/, 'remote-session-hosts-helpers.test.ts keeps delegation assertions');
  const actionQueueTest = await readFile(join(testsDir, 'action-queue.test.ts'), 'utf8');
  assert.match(actionQueueTest, /assert\.deepEqual\(modules,/, 'action-queue.test.ts keeps dispatch module split assertion');
});

test('unit:lean-smoke-and-no-line-count-gates — e2e/cases/smoke.json + e2e/cases/smoke.d/ stay at or under 25 core platform smoke steps with no inline line-count gates (AC-2)', async () => {
  const cases = await loadCases(root);
  const smoke = cases.find(entry => entry.definition.id === 'smoke');
  assert.ok(smoke, 'smoke case must load from e2e/cases/smoke.json and e2e/cases/smoke.d/');

  const steps = smoke.definition.steps;
  assert.ok(steps.length > 0, 'smoke must contain at least one step');
  assert.ok(
    steps.length <= MAX_SMOKE_STEPS,
    `e2e:smoke has ${steps.length} steps (smoke.json + smoke.d/); expected at most ${MAX_SMOKE_STEPS} core platform smoke steps`,
  );

  // Core served-candidate HTTP health steps must be present.
  const httpPaths = steps.filter(s => s.kind === 'http').map(s => s.path);
  assert.ok(httpPaths.includes('/healthz?ready&strict'), 'smoke must check GET /healthz?ready&strict');
  assert.ok(httpPaths.includes('/healthz'), 'smoke must check GET /healthz');

  // No smoke command step may embed an inline source/test line-count gate.
  const inlineGates = steps
    .filter((s): s is Extract<typeof s, { kind: 'command' }> => s.kind === 'command')
    .filter(s => /split\([^)]*(?:\\n|10)\)[^;]*\.length|lines\s*[<>]=?\s*\d+/.test(s.run))
    .map(s => s.name ?? s.run.slice(0, 80));
  assert.deepEqual(inlineGates, [], `smoke steps must not embed inline line-count gates:\n${inlineGates.join('\n')}`);
});

test('unit:lean-smoke-and-no-line-count-gates — an item trial that adds a new smoke step file selects this proof, so the cap is met before the step lands (AC-2)', async () => {
  // This proof reads e2e/cases/smoke.d/ only at run time through loadCases, which no selection can see for a step
  // file a change adds. It is a static rule (scripts/ci-tests.mjs), as the schema generation guard is (GY-4067).
  const proof = 'tests/lean-smoke-and-no-line-count-gates.test.ts';
  const { root: scratch, head: base } = await gitRepo({ label: 'lean-smoke-proof-selection', files: {
    'package.json': '{"type":"module"}\n',
    [proof]: '// the proof\n',
    'tests/unrelated.test.ts': '// unrelated test so affected mode stays narrow\n',
  } });
  const step = 'e2e/cases/smoke.d/GY-9998.json';
  mkdirSync(dirname(join(scratch, step)), { recursive: true });
  writeFileSync(join(scratch, step), JSON.stringify({ kind: 'command', name: 'a new smoke step', run: 'true', timeoutSeconds: 60 }) + '\n');
  git(scratch, 'add', '.');
  git(scratch, 'commit', '-qm', 'add a smoke step');

  const changed = [step], tests = listTestFiles(scratch), map = dependencyMap(scratch, tests);
  // What the merge writer's trial asks its selector: against the base tip, one hop from the changed file.
  const trial = selectAffected(changed, map, tests, changedDeclarations(changed, base, scratch), changedExports(changed, base, scratch));
  const release = selectAffected(changed, map, tests);
  for (const [name, selection] of [['item trial', trial], ['release check', release]] as const) {
    assert.equal(selection.mode, 'affected', selection.reason);
    assert.deepEqual(selection.files, [proof], `${name} selects ${selection.files.length} files for a new smoke step file; ${proof} must be the one`);
  }
});

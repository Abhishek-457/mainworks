import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';

// GY-5051: the post-verify sweep runs e2e:readme-short-contract on main; it failed once the owner's
// factory UI design (GY-4953) landed under docs/design/factory-ui/. Run the case's own command.
const root = new URL('..', import.meta.url);

test('unit:e2e-readme-short-contract-pinned — the readme-short-contract case command passes on this checkout, with the Factory UI design and review captures in docs/', () => {
  const testCase = JSON.parse(readFileSync(new URL('e2e/cases/readme-short-contract.json', root), 'utf8'));
  const [step] = testCase.steps;
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const run = spawnSync('sh', ['-c', step.run], { cwd: root, env, encoding: 'utf8', timeout: step.timeoutSeconds * 1000 });
  assert.equal(run.status, 0, `${step.run} exited ${run.status}:\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /ℹ fail 0/);
});

// GY-5718: the same sweep later failed on release 57f083cb with "README is short: 870 words". A README-only change ran no
// test: scripts/ci-tests.mjs took every document for prose no test executes, so the item's trial and the batch gate selected
// none of the README contract tests and only the post-verify sweep saw the over-budget page. A documentation change now runs
// the README pins, whose commands hold the case's 850-word budget, and no fixture test that merely names README.md.
test('unit:e2e-readme-short-contract-pinned — a change to README.md runs both README pins in a trial and the batch gate', () => {
  const pins = ['tests/e2e-readme-short-contract-pinned.test.ts', 'tests/readme-and-walkthrough-only-pinned.test.ts'];
  // The command a trial and the batch gate run, for a change to one README alone; the trial sets its base tip and one-hop mode.
  // #6007: the V3 landing page (README.md) and the V2 guide (README-v2.md) each select both pins.
  const selection = (readme: string, extra: Record<string, string>) => {
    const env = { ...process.env, ...extra };
    delete env.NODE_TEST_CONTEXT;
    return execFileSync(process.execPath, ['scripts/ci-tests.mjs', 'affected', readme], { cwd: root, env, encoding: 'utf8', timeout: 120_000 }).trim().split('\n');
  };
  for (const readme of ['README.md', 'README-v2.md']) for (const [name, extra] of [['the batch gate', {}], ['a trial', { MAINWORKS_SELECTION_BASE: 'HEAD', MAINWORKS_SELECTION_IMPORTERS: '1' }]] as const) {
    const [reason, ...files] = selection(readme, extra);
    assert.deepEqual(files, pins, `${name} runs the README pins for a change to ${readme}: ${reason}`);
  }
});

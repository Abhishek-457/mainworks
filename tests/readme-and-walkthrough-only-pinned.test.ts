import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// GY-5675: the full run failed readme-and-walkthrough-only with "README is short: 870 words" once the
// Map (GY-5431) and Feature Map (GY-5514) screenshots added their alt texts. Every README word budget
// (850 for the page, 846 word-neutral) passes again on this checkout, alongside the approved text and media.
// #6007: the V2 page lives in README-v2.md; the V3 landing test and the root link check run with them on every README change.
const root = new URL('..', import.meta.url);
const files = ['tests/readme-and-walkthrough-only.test.ts', 'tests/readme-landing.test.ts', 'tests/readme-landing-budget.test.ts', 'tests/docs-budget.test.ts',
  'tests/readme-is-the-approved-text.test.ts', 'tests/readme-media-exist-and-fit.test.ts', 'tests/readme-software-factory-search-terms.test.ts',
  'tests/readme-v3-landing.test.ts', 'tests/docs-links-resolve.test.ts'];

test('unit:readme-and-walkthrough-only-pinned — the README fits its 850- and 846-word budgets with every image, section and approved line kept', () => {
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, `README tests exited ${run.status}:\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /ℹ fail 0/);
});

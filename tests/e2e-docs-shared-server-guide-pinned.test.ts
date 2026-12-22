import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('unit:e2e-docs-shared-server-guide-pinned — the diagnostic accepts the required Factory UI handoff with the docs contracts intact', { timeout: 240_000 }, async () => {
  const root = new URL('..', import.meta.url);
  const scenario = JSON.parse(readFileSync(new URL('e2e/cases/docs-shared-server-guide.json', root), 'utf8'));
  for (const step of scenario.steps) {
    assert.equal(step.kind, 'command');
    const run = spawnSync('bash', ['-c', step.run], { cwd: root, encoding: 'utf8', timeout: step.timeoutSeconds * 1000 });
    assert.equal(run.status, 0, `${step.name}\n${run.stdout}\n${run.stderr}`);
  }
  // Exercise the exact-file guard with a private index; never stage changes in the checkout.
  const { NODE_TEST_CONTEXT: _context, ...inherited } = process.env;
  const env = { ...inherited, GIT_INDEX_FILE: join(await temporaryDirectory('docs-contract-index'), 'index') };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
  git('read-tree', 'HEAD');
  const unexpected = 'docs/design/factory-ui/unexpected.md';
  git('update-index', '--add', '--cacheinfo', `100644,${git('rev-parse', 'HEAD:README.md')},${unexpected}`);
  const contract = () => spawnSync(process.execPath, ['--import', 'tsx', '--test', 'tests/readme-and-walkthrough-only.test.ts'], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
  const rejected = contract();
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  assert.match(rejected.stdout + rejected.stderr, /unexpected\.md/);
  git('update-index', '--force-remove', unexpected);
  const restored = contract();
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
});

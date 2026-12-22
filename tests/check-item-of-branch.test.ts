import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCommand } from '../src/cli/check.js';
import { legacyName } from '../bin/legacy-names.mjs';
import { gitRepo } from './helpers/git-repo.js';

// GY-5025: `mainworks check` with no item named takes the item of its branch. An item in flight across the
// rename still has its branch under the former name, so that names the item as well as the current one.
test('unit:check-item-of-branch — check with no item named takes it from a branch under the current or the former name, and names the branch that names none', async () => {
  const { root, git } = await gitRepo({ label: 'check-item-of-branch', files: { 'a.txt': 'one\n' } });
  const asked: string[] = [];
  const api = async (path: string) => { asked.push(path); throw Object.assign(new Error('stop here'), { status: 404 }); };
  const run = (repositoryRoot: string) => checkCommand.run({ id: 'unit:fixture', args: [], repositoryRoot: () => repositoryRoot, api } as never, undefined as never).then(() => null, (error: Error) => error.message);
  for (const branch of ['mainworks/gy-7-3', `${legacyName}/gy-7-2`]) {
    git('checkout', '-qb', branch);
    assert.match(String(await run(root)), /Unknown work item GY-7/, `${branch} names GY-7`);
    assert.deepEqual(asked.splice(0), ['work/GY-7']);
  }
  git('checkout', '-qb', 'feature/elsewhere');
  assert.match(String(await run(root)), /Name the item: mainworks check NAME GY-N \(branch feature\/elsewhere names none\)/);
  assert.deepEqual(asked, [], 'no item is asked for');
});

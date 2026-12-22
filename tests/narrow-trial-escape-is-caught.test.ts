import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { changedDeclarations, changedExports, dependencyMap, listTestFiles, repositoryRoot, selectAffected } from '../scripts/ci-tests.mjs';
import { bootstrapGate, runDiagnostics, runGate } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-3750: an item's trial of a body-only change runs only the tests importing what it reaches, so
// a test reaching it through another module can escape the trial. The batch gate's verdict runs no
// test file; the post-verify sweep runs the batch's affected selection on the verified commit, finds
// that test failing and files it, reverting nothing.

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } as NodeJS.ProcessEnv;
const item = (key: string, proofs: string[]): Work => ({ id: `work-${key}`, key, title: `${key} change`, description: `${key} change`, type: 'feature', priority: 2, criteria: [{ id: 'AC-1', text: `${key} works`, proofs }], mergeLedger: null }) as unknown as Work;

test('e2e:narrow-trial-escape-is-caught — a body-only change whose trial selection misses a failing test lands; the release check verifies, and its post-verify sweep finds the test and files it', async () => {
  const base = await temporaryDirectory('narrow-escape');
  const pusher = join(base, 'pusher'), coordinator = join(base, 'coordinator');
  const write = async (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) { await mkdir(join(pusher, name, '..'), { recursive: true }); await writeFile(join(pusher, name), text); }
    git(pusher, 'add', '.');
  };
  const { origin, head: verified } = await gitRepo({ root: pusher, origin: true, files: {
    'package.json': '{ "type": "module" }\n',
    'mainworks.json': JSON.stringify({ gate: { core: ['smoke'] } }),
    'e2e/cases/smoke.json': '{}', 'e2e/cases/case-1.json': '{}', 'e2e/cases/case-2.json': '{}',
    'src/core.ts': 'export function inner(n: number) { return n + 1; }\n',
    'src/outer.ts': "import { inner } from './core.ts';\nexport function outer() { return inner(10); }\n",
    'tests/inner.test.ts': "import assert from 'node:assert/strict';\nimport { inner } from '../src/core.ts';\nassert.equal(inner(1), 2);\n",
    'tests/outer.test.ts': "import assert from 'node:assert/strict';\nimport { outer } from '../src/outer.ts';\nassert.equal(outer(), 11);\n",
  } });

  // GY-1 edits only inner's body: inner(1) still passes, outer() no longer does.
  git(pusher, 'checkout', '-q', '-b', 'item-1');
  await write({ 'src/core.ts': 'export function inner(n: number) { return n > 5 ? n + 2 : n + 1; }\n' });
  git(pusher, 'commit', '-q', '-m', 'change 1');
  const tests = listTestFiles(pusher), map = dependencyMap(pusher, tests), changed = ['src/core.ts'];
  const trial = selectAffected(changed, map, tests, changedDeclarations(changed, verified, pusher), changedExports(changed, verified, pusher));
  assert.deepEqual(trial.files, ['tests/inner.test.ts'], "the item's trial runs only the importer of inner");
  assert.match(trial.reason, /^selected 1 of 2 reachable: /);
  git(pusher, 'checkout', '-q', 'main');
  git(pusher, 'merge', '-q', '--no-ff', '-m', 'Merge GY-1: change 1', 'item-1');
  // GY-2 lands beside it and is innocent.
  git(pusher, 'checkout', '-q', '-b', 'item-2');
  await write({ 'docs/note.md': 'note\n' });
  git(pusher, 'commit', '-q', '-m', 'change 2');
  git(pusher, 'checkout', '-q', 'main');
  git(pusher, 'merge', '-q', '--no-ff', '-m', 'Merge GY-2: change 2', 'item-2');
  const tip = git(pusher, 'rev-parse', 'HEAD');
  git(pusher, 'push', '-q', 'origin', 'HEAD:main');
  git(base, 'clone', '-q', origin, coordinator);

  // The release check's trial: the selection the gate makes today (no importer narrowing), each selected test really run on the commit.
  const ran: { commit: string; files: string[] }[] = [];
  let checkouts = 0;
  const reads = mergeWriterReadsFixture({ fetch: async () => { git(coordinator, 'fetch', '-q', 'origin', 'main'); return git(coordinator, 'rev-parse', 'origin/main'); },
    git: async (args, extra) => execFileSync('git', ['-C', coordinator, ...args], { encoding: 'utf8', env: { ...env, ...extra } }),
    merge: async () => { throw new Error('unused'); },
    trial: async (commit, files, trialItem, baseTip) => {
      const checkout = join(base, `checkout-${checkouts++}`);
      git(coordinator, 'worktree', 'add', '-q', '--detach', checkout, commit);
      await symlink(join(repositoryRoot, 'node_modules'), join(checkout, 'node_modules'));
      const all = listTestFiles(checkout), selection = selectAffected([...files], dependencyMap(checkout, all), all, baseTip ? changedDeclarations([...files], baseTip, checkout, commit) : undefined);
      ran.push({ commit, files: selection.files });
      const failed = selection.files.filter(file => spawnSync(process.execPath, ['--import', 'tsx', file], { cwd: checkout, stdio: 'ignore' }).status !== 0);
      const proofs = trialItem.criteria.flatMap(criterion => criterion.proofs);
      return mergeTrialRunFixture({ tests: { passed: selection.files.length - failed.length, failed, files: selection.files.length }, files: selection.files, e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as MergeTrialRun);
    },
    push: async (sha, baseTip) => { git(coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${sha}:main`); return 'pushed'; },
    holds: async () => true,
    createWork: async () => ({ key: 'GY-100' }),
  });
  const ports = batchGatePorts({ ...reads, git: reads.git! }, [item('GY-1', ['e2e:case-1']), item('GY-2', ['e2e:case-2'])], () => verified);
  const record = { ...bootstrapGate('owner/project', verified), diagnosticsAt: new Date().toISOString() };
  const outcome = await runGate(ports, record);
  assert.equal(outcome.outcome, 'verified', JSON.stringify(outcome));
  assert.equal(record.verified, tip);

  const failed = await runDiagnostics(ports, record);
  assert.ok(ran.some(entry => entry.commit === tip && entry.files.includes('tests/outer.test.ts')), 'the sweep runs the test the trial skipped');
  assert.deepEqual(failed, ['test:tests/outer.test.ts'], 'and finds it failing');
  assert.ok('diagnostic:test:tests/outer.test.ts' in (record.filed ?? {}), 'the failure is filed');
  assert.equal(git(coordinator, 'rev-parse', 'origin/main'), tip, 'nothing is reverted');
});

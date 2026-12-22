import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runPlanner } from '../src/master/planner.js';
import { createSchema } from '../src/model-boundary/work.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'integration:planner-sweep-dependencies';

const ledgersBase = [
  "import { advisoryLocks } from '../src/store/locks.js';",
  "import type { DispatchEffects } from '../src/dispatch/effects.js';",
  "import type { DaemonEffects } from '../src/daemon/effects.js';",
  '',
  'export const fixture = { dispatch: null as DispatchEffects | null, daemon: null as DaemonEffects | null };',
  '',
].join('\n');

const ledgersDaemonSweep = [
  "import { advisoryLocks } from '../src/store/locks.js';",
  "import type { DispatchEffects } from '../src/dispatch/effects.js';",
  "import { loopEffects } from './helpers/loop-fixture.js';",
  '',
  'export const fixture = { dispatch: null as DispatchEffects | null, daemon: loopEffects() };',
  '',
].join('\n');

const ledgersDispatchSweep = [
  "import { advisoryLocks } from '../src/store/locks.js';",
  "import { dispatchEffectsFixture } from './helpers/dispatch-fixture.js';",
  "import type { DaemonEffects } from '../src/daemon/effects.js';",
  '',
  'export const fixture = { dispatch: dispatchEffectsFixture(), daemon: null as DaemonEffects | null };',
  '',
].join('\n');

async function fileWithPlanner(root: string, openTitles: string[], drafts: Record<string, unknown>[]) {
  const config = loopConfig({
    url: 'https://mainworks.example',
    repository: 'owner/sweep-order',
    credentialFile: join(root, 'coordinator.token'),
    cliPath: '/bin/mainworks',
    hostId: 'planner-host',
    masterAgentName: 'master',
    githubAppId: undefined,
  });
  const created: Record<string, unknown>[] = [];
  let nextKey = 5001;
  const outcome = await runPlanner(root, config, { brief: '## Current bets\n- Bet 5: Remove duplicated test fixtures.', openTitles, freeSlots: 4 }, {
    flow: async () => null,
    workSnapshot: async () => ({ work: [], now: new Date().toISOString() }),
    growingSourceFiles: () => [],
    select: async () => ({
      account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
      health: null,
      skipped: [],
      release: async () => true,
    }),
    headless: async () => JSON.stringify(drafts),
    createWork: async payload => {
      // Every filed payload must satisfy the real control-plane create schema.
      createSchema.extend({ reason: createSchema.shape.title.optional() }).parse(payload);
      created.push(payload);
      return { key: `GY-${nextKey++}` };
    },
  });
  return { outcome, created };
}

test(`${proof} — overlapping test-file sweeps conflict on two branches from one base, and runPlanner orders later overlapping sweeps via dependencies`, async () => {
  const dir = await temporaryDirectory('planner-sweep-dependencies');
  const repo = join(dir, 'repo');
  await gitRepo({ root: repo, files: { 'tests/ledgers-in-postgres.test.ts': ledgersBase } });

  // 1. Reproduce the top conflict (GY-4605 vs GY-4606): two overlapping sweeps from one base edit adjacent import lines.
  git(repo, 'checkout', '-q', '-b', 'sweep-daemon-h-o', 'main');
  writeFileSync(join(repo, 'tests/ledgers-in-postgres.test.ts'), ledgersDaemonSweep);
  git(repo, 'commit', '-q', '-am', 'h-* through o-* DaemonEffects sweep');

  git(repo, 'checkout', '-q', '-b', 'sweep-dispatch-all', 'main');
  writeFileSync(join(repo, 'tests/ledgers-in-postgres.test.ts'), ledgersDispatchSweep);
  git(repo, 'commit', '-q', '-am', '33 test files DispatchEffects sweep');

  const conflict = spawnSync('git', ['-C', repo, 'merge-tree', '--write-tree', '--name-only', 'sweep-daemon-h-o', 'sweep-dispatch-all'], { encoding: 'utf8' });
  assert.notEqual(conflict.status, 0, 'two overlapping test-file sweeps from one base conflict in git merge-tree');
  assert.match(conflict.stdout, /tests\/ledgers-in-postgres\.test\.ts/, 'conflict names the shared test file');

  // 2. Same-pass overlapping sweeps (GY-4605 + GY-4606): the later sweep must depend on the earlier filed sweep.
  const samePass = await fileWithPlanner(repo, [], [
    {
      title: 'Migrate the 29 h-* through o-* test files still constructing DaemonEffects inline onto loopEffects in tests/helpers/loop-fixture.ts (Bet 5)',
      why: 'Removes duplicated inline DaemonEffects stubs.',
      simplest: 'Replace each inline DaemonEffects stub in tests/[h-o]*.test.ts with loopEffects.',
      type: 'chore',
      priority: 2,
    },
    {
      title: 'Migrate the 33 test files still constructing DispatchEffects inline onto dispatchEffectsFixture in tests/helpers/dispatch-fixture.ts (Bet 5)',
      why: 'Removes duplicated inline DispatchEffects literals.',
      simplest: 'Replace each inline DispatchEffects literal with dispatchEffectsFixture.',
      type: 'chore',
      priority: 2,
    },
  ]);
  assert.equal(samePass.created.length, 2);
  assert.equal(samePass.created[0]!.dependencies, undefined, 'first sweep has no prior overlapping sweep');
  assert.deepEqual(
    samePass.created[1]!.dependencies,
    ['GY-5001'],
    'second overlapping sweep in the same pass depends on the first sweep so they never run from the same base',
  );

  // 3. Cross-pass overlapping sweeps against open items (GY-4605 open -> GY-4611 a-*..m-* and GY-4614 all test files).
  const crossPass = await fileWithPlanner(
    repo,
    ['GY-4605: Migrate the 29 h-* through o-* test files still constructing DaemonEffects inline onto loopEffects in tests/helpers/loop-fixture.ts (Bet 5)'],
    [
      {
        title: 'Extract a shared mergeWriterReadsFixture helper and migrate the 28 a-* through m-* test files constructing MergeWriterReads inline (Bet 5)',
        why: 'Removes duplicated MergeWriterReads literals.',
        simplest: 'Add mergeWriterReadsFixture and migrate tests/[a-m]*.test.ts.',
        type: 'chore',
        priority: 2,
      },
      {
        title: 'Extract a shared gatePortsFixture helper in tests/helpers/gate-world.ts and migrate the 17 test files constructing GatePorts inline (Bet 5)',
        why: 'Removes duplicated GatePorts literals.',
        simplest: 'Add gatePortsFixture and migrate the 17 test files.',
        type: 'chore',
        priority: 2,
      },
    ],
  );
  assert.equal(crossPass.created.length, 2);
  assert.deepEqual(crossPass.created[0]!.dependencies, ['GY-4605'], 'a-*..m-* sweep depends on open h-*..o-* sweep');
  assert.deepEqual(crossPass.created[1]!.dependencies, ['GY-4605', 'GY-5001'], 'broad test-file sweep depends on both open and earlier same-pass overlapping sweeps');

  // 4. Inverse: disjoint letter ranges and single-file items are not falsely serialized.
  const disjoint = await fileWithPlanner(
    repo,
    ['GY-4604: Migrate the 26 a-* through f-* test files still constructing DaemonEffects inline onto loopEffects (Bet 5)'],
    [
      {
        title: 'Migrate the 29 h-* through o-* test files still constructing DaemonEffects inline onto loopEffects (Bet 5)',
        why: 'Removes duplicated DaemonEffects stubs in h-*..o-*.',
        simplest: 'Replace inline DaemonEffects stubs in tests/[h-o]*.test.ts with loopEffects.',
        type: 'chore',
        priority: 2,
      },
      {
        title: 'Cut tests/hard-math-repair.test.ts from 27.3 s median to under 9 s in trials (Bet 4)',
        why: 'Shortens the trial critical path.',
        simplest: 'Reuse the migrated database across subtests in tests/hard-math-repair.test.ts.',
        type: 'chore',
        priority: 2,
      },
    ],
  );
  assert.equal(disjoint.created.length, 2);
  assert.equal(disjoint.created[0]!.dependencies, undefined, 'disjoint h-*..o-* sweep does not depend on a-*..f-* sweep');
  assert.equal(disjoint.created[1]!.dependencies, undefined, 'single-file test-speed item does not depend on open sweep');
});

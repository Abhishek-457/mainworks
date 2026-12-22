import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { reachedReleaseCases, runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { writeMachines } from '../src/master/verification-slots.js';
import type { MergeTrialInput, MergeTrialRun } from '../src/merge-writer/executor.js';

// GY-5609 AC-2: a Builder trial check runs, beside the item's own cases, the release check's core cases its head
// reaches: a core case with a command step naming a changed file, or a test file that reads or imports one.

const step = (name: string, run: string) => ({ kind: 'command', name, run, timeoutSeconds: 30 });
const caseOf = (id: string, steps: unknown[]) => JSON.stringify({ id, title: id, tags: ['api'], target: 'any', required: true, steps });

async function repository() {
  const repo = await gitRepo({ root: join(await temporaryDirectory('reached-release-cases', process.cwd()), 'repo'), origin: true, files: {
    'mainworks.json': JSON.stringify({ gate: { core: ['journey', 'quiet'] } }),
    'design/map/reference.html': '<html>reference</html>\n',
    'src/lib.ts': 'export const one = 1;\n',
    'docs/notes.md': '# Notes\n',
    'tests/map.test.ts': "import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../design/map/reference.html', import.meta.url));\n",
    'tests/lib.test.ts': "import { one } from '../src/lib.js';\nvoid one;\n",
    'tests/other.test.ts': '// reads nothing\n',
    'tests/helpers/store.ts': 'export const store = 1;\n',
    'tests/helper.test.ts': "import { store } from './helpers/store.js';\nvoid store;\n",
    // The core case's own steps name only lib's test; its `.d/` step, as create-work-item's do, runs the map test.
    'e2e/cases/journey.json': caseOf('journey', [step('lib', 'node --test tests/lib.test.ts')]),
    'e2e/cases/journey.d/map.json': JSON.stringify(step('map', 'test ! -e tests/map.test.ts || node --test tests/map.test.ts')),
    'e2e/cases/quiet.json': caseOf('quiet', [step('other', 'node --test tests/other.test.ts'), step('helper', 'node --test tests/helper.test.ts')]),
    // Not a core case: never added, whatever it reaches.
    'e2e/cases/side.json': caseOf('side', [step('map', 'node --test tests/map.test.ts')]),
  } });
  const change = (files: Record<string, string>) => {
    git(repo.root, 'checkout', '-q', '-B', `change-${Object.keys(files).join('-').replaceAll('/', '_')}`, 'main');
    for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(repo.root, name)), { recursive: true }); writeFileSync(join(repo.root, name), text); }
    git(repo.root, 'add', '-A'); git(repo.root, 'commit', '-qm', 'change');
    return git(repo.root, 'rev-parse', 'HEAD');
  };
  return { ...repo, change };
}

test('unit:builder-check-selects-reached-release-cases — a head changing a file a core case\'s step reads runs that case in its trial check; a head changing only an unrelated doc does not', { timeout: 120_000 }, async () => {
  const repo = await repository();
  const slots = await temporaryDirectory('reached-release-slots', process.cwd());
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: 'gy-compute@build-a', away: false, cores: 6, busy: 0, celsius: 40 }]);
  // The trial on the build machine is a stub: it records what it was asked to run.
  const placed: MergeTrialInput[] = [];
  const trial = async (input: MergeTrialInput) => { placed.push(input); return { build: 'pass', tests: { failed: [] }, e2e: [], logTail: '' } as unknown as MergeTrialRun; };
  const check = async (head: string) => {
    placed.length = 0;
    const result = await runBuilderTrial({ root: repo.root, base: slots, baseBranch: 'main', head, slots, pollMs: 20, trial,
      work: { key: 'GY-1', criteria: [{ id: 'AC-1', text: 'Own case', proofs: ['e2e:own'] }] } });
    assert.equal(result.passed, true);
    return [...placed[0]!.e2eProofs!];
  };

  // The reference file the core case's drop-in step's test reads: that case runs, beside the item's own.
  assert.deepEqual(await check(repo.change({ 'design/map/reference.html': '<html>edited</html>\n' })), ['e2e:own', 'e2e:journey']);
  // A source file a step's test imports reaches the case too.
  assert.deepEqual(await check(repo.change({ 'src/lib.ts': 'export const one = 2;\n' })), ['e2e:own', 'e2e:journey']);
  // A helper a step's test imports by a relative specifier reaches the case.
  assert.deepEqual(await check(repo.change({ 'tests/helpers/store.ts': 'export const store = 2;\n' })), ['e2e:own', 'e2e:quiet']);
  // A doc no step reads adds no release case.
  assert.deepEqual(await check(repo.change({ 'docs/notes.md': '# Notes, edited\n' })), ['e2e:own']);
});

test('unit:builder-check-selects-reached-release-cases — on this repository, design/map/reference.html reaches knowledge-and-guides and an unrelated doc reaches no release case', async () => {
  const root = process.cwd(), head = git(root, 'rev-parse', 'HEAD');
  assert.deepEqual(await reachedReleaseCases(root, head, ['design/map/reference.html']), ['knowledge-and-guides']);
  assert.deepEqual(await reachedReleaseCases(root, head, ['docs/no-such-notes.md']), []);
});

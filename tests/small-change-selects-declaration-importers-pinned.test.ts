import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { declarationTrialGit } from './helpers/declaration-trial-git.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { oldRepositoryConfigName } from '../bin/legacy-names.mjs';

// GY-5310: GY-5075 made the trial look for mainworks.json before the former declaration's name. The declaration-importers
// trial tests' fake git answered `cat-file -e` for every path, so the trial read a mainworks.json the
// checkout never held and failed with ENOENT. The fake now answers from the checkout it wrote.
// GY-5669: the rename swapped this assertion's names, so it expected the former name probed and absent; the trial
// stops at the mainworks.json it finds first and never asks for the former name.
test('unit:small-change-selects-declaration-importers-pinned — the trial reads the mainworks.json its checkout holds and never looks for the former name', async () => {
  const { runMergeTrial } = await import('../src/merge-writer/executor.js');
  const fakeGit = declarationTrialGit();
  const base = await temporaryDirectory('declaration-importers-pinned');
  const probes: Record<string, boolean> = {};
  let selectionEnv: Record<string, string | undefined> = {}, listed: string[] = [];
  const run = async (command: string, args: string[], options?: { env?: Record<string, string | undefined> }) => {
    const probe = args.indexOf('cat-file');
    try { await fakeGit(command, args); } catch (error) { if (probe >= 0) probes[args[probe + 2]!.split(':')[1]!] = false; throw error; }
    if (probe >= 0 && args[probe + 1] === '-e') probes[args[probe + 2]!.split(':')[1]!] = true;
    if (command === 'node' && args[0]?.endsWith('scripts/ci-tests.mjs')) { selectionEnv = options?.env ?? {}; return 'affected: selected 1 of 7 reachable: the change is confined to function bodies or non-exported code of 1 file(s)\ntests/widen.test.ts\n'; }
    if (command === 'node' && args.includes('tests/helpers/run-tests.ts')) {
      const group = (await readFile(args[args.indexOf('--files-from') + 1]!, 'utf8')).split('\n').filter(Boolean);
      listed.push(...group);
      return ['TAP version 13', ...group.map((file, at) => `ok ${at + 1} - ${file}`), `1..${group.length}`, ''].join('\n');
    }
    return '';
  };
  const outcome = await runMergeTrial({ root: base, base, mergeSha: 'a'.repeat(40), baseTip: 'b'.repeat(40), changedFiles: ['src/common.ts'], proofs: ['unit:widen-proof'], proofFiles: ['tests/proof.test.ts'], timeoutMs: 60_000, key: 'GY-1', temporaryRoots: [await temporaryDirectory('declaration-importers-pinned-tmp')], checkoutRoots: [], run: run as never, remove: async () => {}, cores: 2 });
  assert.deepEqual([probes['mainworks.json'], probes[oldRepositoryConfigName]], [true, undefined], 'the trial finds mainworks.json first and never probes the former name');
  assert.equal(selectionEnv.MAINWORKS_SELECTION_IMPORTERS, '1', "the declaration the checkout holds named the selection that ran");
  assert.deepEqual(listed.sort(), ['tests/proof.test.ts', 'tests/widen.test.ts']);
  assert.notEqual((outcome as { status?: string }).status, 'fail', JSON.stringify(outcome).slice(0, 400));
});

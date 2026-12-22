import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate } from '../src/batch-gate.js';
import { scopeOf } from '../src/merge-writer/base-failure-hold.js';
import { baseStillFails, type ServeLanding } from '../src/merge-writer/serve-revert.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { gatePortsFixture, gateRecord } from './helpers/gate-world.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5583: a failing test check whose dependency map links exactly one landing of the batch reverts that landing without
// bisecting; with several or none it bisects as before. A failing e2e case bisects only over the landings touching web/ or
// browser-tests/ when any do. A culprit no run showed — the map's landing, or the last of a narrowed list — is dropped when
// its revert trial still fails, never reverted with the culprit the bisect over every landing finds next.

const sha = (n: number) => `${n}`.repeat(40).slice(0, 40);
const verified = sha(1);
const landing = (n: number): ServeLanding => ({
  sha: sha(n), before: sha(n - 1), subject: `Merge GY-${n}`,
  item: workFixture({ id: `work-${n}`, key: `GY-${n}`, title: `GY-${n}`, description: `GY-${n}`, criteria: [{ id: 'AC-1', text: 'works', proofs: [] }], mergeLedger: null }),
});

/**
 * A batch of landings 2..5 changing `changes[n]`, where `check` fails on every commit from landing `culprit` on. Each revert
 * is trialled on sha(9), which fails like any later commit unless `fixed` says the landings it takes out repair the check.
 */
async function gate(check: string, changes: Record<number, string[]>, culprit: number, scope: string[] = [], fixed: (keys: string[]) => boolean = () => true) {
  const batch = [2, 3, 4, 5].map(landing), tip = sha(5), ran: string[] = [], reverted: string[] = [];
  const ports = gatePortsFixture({
    fetch: async () => tip,
    landings: async () => batch,
    files: async (from, to) => from === verified && to === tip ? Object.values(changes).flat() : changes[Number(to[0])] ?? [],
    catalog: async () => ['page'], core: async () => check.startsWith('e2e:') ? ['page'] : [],
    testScope: async (commit, file) => { assert.equal(commit, tip); return new Set([file, ...scope]); },
    run: async (commit, checks) => {
      if (commit !== tip && commit !== verified) ran.push(commit);
      return Number(commit[0]) >= culprit && commit !== verified ? [check].filter(entry => checks.includes(entry) || checks.includes('build')) : [];
    },
    revert: async (target, _tip, _check, prior = []) => {
      const keys = [...prior, target].map(entry => entry.item.key);
      reverted.push(keys.join('+'));
      return fixed(keys) ? { revertSha: sha(9) } : { retry: baseStillFails, revertSha: sha(9) };
    },
    file: async () => ({ item: null }),
  });
  const outcome = await runGate(ports, gateRecord(verified));
  return { outcome, ran: ran.map(commit => `GY-${commit[0]}`), reverted };
}

test('unit:gate-names-culprit-from-dependency-map — one mapped landing is reverted without bisecting; several or none bisect; e2e bisects over web/ landings', async () => {
  const failing = 'test:tests/widget.test.ts';
  const one = await gate(failing, { 2: ['docs/a.md'], 3: ['src/widget.ts'], 4: ['src/other.ts'], 5: ['README.md'] }, 3, ['src/widget.ts']);
  assert.deepEqual(one.reverted, ['GY-3'], 'the one landing changing a file the test reaches is reverted');
  assert.deepEqual(one.ran, [], 'no prefix of the batch runs: the map named the culprit');
  assert.equal(one.outcome.outcome, 'reverted');

  const several = await gate(failing, { 2: ['src/widget.ts'], 3: ['src/widget.ts'], 4: ['src/other.ts'], 5: ['README.md'] }, 3, ['src/widget.ts']);
  assert.deepEqual(several.reverted, ['GY-3'], 'two mapped landings: the bisect names the culprit');
  assert.ok(several.ran.length > 0, 'two mapped landings bisect as before');

  const none = await gate(failing, { 2: ['a.md'], 3: ['b.md'], 4: ['c.md'], 5: ['d.md'] }, 4, ['src/widget.ts']);
  assert.deepEqual(none.reverted, ['GY-4'], 'no mapped landing: the bisect names the culprit');
  assert.ok(none.ran.length > 0, 'no mapped landing bisects as before');

  const e2e = await gate('e2e:page', { 2: ['web/a.ts'], 3: ['src/a.ts'], 4: ['browser-tests/b.ts'], 5: ['src/b.ts'] }, 4);
  assert.deepEqual(e2e.reverted, ['GY-4'], 'the e2e culprit is the web landing whose prefix fails');
  assert.deepEqual(e2e.ran, ['GY-2'], 'the e2e bisect runs only prefixes of landings touching web/ or browser-tests/');

  const e2eNone = await gate('e2e:page', { 2: ['src/a.ts'], 3: ['src/b.ts'], 4: ['src/c.ts'], 5: ['src/d.ts'] }, 3);
  assert.deepEqual(e2eNone.reverted, ['GY-3'], 'no web landing: the e2e bisect names the culprit over every landing');
  assert.deepEqual(e2eNone.ran.sort(), ['GY-2', 'GY-3'], 'no web landing: every landing is a candidate');
});

test('unit:gate-names-culprit-from-dependency-map — a culprit no run showed, whose revert trial still fails the check, is dropped: the bisect over every landing finds the culprit, which is reverted alone', async () => {
  const only = (key: string) => (keys: string[]) => keys.includes(key);
  // e2e: the culprit is a src/ change after the last web landing, so the narrowed bisect names the web landing without a run.
  const single = await gate('e2e:page', { 2: ['web/a.ts'], 3: ['src/a.ts'] }, 3, [], only('GY-3'));
  assert.deepEqual(single.reverted, ['GY-2', 'GY-3'], 'the web landing is tried alone and dropped; the culprit is reverted alone');
  assert.equal(single.outcome.outcome === 'reverted' && single.outcome.culprit, 'GY-3', 'the outcome names the culprit alone');
  assert.deepEqual([...single.ran].sort(), ['GY-2', 'GY-3'], 'after the drop the bisect runs over every landing of the batch');
  // Several web landings: the last of them is named by elimination, without a run of its own.
  const last = await gate('e2e:page', { 2: ['web/a.ts'], 3: ['src/a.ts'], 4: ['web/b.ts'] }, 3, [], only('GY-3'));
  assert.deepEqual(last.reverted, ['GY-4', 'GY-3'], 'the last web landing is tried alone and dropped; the culprit is reverted alone');
  assert.equal(last.outcome.outcome === 'reverted' && last.outcome.culprit, 'GY-3', 'the outcome names the culprit alone');

  // A run fails at the first web landing, yet the culprit is a src/ change before it that never ran: still a guess.
  const shown = await gate('e2e:page', { 2: ['src/a.ts'], 3: ['web/a.ts'], 4: ['web/b.ts'] }, 2, [], only('GY-2'));
  assert.deepEqual(shown.reverted, ['GY-3', 'GY-2'], 'the web landing a run failed at is dropped; the earlier culprit is reverted alone');
  assert.equal(shown.outcome.outcome === 'reverted' && shown.outcome.culprit, 'GY-2', 'the outcome names the culprit alone');
  // The map's landing is innocent: the culprit changed a fixture the map does not follow.
  const mapped = await gate('test:tests/widget.test.ts', { 2: ['docs/a.md'], 3: ['src/widget.ts'], 4: ['fixtures/seed.json'], 5: ['README.md'] }, 4, ['src/widget.ts'], only('GY-4'));
  assert.deepEqual(mapped.reverted, ['GY-3', 'GY-4'], 'the mapped landing is tried alone and dropped; the culprit is reverted alone');
  assert.equal(mapped.outcome.outcome === 'reverted' && mapped.outcome.culprit, 'GY-4', 'the outcome names the culprit alone');
  assert.deepEqual(mapped.ran, ['GY-3', 'GY-4'], 'after the drop the bisect runs over every landing of the batch');

  // The web landing is one of two culprits: the bisect over every landing shows it, and both are reverted together.
  const both = await gate('e2e:page', { 2: ['web/a.ts'], 3: ['src/a.ts'] }, 2, [], keys => keys.includes('GY-2') && keys.includes('GY-3'));
  assert.equal(both.reverted.at(-1), 'GY-2+GY-3', `both culprits are reverted together: ${JSON.stringify(both.reverted)}`);
  assert.equal(both.outcome.outcome === 'reverted' && both.outcome.culprit, 'GY-2, GY-3', 'the outcome names both');
});

test('unit:gate-names-culprit-from-dependency-map — the gate\'s scope port follows a test\'s imports at a commit, as the trial\'s selection does', async () => {
  const { root, head } = await gitRepo({ files: {
    'tests/widget.test.ts': "import { widget } from '../src/widget.js';\nwidget();\n",
    'src/widget.ts': "import { part } from './part.js';\nexport const widget = () => part;\n",
    'src/part.ts': 'export const part = 1;\n',
    'src/other.ts': 'export const other = 2;\n',
  } });
  const scope = await scopeOf(async args => git(root, ...args), head, ['tests/widget.test.ts']);
  assert.deepEqual([...scope].sort(), ['src/part.ts', 'src/widget.ts', 'tests/widget.test.ts']);
});

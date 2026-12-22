// GY-5754 AC-1: e2e/cases/create-work-item.json's steps live in area cases, unchanged, and every
// reference to e2e:create-work-item names a new case. GY-5863 anchors the exact check to the split commit.
// GY-5754 AC-2: a change only the slots-and-hosts step files reach selects only that area's case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCases } from '../src/e2e/case.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { reachedReleaseCases } from '../src/merge-writer/worker-check.js';

const root = process.cwd();
const areas = [
  'work-item-intake', 'slots-and-hosts', 'planner', 'release-gate', 'reviews', 'accounts',
  'loop-and-status', 'sre-and-faults', 'install-and-deploy', 'worktrees', 'knowledge-and-guides', 'ui', 'trial-and-e2e',
];
const gitText = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
const git = (...args: string[]) => gitText(...args).trim();
const config = () => JSON.parse(readFileSync(join(root, 'mainworks.json'), 'utf8')) as { gate?: { core?: string[] } };

// Two invariants (GY-5863):
// - Historical: at the split commit (the one that deleted e2e/cases/create-work-item.json) the area cases hold
//   exactly the old case's steps, each once, unchanged but for the new case name, and nothing else.
// - Ongoing: today's area cases still hold every original step exactly as often and unchanged, every area case
//   ships with steps and runs in gate.core; later items may add their own steps (GY-5798, GY-5833).
/** A case's steps as `commit` holds them: its inline steps, then each `<case>.d/` drop-in, read straight from git. */
const caseAt = (commit: string, file: string) => {
  const dir = file.replace(/\.json$/, '.d');
  const dropIns = git('ls-tree', '--name-only', commit, '--', `${dir}/`).split('\n').filter(path => path.endsWith('.json')).sort();
  const steps = [...(JSON.parse(gitText('show', `${commit}:${file}`)) as { steps: unknown[] }).steps, ...dropIns.map(path => JSON.parse(gitText('show', `${commit}:${path}`)) as unknown)];
  return { definition: { id: file.slice('e2e/cases/'.length, -'.json'.length), steps } };
};
// AC-1 renamed the criteria, descriptions and ids naming e2e:create-work-item to the new cases; nothing else in a step changed.
const renamed = (step: unknown) => JSON.stringify(step)
  .replaceAll('e2e:create-work-item', 'e2e:work-item-intake')
  .replaceAll('the create-work-item E2E case', 'the work-item-intake E2E case');
const count = (list: readonly string[]) => list.reduce((map, key) => map.set(key, (map.get(key) ?? 0) + 1), new Map<string, number>());

/** What `current` area steps lost, duplicated or added against the original steps, as multisets of step JSON. */
function stepChanges(original: readonly string[], current: readonly string[]) {
  const before = count(original), after = count(current);
  const missing = [...before].filter(([key, n]) => (after.get(key) ?? 0) < n).map(([key]) => key);
  const duplicated = [...before].filter(([key, n]) => (after.get(key) ?? 0) > n).map(([key]) => key);
  const added = [...after].filter(([key]) => !before.has(key)).map(([key]) => key);
  return { missing, duplicated, added };
}

/** Each area case that is absent, empty or missing from gate.core, in words. */
function areaProblems(cases: readonly { definition: { id: string; steps: readonly unknown[] } }[], core: readonly string[]) {
  return areas.flatMap(area => {
    const entry = cases.find(candidate => candidate.definition.id === area);
    return [
      ...(!entry ? [`the ${area} area case is missing`] : !entry.definition.steps.length ? [`${area} holds no steps`] : []),
      ...(core.includes(area) ? [] : [`gate.core does not run ${area}`]),
    ];
  });
}

/** The ongoing invariant over the checkout at `dir`: every problem in words, none when it holds. */
async function currentProblems(dir: string, original: readonly string[]) {
  const cases = await loadCases(dir);
  const core = (JSON.parse(readFileSync(join(dir, 'mainworks.json'), 'utf8')) as { gate?: { core?: string[] } }).gate?.core ?? [];
  const steps = cases.filter(entry => areas.includes(entry.definition.id)).flatMap(entry => entry.definition.steps.map(step => JSON.stringify(step)));
  const { missing, duplicated } = stepChanges(original, steps);
  return [
    ...areaProblems(cases, core),
    ...missing.map(step => `an original step is lost or changed: ${step}`),
    ...duplicated.map(step => `an original step is held more than once: ${step}`),
  ];
}

let originalSteps: Promise<{ split: string; steps: string[] }> | undefined;
/** The old case's steps as the split renamed them, and the split commit. */
const original = () => originalSteps ??= (async () => {
  const split = git('log', '-1', '--format=%H', '--diff-filter=D', '--', 'e2e/cases/create-work-item.json');
  assert.ok(split, 'this history holds the commit that removed e2e/cases/create-work-item.json');
  const old = caseAt(`${split}^`, 'e2e/cases/create-work-item.json');
  return { split, steps: old.definition.steps.map(renamed) };
})();

test('e2e:create-work-item-split — at the split commit the area cases hold exactly the old case\'s 103 steps, each once and unchanged, and each runs in the gate core', async () => {
  const { split, steps } = await original();
  assert.equal(steps.length, 103, 'the old case held 103 steps');
  const cases = areas.map(area => caseAt(split, `e2e/cases/${area}.json`));
  const core = (JSON.parse(git('show', `${split}:mainworks.json`)) as { gate?: { core?: string[] } }).gate?.core ?? [];
  assert.deepEqual(areaProblems(cases, core), [], 'every area case ships with steps and runs in gate.core at the split');
  const held = cases.flatMap(entry => entry.definition.steps.map(step => JSON.stringify(step)));
  assert.deepEqual(stepChanges(steps, held), { missing: [], duplicated: [], added: [] }, 'the split moved every step unchanged, once, and added none');
  assert.equal(held.length, steps.length);
});

test('e2e:create-work-item-split — today\'s area cases still hold every original step once and unchanged, keep GY-5798\'s added step, and no reference keeps the old id', async () => {
  assert.equal(existsSync(join(root, 'e2e/cases/create-work-item.json')), false, 'the one big case file is replaced');
  const { steps } = await original();
  assert.deepEqual(await currentProblems(root, steps), []);
  const regression = JSON.stringify(JSON.parse(readFileSync(join(root, 'e2e/cases/release-gate.d/GY-5798.json'), 'utf8')));
  const shipped = await loadCases(root);
  assert.ok(shipped.find(entry => entry.definition.id === 'release-gate')!.definition.steps.some(step => JSON.stringify(step) === regression), 'release-gate keeps the step GY-5798 added after the split');
  // No criteria, gate core list or doc keeps the old case id.
  assert.equal((config().gate?.core ?? []).includes('create-work-item'), false, 'gate.core names the new cases, not the old one');
  let stale = '';
  try { stale = gitText('grep', '-I', '-l', '-E', '-e', 'e2e:create-work-item([^a-z-]|$)', '-e', 'e2e/cases/create-work-item\\.json', '-e', 'e2e/cases/create-work-item\\.d', 'HEAD', '--', 'src', 'e2e', 'mainworks.json', 'README.md', 'docs').trim(); }
  catch (error) { if ((error as { status?: number }).status !== 1) throw error; }
  assert.equal(stale, '', `no criteria, gate core list or doc keeps the old case reference:\n${stale}`);
});

test('e2e:create-work-item-split — on a copy of the checkout, an added step passes while a lost, duplicated or changed original step or a dropped gate.core area fails', async () => {
  const { steps } = await original();
  const copy = async (label: string) => {
    const dir = await temporaryDirectory(`gy-5863-${label}`);
    cpSync(join(root, 'e2e/cases'), join(dir, 'e2e/cases'), { recursive: true });
    cpSync(join(root, 'mainworks.json'), join(dir, 'mainworks.json'));
    return dir;
  };
  const originalFile = 'e2e/cases/slots-and-hosts.d/GY-5074.json';
  const originalText = readFileSync(join(root, originalFile), 'utf8');
  assert.ok(steps.includes(JSON.stringify(JSON.parse(originalText))), `${originalFile} holds an original step`);

  const added = await copy('added');
  writeFileSync(join(added, 'e2e/cases/release-gate.d/GY-9999.json'), JSON.stringify({ kind: 'command', name: 'a later regression (GY-9999)', run: 'true', timeoutSeconds: 60 }));
  assert.deepEqual(await currentProblems(added, steps), [], 'a step a later item adds passes');

  const lost = await copy('lost');
  rmSync(join(lost, originalFile));
  assert.match((await currentProblems(lost, steps)).join('\n'), /original step is lost or changed/);

  const duplicated = await copy('duplicated');
  writeFileSync(join(duplicated, 'e2e/cases/release-gate.d/GY-9999.json'), originalText);
  assert.match((await currentProblems(duplicated, steps)).join('\n'), /original step is held more than once/);

  const changed = await copy('changed');
  const weakened = { ...JSON.parse(originalText), run: 'true' };
  writeFileSync(join(changed, originalFile), JSON.stringify(weakened));
  assert.match((await currentProblems(changed, steps)).join('\n'), /original step is lost or changed/);

  const uncored = await copy('uncored');
  const settings = JSON.parse(readFileSync(join(uncored, 'mainworks.json'), 'utf8')) as { gate: { core: string[] } };
  settings.gate.core = settings.gate.core.filter(id => id !== 'planner');
  writeFileSync(join(uncored, 'mainworks.json'), JSON.stringify(settings));
  assert.deepEqual(await currentProblems(uncored, steps), ['gate.core does not run planner']);
});

test('e2e:create-work-item-split — a change only the slots-and-hosts step files reach selects only the slots-and-hosts case', async () => {
  const head = git('rev-parse', 'HEAD');
  const shipped = await loadCases(root);
  const byId = new Map(shipped.map(entry => [entry.definition.id, entry] as const));
  const core = config().gate?.core ?? [];
  const testsOf = (steps: readonly { kind: string; run?: string }[]) => new Set(steps.flatMap(step =>
    step.kind === 'command' ? step.run?.match(/(?:tests|browser-tests)\/[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?/g) ?? [] : []));
  const slotTests = testsOf(byId.get('slots-and-hosts')!.definition.steps);
  assert.ok(slotTests.size > 0, 'the slots-and-hosts case runs checkout tests');
  const otherTests = new Set(core.filter(id => id !== 'slots-and-hosts').flatMap(id => [...testsOf(byId.get(id)!.definition.steps)]));
  // The repository files those tests import or read, as the change's files.
  // GY-5820: a guarded step may name a checkout test that was retired; it reaches no source file, as it runs nothing.
  const mentions = (test: string) => new Set([...(existsSync(join(root, test)) ? readFileSync(join(root, test), 'utf8') : '').matchAll(/src\/[\w./-]+\.[cm]?[jt]sx?/g)].map(match => {
    const path = match[0];
    if (existsSync(join(root, path))) return path;
    const typed = path.replace(/\.js$/, '.ts');
    return existsSync(join(root, typed)) ? typed : null;
  }).filter((path): path is string => path !== null));
  const reach = (tests: Iterable<string>) => new Set([...tests].flatMap(test => [...mentions(test)]));
  const others = reach(otherTests), candidates = [...reach(slotTests)].filter(file => !others.has(file));
  assert.ok(candidates.length > 0, 'some source file is reached only by the slots-and-hosts step files');
  // Selection is monotone in the changed files: one call over every file only those step files reach proves each change among them selects the one area case.
  assert.deepEqual(await reachedReleaseCases(root, head, candidates), ['slots-and-hosts'], `a change reaching only the slots-and-hosts step files selects only that case: ${candidates.join(', ')}`);
});

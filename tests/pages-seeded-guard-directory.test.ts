import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCases, parseCase, type CaseFile, type E2eStep } from '../src/e2e/case.js';
import { runCases, type StepLane } from '../src/e2e/runner.js';
import { runProcess } from '../src/e2e/steps.js';
import { guardCriterion } from '../src/model/qa-walk.js';
import { guideText } from '../src/guide.js';
import { masterGuide } from '../src/master/guide.js';
import { runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5471: the page guard (e2e:pages-seeded-review) is one spec file per item under browser-tests/seeded/, and its
// case runs the whole directory. An item adds its own GY-N.spec.ts there and edits no shared file: not the case, not
// another item's spec. Before, every item appended to browser-tests/pages-seeded-review.spec.ts and conflicted there.

const root = fileURLToPath(new URL('..', import.meta.url));
const seeded = 'browser-tests/seeded';
const specFiles = () => readdirSync(join(root, seeded)).filter(name => name.endsWith('.spec.ts')).sort();

/** The page guard case's review step, as the runner loads it with its .d files. */
async function reviewStep() {
  const guard = (await loadCases(root)).find(entry => entry.definition.id === 'pages-seeded-review');
  assert.ok(guard, 'the repository ships the page guard case');
  const [review] = guard.definition.steps;
  assert.ok(review?.kind === 'command', 'the page guard reviews the pages through a command step');
  return review as Extract<E2eStep, { kind: 'command' }>;
}

/** What `npm run test:browser --` hands the suite's runner, which hands it to Playwright. */
const suiteArguments = (review: Extract<E2eStep, { kind: 'command' }>) => {
  const [npm, run, script, separator, ...suite] = review.run.split(/\s+/);
  assert.deepEqual([npm, run, script, separator], ['npm', 'run', 'test:browser', '--'], 'the review step runs the browser suite');
  return suite;
};

test('unit:pages-seeded-guard-directory — the page guard case runs the whole browser-tests/seeded directory, and neither a case nor a text a worker reads still names the one-file spec it replaces', async () => {
  const suite = suiteArguments(await reviewStep());
  // The suite is handed the directory and no spec file: a spec file added there runs with nothing else edited.
  assert.ok(suite.includes(seeded), `the review step names ${seeded}: ${suite.join(' ')}`);
  assert.ok(!suite.some(argument => argument.endsWith('.spec.ts')), `the review step names no spec file: ${suite.join(' ')}`);
  assert.ok(statSync(join(root, seeded)).isDirectory(), `${seeded} is a directory`);
  assert.ok(specFiles().length > 0, `${seeded} holds spec files`);
  const cases = await loadCases(root);
  for (const entry of cases) for (const step of entry.definition.steps)
    if (step.kind === 'command') assert.ok(!step.run.includes('browser-tests/pages-seeded-review.spec.ts'), `${entry.file} still runs the one-file spec the directory replaces: ${step.name}`);
  // Where a worker is told a new seeded check goes: the defect item's own criterion and both guides name the directory.
  for (const [text, what] of [[guardCriterion('stays on a loading line'), "the defect item's criterion"], [guideText('proof'), 'the proof guide'], [masterGuide, 'the master guide']]) {
    assert.match(text, /browser-tests\/seeded\/GY-N\.spec\.ts/, `${what} names where a new seeded check goes`);
  }
});

test('integration:pages-seeded-guard-directory — the review step\'s suite arguments, as the suite\'s runner hands them to Playwright, list a test for every spec file in the directory', { timeout: 180_000 }, async () => {
  const suite = suiteArguments(await reviewStep());
  const listed = await runTests({ browser: true, cwd: root, args: [...suite, '--list', '--reporter=list'], stdio: 'pipe' });
  const output = `${listed.stdout}\n${listed.stderr}`;
  assert.equal(listed.code, 0, output);
  const files = specFiles();
  for (const name of files) assert.ok(listed.stdout.includes(name), `${seeded}/${name} is listed:\n${output}`);
  assert.equal(Number(/Total: \d+ tests? in (\d+) files?/.exec(listed.stdout)?.[1]), files.length, `the suite lists tests from exactly the ${files.length} spec files in ${seeded}:\n${output}`);
});

test('integration:pages-seeded-guard-directory — a review step that runs a browser-tests directory is a browser step for lane placement: at most two run at once on a machine', { timeout: 60_000 }, async () => {
  const scratch = await temporaryDirectory('seeded-guard-lanes'), log = join(scratch, 'steps.log');
  const step = (name: string, command: string): E2eStep => ({ kind: 'command', name, timeoutSeconds: 30,
    run: `echo "start ${name} $(date +%s%3N)" >> ${log}; ${command}; sleep 1; echo "end ${name} $(date +%s%3N)" >> ${log}` });
  // Three steps shaped like the review step (they name the directory) beside two plain ones, on one machine with four step slots.
  const fixture: CaseFile = { file: 'e2e/cases/fixture.json', definition: parseCase('e2e/cases/fixture.json', JSON.stringify({ id: 'fixture', title: 'Fixture', tags: ['api'], target: 'any',
    steps: [step('seeded-1', `ls ${seeded} >/dev/null`), step('seeded-2', `ls ${seeded} >/dev/null`), step('seeded-3', `ls ${seeded} >/dev/null`), step('plain-1', 'true'), step('plain-2', 'true')] })) };
  const lanes: StepLane[] = [{ name: 'here', slots: 4, run: runProcess }];
  const report = await runCases([fixture], { url: 'http://127.0.0.1:1', token: 't', root: scratch, artifactsDirectory: join(scratch, 'artifacts'),
    hostEnvironment: { PATH: process.env.PATH ?? '' }, processRunner: runProcess, lanes });
  assert.equal(report.cases[0]!.verdict, 'passed', JSON.stringify(report.cases[0]!.failingStep));
  const lines = readFileSync(log, 'utf8').trim().split('\n').map(line => line.split(' '));
  const ran = lines.filter(words => words[0] === 'start').map(([, name, start]) => ({ name: name!, start: Number(start), end: Number(lines.find(words => words[0] === 'end' && words[1] === name)![2]) }));
  assert.deepEqual(ran.map(entry => entry.name).sort(), ['plain-1', 'plain-2', 'seeded-1', 'seeded-2', 'seeded-3'], 'every step ran once');
  const overlaps = (x: typeof ran[number], y: typeof ran[number]) => x.start < y.end && y.start < x.end;
  const beside = (entry: typeof ran[number], group: string) => ran.filter(other => other.name.startsWith(group) && overlaps(entry, other)).length;
  assert.ok(ran.some(entry => beside(entry, '') >= 3), 'a step runs beside two others: the lane is not serial');
  const crowded = ran.filter(entry => entry.name.startsWith('seeded')).map(entry => beside(entry, 'seeded')).find(count => count > 2);
  assert.equal(crowded, undefined, `at most two browser steps run at once; a seeded step ran beside ${crowded! - 1} others`);
});

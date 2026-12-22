import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod,mkdir,readFile,writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git,gitRepo } from './helpers/git-repo.js';
import { runMergeTrial } from '../src/merge-writer/executor.js';
import { defaultChildRun,type ChildRun } from '../src/child-runner.js';
import { countJunitCases,countProofCases,junitCases } from '../src/proof-runner.js';
import { runProof } from '../src/cli/verify.js';

const own = 'unit:tests/proof-runner-counts.test.ts';

// Stands in for vitest's CLI, which this repository does not depend on: real `npx` runs it from the
// fixture's node_modules, it reads the title of each case and whether it fails from the test file,
// prints no TAP, exits non-zero on a failing case and writes vitest's JUnit shape when asked.
const fakeVitest = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const output = process.argv.find(arg => arg.startsWith('--outputFile='))?.slice(13);
const files = process.argv.slice(3).filter(arg => !arg.startsWith('--'));
if (process.argv.includes('--crash')) process.exit(2);
const cases = (files.length ? files : ['src/proof.test.ts']).flatMap(file => [...readFileSync(file, 'utf8').matchAll(/test\\('([^']+)', (pass|fail)\\)/g)].map(([, name, how]) => ({ file, name, failed: how === 'fail' })));
console.log('Tests ' + cases.filter(entry => !entry.failed).length + ' passed');
if (output) writeFileSync(output, '<?xml version="1.0"?><testsuites><testsuite name="s">' + cases.map(entry => '<testcase classname="' + entry.file + '" name="suite &gt; ' + entry.name + '" time="0.1">' + (entry.failed ? '<failure message="no"/>' : '') + '</testcase>').join('') + '</testsuite></testsuites>');
process.exit(cases.some(entry => entry.failed) ? 1 : 0);
`;

interface Fixture { origin: string; checkout: string; baseTip: string; write: (path: string, value: string) => Promise<void> }
/** A repository with a base commit on origin: the given files, and a local `vitest` when package.json declares it. */
async function repository(directory: string, files: Record<string, string>): Promise<Fixture> {
  const { root: checkout, origin } = await gitRepo({ root: join(directory, 'checkout'), origin: true });
  const write = async (path: string, value: string) => { await mkdir(join(checkout, path, '..'), { recursive: true }); await writeFile(join(checkout, path), value); };
  for (const [path, value] of Object.entries(files)) await write(path, value);
  if (files['package.json']?.includes('vitest')) { await write('node_modules/.bin/vitest', fakeVitest); await chmod(join(checkout, 'node_modules/.bin/vitest'), 0o755); }
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'base'); git(checkout, 'push', '-q', 'origin', 'main');
  return { origin: origin, checkout, baseTip: git(origin, 'rev-parse', 'main'), write };
}
const vitestPackage = (test = 'vitest run') => JSON.stringify({ scripts: { test }, devDependencies: { vitest: '^3.0.0' } });
const vitestProof = (how: 'pass' | 'fail') => `test('unit:declared works', ${how});\n`;
/** A merge writer's child runner for a worker that already runs confined: fixture commands run directly. */
const direct: ChildRun = async (command, args, options) => {
  if (existsSync('/etc/mainworks-trial') || !options?.wrapper?.length) return defaultChildRun(command, args, options);
  const harness = '/mainworks-harness/node_modules/tsx/dist/loader.mjs';
  if (args.includes(harness)) {
    // The bound E2E's script resolves the trusted harness here; it exits once its server stops.
    const script = args.at(-1)!;
    await writeFile(script, (await readFile(script, 'utf8')).replaceAll('/mainworks-harness', fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')));
    args = args.map(arg => arg === harness ? fileURLToPath(new URL(import.meta.resolve('tsx'))) : arg);
    options = { ...options, timeoutMs: 15_000 };
  }
  return defaultChildRun(command, args, { ...options, wrapper: [] });
};
/** One trial of a change on top of the fixture's base, on the merge writer's own `runMergeTrial`. */
async function trial(fixture: Fixture, directory: string, proofs: string[], run: ChildRun = direct, reproduce = false) {
  await fixture.write('change.txt', 'change'); git(fixture.checkout, 'add', '.'); git(fixture.checkout, 'commit', '-qm', 'change');
  return runMergeTrial({ root: fixture.checkout, base: join(directory, 'managed'), mergeSha: git(fixture.checkout, 'rev-parse', 'HEAD'), changedFiles: ['change.txt'], proofs, proofFiles: [], baseTip: fixture.baseTip, timeoutMs: 120_000, key: 'GY-1', retries: 0, attribute: false, reproduce, environment: { PATH: process.env.PATH! }, run, remove: async () => {} });
}


test(`${own} — a failing check and a crashing runner each keep what the runner said: its count, or that it ended abnormally`, { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('proof-runner-abnormal');
  const failing = await repository(join(root, 'failing'), { 'package.json': vitestPackage(), 'src/proof.test.ts': vitestProof('fail') });
  const failed = await trial(failing, join(root, 'failing'), ['unit:declared']);
  assert.deepEqual(failed.proofs['unit:declared'], { executed: 1, failed: 1 });
  assert.deepEqual(failed.tests.failed, ['test']);
  const crashing = await repository(join(root, 'crashing'), { 'package.json': vitestPackage(), 'src/proof.test.ts': vitestProof('pass') });
  const crashed = await trial(crashing, join(root, 'crashing'), ['unit:declared'], (command, args, options) => direct(command, command === 'npx' ? [...args, '--crash'] : args, options));
  assert.deepEqual(crashed.proofs['unit:declared'], { executed: 0, failed: 0, reason: 'the runner ended abnormally' });
});

test(`${own} — the run on the base tip counts through the runner too: a vitest proof that also passes there is not reproduced`, { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('proof-runner-base');
  const fixture = await repository(root, { 'package.json': vitestPackage(), 'src/proof.test.ts': vitestProof('pass') });
  const run = await trial(fixture, root, ['unit:declared'], direct, true);
  assert.deepEqual(run.notReproduced, { proofs: ['unit:declared'], tip: fixture.baseTip, files: [] });
});

test(`${own} — pytest's JUnit report: proof unit:report counts test_unit_report and not test_unit_report_ready`, { timeout: 120_000 }, async () => {
  const report = '<?xml version="1.0"?><testsuites><testsuite name="pytest"><testcase classname="tests.test_report" name="test_unit_report" time="0.01"/><testcase classname="tests.test_report" name="test_unit_report_ready" time="0.01"><failure message="no">boom</failure></testcase><testcase classname="tests.test_report" name="test_unit_other" time="0"><skipped/></testcase></testsuite></testsuites>';
  assert.deepEqual(countJunitCases(junitCases(report), 'unit:report', 'pytest'), { executed: 1, failed: 0, skipped: 0 });
  assert.deepEqual(countJunitCases(junitCases(report), 'unit:report-ready', 'pytest'), { executed: 1, failed: 1, skipped: 0 });
  assert.deepEqual(countJunitCases(junitCases(report), 'unit:other', 'pytest'), { executed: 0, failed: 0, skipped: 1 });
  // pytest itself is no dependency here: the trial's `python -m pytest` answers with that report.
  const root = await temporaryDirectory('proof-runner-pytest');
  const fixture = await repository(root, { 'tests/test_report.py': 'def test_unit_report(): pass\ndef test_unit_report_ready(): assert False\n', 'tests/test_other.py': 'def test_unit_other(): pass\n' });
  const invoked: string[][] = [];
  const run = await trial(fixture, root, ['unit:report'], async (command, args, options) => {
    if (command !== 'python') return direct(command, args, options);
    invoked.push(args);
    await writeFile(args.find(arg => arg.startsWith('--junitxml='))!.slice(11), report);
    return '';
  });
  assert.deepEqual(run.proofs['unit:report'], { executed: 1, failed: 0 });
  assert.equal(invoked.length, 1);
  assert.deepEqual([invoked[0]![0], invoked[0]![1], invoked[0]!.at(-1)], ['-m', 'pytest', 'tests/test_report.py'], 'only the file that names the proof runs');
});

test(`${own} — a repository whose checks print TAP gets identical counts and no second runner invocation, whatever else it declares`, { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('proof-runner-tap');
  const tap = "TAP version 13\nok 1 - unit:declared works\nnot ok 2 - unit:broken works\n";
  const fixture = await repository(root, { 'package.json': vitestPackage('node tap.cjs'), 'tap.cjs': `console.log(${JSON.stringify(tap)});\n`, 'src/proof.test.ts': vitestProof('pass') });
  const children: string[] = [];
  const run = await trial(fixture, root, ['unit:declared', 'unit:broken'], (command, args, options) => { children.push(command); return direct(command, args, options); });
  assert.deepEqual(run.proofs, { 'unit:declared': { executed: 1, failed: 0 }, 'unit:broken': { executed: 1, failed: 1 } });
  assert.deepEqual(['unit:declared', 'unit:broken'].map(proof => countProofCases(tap, proof)), [{ executed: 1, failed: 0, skipped: 0 }, { executed: 1, failed: 1, skipped: 0 }]);
  assert.ok(!children.includes('npx') && !children.includes('python'), children.join(' '));
  assert.equal(children.filter(command => command === 'npm').length, 1, 'the check runs once');
});

test(`${own} — mainworks verify counts a vitest proof through the same function: a pass, a failure and a proof no test names`, { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('proof-runner-verify');
  const { checkout, write } = await repository(root, { 'package.json': vitestPackage(), 'src/proof.test.ts': vitestProof('pass') });
  const passing = await runProof(checkout, 'unit:declared', ['src/proof.test.ts']);
  assert.deepEqual(passing, { result: 'pass', executed: 1, failed: 0, skipped: 0, files: ['src/proof.test.ts'] });
  assert.deepEqual(await runProof(checkout, 'unit:absent', []), { result: 'fail', executed: 0, failed: 0, skipped: 0, files: [], abnormal: 'no test file names it' });
  await write('src/proof.test.ts', vitestProof('fail'));
  assert.deepEqual(await runProof(checkout, 'unit:declared', ['src/proof.test.ts']), { result: 'fail', executed: 1, failed: 1, skipped: 0, files: ['src/proof.test.ts'] });
});

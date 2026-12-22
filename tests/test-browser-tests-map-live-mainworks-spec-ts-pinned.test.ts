import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultChildRun } from '../src/child-runner.js';
import { trialMerge } from '../src/merge-writer/trial.js';
import { runMergeTrial } from '../src/merge-writer/executor.js';
import { bootstrapGate, runDiagnostics } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { mergeWriterReadsFixture, trialOptionsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { runTests } from './helpers/run-tests.js';

// GY-5550: the post-verify sweep filed test:browser-tests/map-live-mainworks.spec.ts with no error of its own. Only the
// run's first failing spec got a detail; every later one was filed with the browser group's shared tail, which keeps
// the earliest failures' long error blocks and cut map-live-mainworks's. Each failing spec now keeps its own first
// test and error, read from the run's whole output.

const block = (spec: string, line: number, title: string, error: string) =>
  [`  ${line}) [chromium] › browser-tests/${spec}:${line}:1 › ${title}`, '', ...error.split('\n').map(text => `    ${text}`), ''];
const long = (what: string) => Array.from({ length: 60 }, (_, at) => `    ${at} | ${what} call log line that fills the shared tail ${'x'.repeat(60)}`).join('\n');
const output = () => [
  'Running 380 tests using 12 workers',
  ...block('factory-console-declutter.spec.ts', 420, 'e2e:factory-console-declutter — AC-3', `Error: conversation feed is unclipped and tall\n${long('declutter')}`),
  ...block('item-stage-strip.spec.ts', 18, 'e2e:item-stage-strip — stages', `Error: expect(locator).toHaveText(expected) failed\n${long('strip')}`),
  ...block('lead-conversation-above-fold.spec.ts', 11, 'e2e:lead-conversation-above-fold', `Error: Workload server exited: 1\n${long('fold')}`),
  ...block('map-live-mainworks.spec.ts', 45, 'e2e:map-live-mainworks — Builders are bots at their buildings',
    'Error: expect(locator).toHaveText(expected) failed\n\nLocator: locator(\'[data-station-count="Live"]\')\nExpected string: "Live 1"\nReceived string: "Live 0"'),
  '  376 passed (15.5m)',
].join('\n');
const ownError = /map-live-mainworks\.spec\.ts:45 › e2e:map-live-mainworks — Builders are bots at their buildings: Error: expect\(locator\)\.toHaveText\(expected\) failed[\s\S]*Received string: "Live 0"/;

test('unit:test-browser-tests-map-live-mainworks-spec-ts-pinned — a sweep files each failing browser spec with its own test and error, even when the shared tail cut it', async () => {
  const { root, head: base } = await gitRepo({ label: 'gy-5550-repo', files: {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', 'test:browser': 'playwright test' } }),
    'mainworks.json': JSON.stringify({ delivery: { mode: 'local', mergeGate: { preMerge: [{ check: 'browser-tests/', command: 'npm run test:browser', source: 'script', reason: 'The browser suite runs beside the build' }], perCandidate: [] }, candidateSchedule: null, deploy: { adapter: 'command', project: null, uat: null, production: null } } }),
    'web/app.tsx': 'one\n',
  } });
  git(root, 'checkout', '-q', '--detach', base); writeFileSync(join(root, 'web/app.tsx'), 'two\n'); git(root, 'commit', '-q', '-am', 'edit web');
  const head = git(root, 'rev-parse', 'HEAD'); git(root, 'checkout', '-q', 'main');
  const merged = await trialMerge(async args => git(root, ...args), { head, baseTip: base });
  assert.ok('mergeSha' in merged);

  const session = await temporaryDirectory('gy-5550-root', tmpdir());
  const run = (async (command: string, args: string[], options: never) => {
    if (command !== 'npm' && command !== 'npx') return defaultChildRun(command, args, options);
    if (args[0] === 'run' && args[1] === 'test:browser') throw Object.assign(new Error('Command failed: npm run test:browser'), { status: 1, signal: null, stdout: output(), stderr: '' });
    return '';
  }) as never;
  const filed: { key: string; description: string }[] = [];
  const reads = mergeWriterReadsFixture({
    fetch: async () => base,
    git: async () => '',
    trial: async (commit, files) => runMergeTrial({ ...trialOptionsFixture({ root, base: session, mergeSha: commit, changedFiles: [...files], timeoutMs: 120_000, key: 'GY-5550', environment: { PATH: process.env.PATH! }, run }), proofs: [], proofFiles: [], attribute: false }),
    createWork: async (input, key) => { filed.push({ key, description: input.description }); return { key: 'GY-1' }; },
  });
  const record = bootstrapGate('owner/project', base);
  const failed = await runDiagnostics(batchGatePorts({ ...reads, git: reads.git! }, []), record);
  const check = 'test:browser-tests/map-live-mainworks.spec.ts';
  assert.ok(failed!.includes(check), 'the sweep names the map-live-mainworks spec');
  assert.match(record.diagnosticFailures![check]!.detail!, ownError, 'its record keeps its own failing test and error');
  const description = filed.find(entry => entry.key === `diagnostic:${check}`)!.description;
  assert.match(description, ownError, 'and its filed item says what failed in it');
  assert.match(record.diagnosticFailures!['test:browser-tests/factory-console-declutter.spec.ts']!.detail!, /factory-console-declutter\.spec\.ts:420 › .*: Error: conversation feed is unclipped and tall/, 'the first spec keeps its detail as before');
  assert.match(record.diagnosticFailures!['test:browser-tests/item-stage-strip.spec.ts']!.detail!, /item-stage-strip\.spec\.ts:18 › .*: Error: expect\(locator\)\.toHaveText/, 'every other failing spec keeps its own');
});

// GY-5704: the post-verify sweep filed test:browser-tests/map-live-mainworks.spec.ts at its merge banner
// ([data-map-banner="GY-5"] not found in 20 s), after the Map's closed-deliveries read on the loaded host.
// The Map learns of a merge on the dashboard's next poll, then reads its closed deliveries; the read the
// sweep waited 20 s for is the Map's own, which may take longer on a loaded host (the Map gives a read 60 s
// before it gives up). The spec now waits as long as the Map reads, not 20 s. The injected condition, through
// the spec's seam: every closed-deliveries read is held 25 s, as that host's read was, and the banner still comes.
test('unit:test-browser-tests-map-live-mainworks-spec-ts-pinned — the merge banner is seen when the Map\'s closed-deliveries read takes longer than 20 s', { timeout: 600_000 }, async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/map-live-mainworks.spec.ts', '--reporter=line'],
    environment: { ...process.env, MAP_LIVE_CLOSED_DELAY_MS: '25000' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /map-live-mainworks: late closed read 25000 ms/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { readRemoteShardRuns, remoteShardSummary, type HostReading } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gateShardRunner, shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { withEnv } from './helpers/env.js';

// GY-4964: the release check timed out running shards on the Lead machine, the slowest place to test.
// With a build machine ready every shard goes there, longest recorded first; the Lead machine runs shards
// only when no build machine is ready, and status says so in one line.

const proof = 'integration:gate-shards-stay-off-lead-machine';
const image = 'mainworks-trial:gate-off-lead';
const files = Array.from({ length: 20 }, (_, index) => `tests/t-${String(index).padStart(2, '0')}.test.ts`);
const longest = 'tests/t-13.test.ts';
const reading = (name: string, cores: number, extra: Partial<HostReading> = {}): HostReading => ({ name, cores, busy: 0, steal: 0, celsius: null, limit: 92, away: false, ...extra });

test(`${proof} — with one build machine ready a 20-shard gate runs every shard there, longest recorded first; with none ready the Lead machine runs them and status says so; a whole-remote trial starts longest-first too`, { timeout: 300_000 }, async () => {
  const hosts = await shardHosts('gate-off-lead', ['box'], { [image]: `sha256:${'4964'.repeat(16)}` });
  const answers = join(hosts.root, 'answers.jsonl');
  const durations = Object.fromEntries(files.map(file => [file, file === longest ? 90_000 : 1_000]));
  const runner = gateShardRunner(answers, durations);
  const { root, sha } = await shardRepository('gate-off-lead-repo', files, { 'scripts/tests.mjs': runner,
    // A whole-remote trial runs the selection on the build machine, so the script itself names the files.
    'scripts/select.mjs': `console.log(${JSON.stringify(files.join('\n'))});\n`, 'durations.json': JSON.stringify({ files: durations }),
    'mainworks.json': JSON.stringify({ delivery: { mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'node scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$', durations: 'durations.json' } }] } } }) });
  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
    if (command === 'node' && args[0] === 'scripts/tests.mjs') return defaultChildRun(command, args, { ...options, wrapper: undefined });
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };
  const gate = async (away: boolean, groupSize: number, trialHost?: string) => runTrial({ ...(trialHost ? { trialHost } : {}), root, base: await temporaryDirectory('gate-off-lead-base'), key: gateTrialKey, mergeSha: sha, changedFiles: files, timeoutMs: 240_000, cores: 8, run, retries: 0, groupSize,
    // The Lead machine reads idle with eight cores; the build machine has room for one shard at a time, so the
    // Lead machine would take the overflow if placement let it, and the start order is exact.
    remote: { hosts: ['gy-compute@box'], read: async () => [reading('build-host', 8), reading('gy-compute@box', 1, away ? { away: true, reason: 'ssh: connect to host box port 22: Connection refused' } : {})] } });
  const answered = () => existsSync(answers) ? readFileSync(answers, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string; where: string }) : [];

  await withEnv({ MAINWORKS_TRIAL_IMAGE: image }, async () => {
    const ready = await gate(false, 1);
    assert.equal(ready.build, 'pass', ready.logTail);
    assert.deepEqual({ passed: ready.tests.passed, failed: ready.tests.failed }, { passed: 20, failed: [] }, ready.logTail);
    const lines = answered();
    assert.equal(lines.length, 20, JSON.stringify(lines));
    assert.deepEqual(lines.filter(line => line.where !== 'box'), [], `no shard ran on the Lead machine while a build machine was ready: ${ready.logTail}`);
    assert.equal(lines[0]!.file, longest, `the longest recorded shard started first: ${lines.map(line => line.file).join(' ')}`);
    assert.equal(remoteShardSummary(readRemoteShardRuns(root))!.latest.lead, undefined, 'status names no Lead machine fallback');

    const none = await gate(true, 10);
    assert.equal(none.build, 'pass', none.logTail);
    assert.deepEqual(answered().slice(20).map(line => line.where), Array(20).fill('here'), 'with no build machine ready the Lead machine runs the shards');
    assert.equal(remoteShardSummary(readRemoteShardRuns(root))!.latest.lead, 'The Lead machine ran 2 shards: no build machine was ready');

    // A merge trial placed whole on the build machine starts its shards longest-first too.
    const whole = await gate(false, 1, 'gy-compute@box');
    assert.equal(whole.build, 'pass', whole.logTail);
    const wholeLines = answered().slice(40);
    assert.equal(wholeLines.length, 20, JSON.stringify(wholeLines));
    assert.equal(wholeLines[0]!.file, longest, `the longest recorded shard started first on the whole-remote trial: ${wholeLines.map(line => line.file).join(' ')}`);
  });
});

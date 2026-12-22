import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { trialAssertionBound } from '../src/model/merge-ledger.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { remoteRunTimeoutError, type HostReading } from '../src/merge-writer/remote-shards.js';
import { shellQuote } from '../src/shell-quote.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5049: the post-verify e2e-catalog at 02d5d65 filed
// "shard 1 on gy-compute@…: sh -c printf '%s' '{"files":[…hundreds…]}'" — a remote shard that hit
// its deadline rethrew ChildProcessError with the whole request on the message, so the 4000-char
// diagnostic detail never reached "did not finish within …ms". executeRemote now throws
// remoteRunTimeoutError (bound + stderr tail); the catalog caller still prefixes shard and host
// (GY-5870: on each of the shard's cases, named as never ran, never a failing e2e-catalog case).

const reading = (name: string): HostReading => ({ name, cores: 8, busy: 0, steal: 0, celsius: 40, limit: 90, away: false });

test('unit:e2e-catalog-pinned — a remote catalog shard that hits its deadline names a short timeout detail for each of its cases, not the printf request', async () => {
  const files = Array.from({ length: 120 }, (_, index) => `e2e/cases/${['complete-slow-control-plane', 'worker-verify-not-queued', 'pipeline-gate-restart', 'claude-limit-list'][index % 4]}-${String(index).padStart(3, '0')}.json`);
  const request = JSON.stringify({
    files,
    argv: ['sh', '-c', 'exec node --import "${MAINWORKS_WARM_DIR:-/home/node/warm}/harness/node_modules/tsx/dist/loader.mjs" "${MAINWORKS_WARM_DIR:-/home/node/warm}/harness/scripts/e2e-shard.mjs" "$@"', 'sh', '{list}', '{records}', '2700000', 'none'],
    cpus: 4,
    deadline: Date.now() + 2_700_000,
    nonce: 'a'.repeat(32),
  });
  const invocation = `sh -c printf '%s' ${shellQuote(request)} | ssh -o BatchMode=yes gy-compute@worker-west-compute 'run-e2e trial-run 1'`;
  const raw = Object.assign(new Error(`${invocation} did not finish within 2700000ms and was killed`), {
    timedOut: true,
    stdout: '',
    stderr: 'cases still running at the deadline',
    status: null,
    signal: 'SIGKILL',
  });
  assert.match(raw.message, /printf '%s'/);
  const filedRaw = `shard 1 on gy-compute@worker-west-compute: ${raw.message}`.slice(0, trialAssertionBound);
  assert.doesNotMatch(filedRaw, /did not finish within/, 'truncating the raw ChildProcessError loses the timeout cause');

  const concise = remoteRunTimeoutError('shard', 2_700_000, raw);
  assert.match(concise.message, /^remote shard timed out after 2700000 ms: cases still running at the deadline$/);
  assert.doesNotMatch(concise.message, /printf '%s'/);
  assert.doesNotMatch(concise.message, /e2e\/cases\/case-000\.json/);

  // executeRemote's timedOut branch must throw this helper — not rethrow the ChildProcessError.
  const source = readFileSync(new URL('../src/merge-writer/remote-shards.ts', import.meta.url), 'utf8');
  assert.match(source, /if \(failed\.timedOut\) throw remoteRunTimeoutError\(kind, stepTimeoutMs, failed\);/);

  const ids = files.map(file => file.slice('e2e/cases/'.length, -'.json'.length));
  const reads = mergeWriterReadsFixture({
    git: async args => args[0] === 'ls-tree' ? ids.map(id => `${id}.json`).join('\n') : '',
    trial: async (_commit, trialFiles, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      return mergeTrialRunFixture({
        tests: { passed: 1, failed: [], files: trialFiles.length },
        e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })),
      } as unknown as MergeTrialRun);
    },
    gate: {
      root: '/nowhere', repository: 'o/r',
      catalogHosts: async () => ({
        hosts: [reading('gy-compute@box')],
        close: async () => {},
        // What executeRemote throws after the fix, as catalogHosts.run surfaces it.
        run: async () => { throw remoteRunTimeoutError('shard', 2_700_000, raw); },
      }),
    },
  });
  const result = await batchGatePorts({ ...reads, git: reads.git! }, []).diagnose('b'.repeat(40));
  // GY-5870: a shard that timed out gave none of its cases a verdict, so each is named as never ran with the short timeout as its shard's context,
  // never as a failing e2e-catalog case.
  assert.deepEqual([...result.failed].sort(), ids.map(id => `e2e:${id}`).sort(), 'each of the shard\'s cases once, and no e2e-catalog');
  const details = [...new Set(Object.values(result.details ?? {}))];
  assert.deepEqual(details, ['the case never ran: shard 1 on gy-compute@box: remote shard timed out after 2700000 ms: cases still running at the deadline']);
  assert.doesNotMatch(details[0]!, /printf '%s'/);
  assert.ok(details[0]!.length < trialAssertionBound, `the detail stays inside the diagnostic bound (${details[0]!.length} chars)`);
});

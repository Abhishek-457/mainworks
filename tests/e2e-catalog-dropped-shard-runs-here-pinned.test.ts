import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { HostDroppedError, type HostReading } from '../src/merge-writer/remote-shards.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5090: the post-verify e2e-catalog at e430ebf failed "no test machine took shard 1 of 87 cases":
// one host stalled its image send, the other went silent. Only a missing-image drop fell back to this
// machine, so any other host fault failed the catalog though no case had run. A shard every test
// machine dropped now runs here, as a merge trial's dropped shard does.

const reading = (name: string): HostReading => ({ name, cores: 8, busy: 0, steal: 0, celsius: 40, limit: 90, away: false });

test('unit:e2e-catalog-pinned — a catalog shard every test machine drops for a host fault runs on this machine instead of failing the catalog', async () => {
  const ids = ['create-work-item', 'pipeline-gate-restart', 'claude-limit-list'];
  const ranHere: string[][] = [], remoteTries: string[] = [];
  const reads = mergeWriterReadsFixture({
    git: async args => args[0] === 'ls-tree' ? ids.map(id => `${id}.json`).join('\n') : '',
    trial: async (_commit, trialFiles, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (proofs.some(proof => proof.startsWith('e2e:'))) ranHere.push(proofs);
      return mergeTrialRunFixture({
        tests: { passed: 1, failed: [], files: trialFiles.length },
        e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })),
      } as unknown as MergeTrialRun);
    },
    gate: {
      root: '/nowhere', repository: 'o/r',
      catalogHosts: async () => ({
        hosts: [reading('gy-compute@worker-west-compute'), reading('gy-compute@worker-east-compute')],
        close: async () => {},
        run: async host => {
          remoteTries.push(host);
          throw new HostDroppedError(host, host.includes('msi') ? 'image send made no byte progress for 2 min' : 'shard 2 silent for 3.0 min with no CPU use or output');
        },
      }),
    },
  });
  const result = await batchGatePorts({ ...reads, git: reads.git! }, []).diagnose('b'.repeat(40));
  assert.ok(remoteTries.includes('gy-compute@worker-west-compute') && remoteTries.includes('gy-compute@worker-east-compute'), `every test machine was tried first: ${remoteTries}`);
  assert.deepEqual(result.failed, [], `the catalog passes: ${JSON.stringify(result.details)}`);
  assert.deepEqual(ranHere.flat().sort(), ids.map(id => `e2e:${id}`).sort(), 'every dropped case ran on this machine');
  assert.ok(result.shards?.some(shard => shard.host === 'local'), 'the shard is reported as run here');
});

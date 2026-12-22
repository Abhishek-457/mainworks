import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { HostDroppedError, type HostReading } from '../src/merge-writer/remote-shards.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5140: e2e:remote-catalog-shard-resolves failed on main. GY-5090 ran every shard the test machines
// dropped on this machine, including one dropped because its loader could not resolve a module; the
// local run passed, so the filed failure lost the missing specifier GY-3907 names. An unresolvable
// module is the shard's failure, not a host fault: the catalog fails and names it.

const reading = (name: string): HostReading => ({ name, cores: 8, busy: 0, steal: 0, celsius: 40, limit: 90, away: false });

test('unit:e2e-remote-catalog-shard-resolves-pinned — a catalog shard dropped because a module cannot be resolved fails the catalog naming it, not run here', async () => {
  const ranHere: string[] = [];
  const reads = mergeWriterReadsFixture({
    git: async args => args[0] === 'ls-tree' ? 'a.json\nb.json' : '',
    trial: async (_commit, files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      ranHere.push(...proofs.filter(proof => proof.startsWith('e2e:')));
      return mergeTrialRunFixture({ tests: { passed: 1, failed: [], files: files.length }, e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as MergeTrialRun);
    },
    gate: {
      root: '/nowhere', repository: 'o/r',
      catalogHosts: async () => ({
        hosts: [reading('gy-compute@box')], close: async () => {},
        run: async host => { throw new HostDroppedError(host, "Cannot find package 'not-installed-loader' imported from /work/"); },
      }),
    },
  });
  const result = await batchGatePorts({ ...reads, git: reads.git! }, []).diagnose('c'.repeat(40));
  assert.deepEqual(result.failed, ['e2e-catalog']);
  assert.match(result.details?.['e2e-catalog'] ?? '', /Cannot find package 'not-installed-loader'/);
  assert.deepEqual(ranHere, [], 'the shard does not run on this machine');
});

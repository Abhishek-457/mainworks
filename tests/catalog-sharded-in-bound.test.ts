import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateLimitMs, gateSummary, runDiagnostics, bootstrapGate } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { HostReading } from '../src/merge-writer/remote-shards.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-3874: the whole catalog took about 55 minutes in one trial on this machine, so GY-3816 raised its
// bound to 90 minutes and it still timed out. The daily run now splits the catalog's cases into shards
// placed on the ready test machines and this one, as a merge trial places its test-file shards, and
// the catalog is bounded by the 45-minute limit again.
// GY-3974: this machine, the slowest and busiest one, keeps only the cases a test machine cannot run.

const reading = (name: string): HostReading => ({ name, cores: 8, busy: 0, steal: 0, celsius: null, limit: 90, away: false });

test('integration:catalog-sharded-in-bound — the diagnostics split the catalog across two ready hosts and this machine, bounded by 45 minutes, and record the shards', async () => {
  const ids = Array.from({ length: 9 }, (_, index) => `case-${index + 1}`);
  const local: { cases: string[]; timeout: number | undefined }[] = [], remote: Record<string, string[]> = {};
  let deadline = 0;
  const reads = mergeWriterReadsFixture({
    // case-1 needs Docker, so only this machine can run it; the other eight may run anywhere.
    git: async args => args[0] === 'ls-tree' ? ids.map(id => `${id}.json`).join('\n') : args[1] === 'b'.repeat(40) + ':e2e/cases/case-1.json' ? '{"steps":[{"kind":"command","run":"docker run"}]}' : '',
    trial: async (_commit, files, item, ...rest) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (proofs.length) local.push({ cases: proofs, timeout: rest[6] as number | undefined });
      return mergeTrialRunFixture({ tests: { passed: 1, failed: [], files: files.length }, e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as MergeTrialRun);
    },
    gate: {
      root: '/nowhere', repository: 'o/r',
      catalogHosts: async (_commit, until) => {
        deadline = until;
        return { hosts: [reading('host-a'), reading('host-b')], close: async () => {},
          run: async (host, _index, cases) => {
            remote[host] = [...cases];
            return cases.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: proof === 'e2e:case-2' ? 1 : 0, ...(proof === 'e2e:case-2' ? { failingStep: 'step one failed' } : {}) }));
          } };
      },
    },
  });
  const started = Date.now();
  const ports = batchGatePorts({ ...reads, git: reads.git! }, []);
  const result = await ports.diagnose('b'.repeat(40));

  assert.equal(local.length, 1, 'this machine runs one lane of the catalog: its own case');
  assert.equal(local[0]!.timeout, gateLimitMs, 'the catalog is bounded by the 45-minute limit');
  assert.equal(gateLimitMs, 45 * 60_000);
  assert.ok(deadline - started <= gateLimitMs + 1_000 && deadline - started >= gateLimitMs - 1_000, 'the remote shards share the 45-minute deadline');
  assert.deepEqual(local[0]!.cases, ['e2e:case-1'], 'the case needing Docker runs on this machine and nowhere else');
  assert.ok(remote['host-a']?.length && remote['host-b']?.length, 'each host runs cases');
  const all = [...local[0]!.cases, ...remote['host-a']!, ...remote['host-b']!];
  assert.deepEqual([...all].sort(), ids.map(id => `e2e:${id}`).sort(), 'every case runs exactly once');
  assert.deepEqual(result.failed, ['e2e:case-2'], 'a remote shard’s failing case is the diagnostics’ failure');
  assert.equal(result.details?.['e2e:case-2'], 'step one failed');
  assert.deepEqual(result.shards?.map(shard => shard.cases).reduce((sum, count) => sum + count, 0), ids.length);
  assert.deepEqual(new Set(result.shards?.map(shard => shard.host)), new Set(['host-a', 'host-b', 'local']));

  const record = { ...bootstrapGate('o/r', 'b'.repeat(40)), verified: 'b'.repeat(40) };
  await runDiagnostics({ now: Date.now, file: async () => ({ key: 'GY-1' }), diagnose: async () => result } as never, record);
  assert.deepEqual(record.diagnosticsRun?.shards, result.shards, 'the day’s run records its shards');
  assert.deepEqual(gateSummary(record)?.diagnostics?.shards, result.shards, 'master status shows where the catalog ran');
  assert.ok(record.diagnosticsAt, 'the catalog run finishes and is recorded');
});

test('integration:catalog-sharded-in-bound — with no host added, this machine runs the whole catalog within 45 minutes', async () => {
  let timeout: number | undefined, cases: string[] = [];
  const reads = mergeWriterReadsFixture({
    git: async args => args[0] === 'ls-tree' ? 'smoke.json\nother.json' : '',
    trial: async (_commit, files, item, ...rest) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (proofs.length) { timeout = rest[6] as number | undefined; cases = proofs; }
      return mergeTrialRunFixture({ tests: { passed: 1, failed: [], files: files.length }, e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as MergeTrialRun);
    },
  });
  const result = await batchGatePorts({ ...reads, git: reads.git! }, []).diagnose('b'.repeat(40));
  assert.deepEqual(result.failed, []);
  assert.equal(timeout, gateLimitMs);
  assert.deepEqual(cases.sort(), ['e2e:other', 'e2e:smoke']);
});

/** The diagnostics over a repository declaring `config`, whose catalog holds `ids`, with `hosts` ready test machines; this machine's lane in `local`, each host's shard in `remote`, every shard answering no result for its cases. */
async function placed(config: string, ids: readonly string[], hosts = 2) {
  const local: string[] = [], remote: Record<string, string[]> = {};
  const reads = mergeWriterReadsFixture({
    git: async args => args[0] === 'ls-tree' ? ids.map(id => `${id}.json`).join('\n') : args[1]?.endsWith(':mainworks.json') ? config : args[0] === 'show' ? Promise.reject(new Error('fatal: path does not exist')) : '',
    trial: async (_commit, files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      local.push(...proofs);
      return mergeTrialRunFixture({ tests: { passed: 1, failed: [], files: files.length }, e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as MergeTrialRun);
    },
    gate: {
      root: '/nowhere', repository: 'o/r',
      catalogHosts: async () => ({ hosts: ['host-a', 'host-b'].slice(0, hosts).map(reading), close: async () => {},
        run: async (host, _index, cases) => {
          if (!cases.length) throw new Error('run-shard refuses an empty shard');
          remote[host] = [...cases];
          return [];
        } }),
    },
  });
  const result = await batchGatePorts({ ...reads, git: reads.git! }, []).diagnose('b'.repeat(40));
  return { local, remote, result };
}

test('integration:catalog-sharded-in-bound — a Compose-bound case and every case falling back to the only Compose application stay on this machine, and no shard is sent', async () => {
  // GY-5086: the catalog places Compose cases as the merge trial does (remote-shards.ts `servedApplication`): a case bound to one, or falling back to the only declared application with no serve, as hello-huck/huck's pm cases do.
  const config = JSON.stringify({ delivery: { mode: 'local', applications: [{ id: 'app', kind: 'compose', file: 'compose.json', service: 'web', port: 3000 }], cases: { 'compose-case': 'app' } } });
  const { local, remote, result } = await placed(config, ['compose-case', 'falls-back', 'left-out']);
  assert.deepEqual(local, ['e2e:compose-case', 'e2e:falls-back', 'e2e:left-out'], 'the Compose-bound case and the ones falling back to the only Compose application run on this machine');
  assert.deepEqual(remote, {}, 'no shard is sent: a compute host has no Docker');
  assert.deepEqual(result.failed, []);
});

test('integration:catalog-sharded-in-bound — a case the shard leaves out is no failure, and an empty shard goes to no host', async () => {
  const config = JSON.stringify({ delivery: { mode: 'local', applications: [{ id: 'site', kind: 'static', directory: 'public', build: null }], cases: { 'bound': 'site' } } });
  const { local, remote, result } = await placed(config, ['left-out'], 1);
  assert.deepEqual(local, [], 'a static application\'s case runs anywhere');
  assert.deepEqual(Object.values(remote), [['e2e:left-out']], 'one host runs the case and the empty shard is sent nowhere');
  assert.deepEqual(result.failed, [], 'a case the shard leaves out is no failure');
});

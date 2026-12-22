import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const repository = 'owner/project';
const appTest = 'tests/app.test.ts';

test('integration:diagnostic-failure-clears-on-pass — a diagnostics failure leaves the gate record once the post-verify sweep or the batch gate passes it on a later verified commit; a check still failing stays', async () => {
  const cases = (ids: string[]) => Object.fromEntries(ids.map(id => [`e2e/cases/${id}.json`, JSON.stringify({ id, steps: [] })]));
  const { root: checkout, head: before } = await gitRepo({ label: 'diagnostic-failure-clears-on-pass', origin: true, files: {
    'mainworks.json': JSON.stringify({ gate: { core: ['smoke'] } }), ...cases(['smoke', 'board', 'stuck']) } });
  const commit = async (content: string) => {
    await writeFile(join(checkout, 'app.ts'), content);
    git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', content); git(checkout, 'push', '-q', 'origin', 'HEAD:main');
    return git(checkout, 'rev-parse', 'HEAD');
  };
  const broken = await commit('export const broken = true;\n');
  const file = gateRecordPath(checkout), now = Date.now();
  await writeGateRecord(file, { ...bootstrapGate(repository, before), diagnosticsAt: new Date(now).toISOString() });
  let tip = broken, fixed = '';
  const filed: string[] = [];
  const reads = mergeWriterReadsFixture({
    now: () => now, fetch: async () => tip, holds: async () => true, gate: { root: checkout, repository },
    git: async (args, extra) => execFileSync('git', ['-C', checkout, ...args], { env: { ...env, ...extra }, encoding: 'utf8' }),
    trial: async (sha, files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs), sweep = !!item.localOnly || !!item.rerun, healed = sha === fixed;
      // The batch gate passes smoke on both commits; the sweep found it failing on the broken one and omits it on the fixed one.
      const red = healed ? ['e2e:stuck'] : sweep ? ['e2e:smoke', 'e2e:board', 'e2e:stuck'] : [];
      const ran = proofs.filter(proof => !(healed && sweep && proof === 'e2e:smoke'));
      const testRed = files.length && !healed ? [appTest] : [];
      return mergeTrialRunFixture({
        tests: { passed: files.length - testRed.length, failed: testRed, files: files.length },
        groups: files.length ? [{ files: [appTest], status: testRed.length ? 1 : 0, signal: null, failed: testRed }] : undefined,
        e2e: ran.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: red.includes(proof) ? 1 : 0 })),
      } as unknown as Partial<MergeTrialRun>);
    },
    push: async () => { throw new Error('the sweep never reverts'); },
    createWork: async (_input, key) => { filed.push(key); return { key: 'GY-90' }; },
  });
  const cycle = { state: emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as never), effects: { mergeWriter: reads } as never,
    snapshot: { work: [], now: new Date(now).toISOString() } as never, performed: [], now: () => now, log: () => {} };
  const step = async () => { const run = await batchGateStep(cycle); await run!.gate; await run!.diagnostics; };

  // The gate verifies the broken commit, then its sweep records four failures.
  await step(); await step();
  let record = readGateRecord(file)!;
  assert.equal(record.verified, broken);
  assert.deepEqual(Object.keys(record.diagnosticFailures ?? {}).sort(), ['e2e:board', 'e2e:smoke', 'e2e:stuck', `test:${appTest}`]);

  // The fix lands: the gate verifies it passing smoke, and its sweep passes the test and board while stuck still fails.
  fixed = tip = await commit('export const broken = false;\n');
  await step(); await step();
  record = readGateRecord(file)!;
  assert.equal(record.verified, fixed);
  assert.equal(record.swept, fixed);
  assert.deepEqual(record.lastOutcome?.cases, { smoke: 'pass' }, 'the batch gate passed smoke on the fixed commit');
  assert.deepEqual(Object.keys(record.diagnosticFailures ?? {}), ['e2e:stuck'], 'the passing test, the sweep-passed case and the gate-passed case leave; the case still failing stays');
  assert.equal(record.diagnosticFailures!['e2e:stuck']!.commit, fixed, 'recorded against the newer commit it still fails on');
});

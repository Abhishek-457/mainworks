import { join } from 'node:path';
import { batchGatePorts } from '../../src/daemon/cycle-batch-gate.js';
import type { MergeWriterReads } from '../../src/daemon/cycle-merge-writer.js';
import { daemonStateSchema } from '../../src/daemon/state.js';
import { runTrialE2eGroup } from '../../src/merge-writer/e2e-trial.js';
import type { MergeTrialRun } from '../../src/merge-writer/executor.js';
import { commandApplication } from '../../src/merge-writer/serve-head.js';
import { casesKeepGoing } from '../../src/merge-writer/trial.js';
import { gateTrialKey } from '../../src/merge-writer/trial-load.js';
import { keepGoingVariable } from '../../src/e2e/runner.js';
import type { GateRecord } from '../../src/batch-gate.js';
import { git } from './git-repo.js';
import { gateWorld, passingTrial, type Land } from './gate-world.js';
import { workFixture } from './work-fixture.js';

// GY-5608: a batch gate world whose e2e case `page` runs real test files in command steps. Each step runs `node --test` on
// its own test file in a checkout of the commit the gate trials, through the e2e trial runner a gate trial uses, with the
// keep-going setting the trial applies to that trial's key.

const testFile = (name: string) => `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${name} } from '../src/${name}.ts';\ntest('${name}', () => assert.equal(${name}, 1));\n`;
const command = (name: string, run: string) => ({ kind: 'command', name, run, timeoutSeconds: 60 });

export const stepCase = {
  id: 'page', title: 'A page whose steps run test files', target: 'any', required: true,
  steps: [
    command('the page builds', 'true'),
    command('module a works', 'node --test tests/a.test.ts'),
    command('module b works', 'node --test tests/b.test.ts'),
    command('module c works', 'node --test tests/c.test.ts'),
    command('the page reads ok', 'grep -q ok docs/page.md'),
  ],
};

export const work = (n: number, proofs: string[] = []) => workFixture({ id: `work-${n}`, key: `GY-${n}`, title: `GY-${n}`, description: `GY-${n}`, criteria: [{ id: 'AC-1', text: 'works', proofs }], mergeLedger: null });

/** A world past the verified base whose `change` lands merges GY-1.. in order; GY-1 binds the case so the gate runs it. */
export async function stepGateWorld(label: string, change: (land: Land) => Promise<unknown>) {
  const yard = await gateWorld(label, {
    files: {
      'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n', 'src/c.ts': 'export const c = 1;\n',
      'tests/a.test.ts': testFile('a'), 'tests/b.test.ts': testFile('b'), 'tests/c.test.ts': testFile('c'),
      'docs/page.md': 'ok\n', 'e2e/cases/page.json': JSON.stringify(stepCase, null, 2),
    },
    change,
  });
  const { coordinator } = yard;
  const state = daemonStateSchema.parse({ version: 1, url: 'https://mainworks.example', repository: yard.repository });
  const gateRuns: string[] = [], revertTrials: string[] = [], pushes: string[] = [];
  let checkouts = 0;
  const reads = yard.reads({
    now: Date.now,
    trial: async (commit, _files, item) => {
      (item.key === gateTrialKey ? gateRuns : revertTrials).push(commit);
      const proofs = item.criteria.flatMap(criterion => criterion.proofs).filter(proof => proof.startsWith('e2e:'));
      if (!proofs.length) return passingTrial;
      const worktree = join(yard.base, `checkout-${++checkouts}`);
      git(coordinator, 'worktree', 'add', '-q', '--detach', worktree, commit);
      const env = { PATH: process.env.PATH ?? '' };
      const e2e = await runTrialE2eGroup(commandApplication({ command: 'true', url: 'http://127.0.0.1:1', readySeconds: 1 }), proofs, {
        worktree, mergeSha: commit, proofs, env: casesKeepGoing({ key: item.key }) ? { ...env, [keepGoingVariable]: '1' } : env,
        scratch: worktree, budgetMs: 60_000, holds: async () => true, log: () => {} }, 'http://127.0.0.1:1');
      return { ...passingTrial, e2e } as unknown as MergeTrialRun;
    },
    push: async (commit, baseTip) => {
      git(coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${commit}:refs/heads/main`);
      pushes.push(commit);
      return 'pushed' as const;
    },
    createWork: async () => ({ key: 'GY-99' }),
  }) as MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> };
  const record: GateRecord = yard.bootstrap();
  const logs: string[] = [];
  const ports = { ...batchGatePorts(reads, [work(1, ['e2e:page']), work(2), work(3), work(4)], () => record.verified, state), checkpoint: async () => {}, log: (line: string) => logs.push(line) };
  const merges = git(coordinator, 'log', '--first-parent', '--format=%H', `${yard.verified}..${yard.tip}`).trim().split('\n').reverse();
  return { yard, record, ports, gateRuns, revertTrials, pushes, merges, logs };
}

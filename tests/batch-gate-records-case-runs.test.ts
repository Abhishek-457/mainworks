import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { api } from './helpers/api.js';
import type { Principal } from '../src/model.js';
import { loadCase, syncCases } from '../src/e2e/case.js';
import { recordGateE2eRuns } from '../src/daemon/catalog-shards.js';
import type { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { mainworksRepository } from '../src/scenarios.js';

// GY-5024: the batch gate recorded none of its case runs on a registry no `e2e sync` had filled:
// every run answered "Scenario X is not registered". The gate now registers the case it ran, as
// its commit defines it, when the registry lacks it.

const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'coordinator', role: 'coordinator' };
const tokens = new Map([[operator.id, `operator-${'a'.repeat(32)}`], [coordinator.id, `coordinator-${'b'.repeat(32)}`]]);
let url: string, engine: Engine;
useTestStore('batch-gate-records-case-runs', { repository: mainworksRepository, credentials: [...tokens].map(([id, token]) => ({ ...(id === operator.id ? operator : coordinator), token })) }, ctx => { ({ url, engine } = ctx); });

const gitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (cwd: string, args: string[]) => new Promise<string>((resolve, reject) =>
  execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...gitEnv } }, (error, stdout) => error ? reject(error) : resolve(String(stdout))));
const call = (actor: Principal, path: string, body?: unknown, key?: string) => api(url, tokens.get(actor.id)!, path, { body, key });

test('unit:batch-gate-records-case-runs — a gate run of a shipped case is recorded on a fresh registry with no e2e sync', async () => {
  // The gate commit carries the shipped smoke case, its drop-in steps included.
  const repo = await temporaryDirectory('gy-5024-repo');
  await mkdir(join(repo, 'e2e/cases'), { recursive: true });
  await cp('e2e/cases/smoke.json', join(repo, 'e2e/cases/smoke.json'));
  await cp('e2e/cases/smoke.d', join(repo, 'e2e/cases/smoke.d'), { recursive: true });
  await git(repo, ['init', '-q', '-b', 'main']);
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-q', '-m', 'gate commit']);
  const commit = (await git(repo, ['rev-parse', 'HEAD'])).trim();

  engine.gitRunner = gitRunnerFor(repo);
  const before = await call(operator, 'scenarios');
  assert.ok(!before.body.some((scenario: { id: string }) => scenario.id === 'smoke'), 'the registry starts without the smoke case');

  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  let now = Date.parse('2026-12-06T00:00:00Z');
  try {
    const reads = { now: () => now++, git: (args: string[]) => git(repo, args), recordCaseRun: async (id: string, body: unknown, key: string) => {
      const recorded = await call(coordinator, `scenarios/${encodeURIComponent(id)}/runs`, body, key);
      if (recorded.status !== 200) throw new Error(recorded.body?.error ?? `HTTP ${recorded.status}`);
      return recorded.body;
    } };
    await recordGateE2eRuns(reads, commit, [
      { proof: 'e2e:smoke', case: 'smoke', executed: 1, failed: 0, target: 'http://127.0.0.1:9', durationMs: 1200 },
      { proof: 'e2e:smoke', case: 'smoke', executed: 1, failed: 1, target: 'http://127.0.0.1:9', durationMs: 900, failingStep: 'step 2 open: 500', failedStep: { index: 1, name: 'open', reason: '500' } },
    ]);
  } finally { console.error = original; }
  assert.deepEqual(errors, [], 'no run fails to record');

  const tests = await call(operator, 'tests');
  assert.equal(tests.status, 200);
  const smoke = tests.body.cases.find((entry: { id: string }) => entry.id === 'smoke');
  assert.ok(smoke, 'the smoke case is on the Tests page');
  const gateRuns = (await call(operator, 'tests/smoke/runs')).body.runs.filter((run: { environment: string }) => run.environment === 'batch-gate');
  assert.deepEqual(gateRuns.map((run: { result: string }) => run.result).sort(), ['fail', 'pass']);
  assert.ok(gateRuns.every((run: { sha: string }) => run.sha === commit));

  // The revision the gate registered is exactly what e2e sync registers from the same files.
  const synced = await syncCases(async (path, body, key) => (await call(operator, path, body, key)).body, [await loadCase(repo, 'e2e/cases/smoke.json')]);
  assert.deepEqual(synced, [{ id: 'smoke', revision: 1, change: 'unchanged' }]);
});

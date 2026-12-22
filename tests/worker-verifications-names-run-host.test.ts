import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { runWorkerCheck } from '../src/merge-writer/worker-check.js';
import { runWorkerVerification } from '../src/merge-writer/worker-verification.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { verificationQueue } from '../src/server/worker-verification-queue.js';
import { slotsDirectoryVariable, writeMachines } from '../src/master/verification-slots.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { until } from './helpers/until.js';
import type { Engine } from '../src/engine.js';
import type { Work } from '../src/model.js';
import type { runTrial } from '../src/merge-writer/trial.js';

// GY-5187 AC-2: lead status workerVerifications names the machine each verification runs on
// (the remote test machine when offloaded, not the worktree's host; the local machine when run here).

const worker = { id: 'worker', role: 'worker' as const }, operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
const credentials = [
  { ...worker, token: 'worker-test-token' },
  { id: 'host', role: 'coordinator' as const, token: 'host-test-token' },
  { id: 'master', role: 'operator-agent' as const, token: 'master-test-token' },
];
let engine: Engine, url = '';
useTestStore('worker-verifications-names-run-host', { leaseSeconds: 600, principals: [operator, ...credentials], credentials }, ctx => { ({ engine, url } = ctx); engine.gitRunner = null; });

const build = 'gy-compute@worker-east-compute';
const machines = (slots: string, busy: number, hostBusy: number) => writeMachines(slots, [
  { name: 'build-host', local: true, away: false, cores: 24, busy, celsius: 40 },
  { name: build, away: false, cores: 32, busy: hostBusy, celsius: 40 },
]);

test('e2e:create-work-item — lead status workerVerifications names the machine each verification runs on (GY-5187)', async t => {
  const root = await temporaryDirectory('wv-host-world', process.cwd());
  const slots = join(root, 'heavy-jobs');
  mkdirSync(slots, { recursive: true });
  const restore = patchEnv({ [slotsDirectoryVariable]: slots });
  const prevWait = verificationQueue.waitMs;
  verificationQueue.waitMs = 30_000;
  t.after(() => { verificationQueue.waitMs = prevWait; restore(); });

  const coordinator = await temporaryDirectory('coordinator', root);
  await gitRepo({ root: coordinator, files: { 'a.ts': 'export const a = 1;\n' } });
  git(coordinator, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  let work = await lifecycle(engine, operator, { type: 'bug', title: 'Check run host', criteria: [{ id: 'AC-1', text: 'Runs', proofs: ['e2e:create-work-item'] }] }, { claim: worker });
  const branch = `mainworks/${work.key.toLowerCase()}-1`, repository = join(root, 'worker');
  git(coordinator, 'worktree', 'add', '-qb', branch, repository);
  const head = git(repository, 'rev-parse', 'HEAD');
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'build-host', path: repository, branch }, randomUUID()) as Work;

  // A release that comes before the run reaches its gate is kept, so no request waits out the queue.
  let opened = 0;
  const waiting: (() => void)[] = [];
  const releaseTrial = () => { const next = waiting.shift(); if (next) next(); else opened++; };
  t.after(() => { while (waiting.length) waiting.shift()!(); });
  const trialGate = () => opened ? (opened--, Promise.resolve()) : new Promise<void>(resolve => { waiting.push(resolve); });
  const mutate = (path: string, data: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body: data });
  const pending = async () => (await apiOk(url, 'host-test-token', 'work-snapshot')).workerVerifications as { key: string; host: string; state: string }[];

  const pump = workerVerificationPump(coordinator, () => 'build-host', mutate, () => root,
    request => runWorkerCheck({
      ...request,
      trial: (async (input: Parameters<typeof runTrial>[0]) => {
        await trialGate();
        return { build: 'pass' as const, tests: { passed: 1, failed: [] as string[], files: 1 }, durationMs: 1, logTail: `ran on ${input.trialHost ?? 'build-host'}` };
      }) as unknown as typeof runTrial,
    }),
    async (repo, item, input, baseBranch, parent, progress, options) => {
      let gated = false;
      return runWorkerVerification(repo, item, input, baseBranch, parent, progress, {
        ...options,
        run: async () => {
          if (!gated) { gated = true; await trialGate(); }
          throw new Error('stopped after host reported');
        },
      });
    });

  // 1. Lead well under its cores (4/24), test machine free (2/32): GY-5749 sends it there whatever the lead's load; workerVerifications.host names worker-east-compute.
  machines(slots, 4, 2);
  const remoteReq = apiOk(url, 'worker-test-token', `work/${work.id}/worker-verification`, { method: 'POST', body: { mode: 'check', check: 'test', head, epoch: 1 } });
  remoteReq.catch(() => {});
  await until(async () => (await pending()).length === 1, 'remote check queued', 2_000, 10);
  await pump();
  await until(async () => (await pending())[0]?.host === 'worker-east-compute', 'workerVerifications names worker-east-compute', 2_000, 10);
  const [remoteRow] = await pending();
  assert.equal(remoteRow!.state, 'running');
  assert.equal(remoteRow!.host, 'worker-east-compute');
  releaseTrial();
  await remoteReq;

  // 2. Test machine with no free cores (32/32): workerVerifications.host names build-host (this machine).
  machines(slots, 4, 32);
  const localReq = apiOk(url, 'worker-test-token', `work/${work.id}/worker-verification`, { method: 'POST', body: { mode: 'check', check: 'test', head, epoch: 1 } });
  localReq.catch(() => {});
  await until(async () => (await pending()).length === 1, 'local check queued', 2_000, 10);
  await pump();
  await until(async () => (await pending())[0]?.state === 'running', 'local check running', 2_000, 10);
  const [localRow] = await pending();
  assert.equal(localRow!.host, 'build-host');
  releaseTrial();
  await localReq;

  // 3. Verify mode above cores (64/24): workerVerifications.host names worker-east-compute too.
  machines(slots, 64, 2);
  const verifyReq = apiOk(url, 'worker-test-token', `work/${work.id}/worker-verification`, { method: 'POST', body: { mode: 'verify', head, epoch: 1 } });
  verifyReq.catch(() => {});
  await until(async () => (await pending()).length === 1, 'verify queued', 2_000, 10);
  await pump();
  await until(async () => (await pending())[0]?.host === 'worker-east-compute', 'verify workerVerifications names worker-east-compute', 2_000, 10);
  const [verifyRow] = await pending();
  assert.equal(verifyRow!.state, 'running');
  assert.equal(verifyRow!.host, 'worker-east-compute');
  releaseTrial();
  await verifyReq.catch(() => {});
});

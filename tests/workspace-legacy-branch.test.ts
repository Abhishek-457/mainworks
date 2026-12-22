import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { api } from './helpers/api.js';
import type { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { createWorktree } from '../src/cli/workspace-worktree.js';
import type { CliContext } from '../src/cli/context.js';
import type { Principal, Work } from '../src/model.js';

// GY-5620: items submitted before the GY-5025 rename keep a graphyard/gy-N-E branch. createWorktree
// reuses the submission's branch on rework, while validBranch accepted only mainworks/, so every
// rework launch of those in-flight items ended at the workspace reservation. The legacy prefix is
// accepted exactly as mainworks/ is; any other prefix is still refused.

const proof = 'e2e:workspace-legacy-branch';
const legacy = 'graphyard/gy-1-1', attempt = (root: string) => join(root, '.mainworks', 'worktrees', 'GY-1-1');
const operator: Principal = { id: 'operator', role: 'admin' };
const worker: Principal = { id: 'worker', role: 'worker' };
const credentials = [operator, worker].map(principal => ({ ...principal, token: `legacy-branch-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let engine: Engine, url: string;

useTestStore('workspace-legacy-branch', { leaseSeconds: 600, credentials }, ctx => { engine = ctx.engine; url = ctx.url; });

test(`${proof} — a graphyard/gy-N-E rework reserves, runs and releases its earlier hold exactly as mainworks/, while another prefix is refused`, { timeout: 120_000 }, async () => {
  const base = await realpath(await temporaryDirectory('workspace-legacy-branch'));
  const { root: checkout } = await gitRepo({ root: join(base, 'checkout'), files: { 'README.md': '# Fixture\n' } });
  git(checkout, 'remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const path = attempt(checkout);
  // The submitted head, on the pre-rename branch, held by its attempt's worktree when the rework starts.
  git(checkout, 'checkout', '-q', '-b', legacy);
  await writeFile(join(checkout, 'feature.txt'), 'the submitted work\n');
  git(checkout, 'add', 'feature.txt'); git(checkout, 'commit', '-q', '-m', 'the submitted head');
  const head = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'checkout', '-q', 'main');
  git(checkout, 'worktree', 'add', '-q', path, legacy);
  engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  const run = (actor: Principal, command: string, id: string | null, data: unknown) => engine.execute(actor, command as never, id, data, randomUUID());

  let work: Work = await run(operator, 'create', null, { type: 'bug', title: 'A rework on a pre-rename branch', criteria: [{ id: 'AC-1', text: 'The legacy branch rework runs', proofs: [proof] }] });
  work = await run(operator, 'ready', work.id, {});
  work = await run(worker, 'claim', work.id, {});
  const firstEpoch = work.epoch;
  // Any other prefix is still refused by the same reservation entry point.
  await assert.rejects(run(worker, 'workspace', work.id, { epoch: firstEpoch, host: 'test', path: join(checkout, 'other'), branch: 'feature/gy-1-1' }), /Invalid Mainworks branch name/);
  // Reserving and submitting on the pre-rename branch works as it does on mainworks/.
  work = await run(worker, 'workspace', work.id, { epoch: firstEpoch, host: 'test', path, branch: legacy });
  assert.deepEqual(work.workspaces.at(-1) && { epoch: work.workspaces.at(-1)!.epoch, branch: work.workspaces.at(-1)!.branch }, { epoch: firstEpoch, branch: legacy });
  work = await run(worker, 'submit', work.id, { epoch: firstEpoch, head });
  assert.equal(work.candidate?.branch, legacy, 'the submission is linked to the legacy branch');
  // The loop requests rework; a new attempt claims the item and reuses the submission's branch.
  work = await run(operator, 'rework', work.id, { reason: 'trial failed: the fixture needs the rework', previousWorkerStopped: true });
  work = await run(worker, 'claim', work.id, {});
  const reworkEpoch = work.epoch;
  assert.equal(reworkEpoch, firstEpoch + 1);
  // The earlier attempt's uncommitted work is the hold the reservation must release, not lose.
  await writeFile(join(path, 'wip.txt'), 'the earlier attempt\'s uncommitted work\n');
  const printed: any[] = [];
  const context = {
    args: [String(reworkEpoch)], repositoryRoot: () => checkout, individualHostId: () => 'test',
    api: async (route: string, body?: unknown, key?: string) => {
      const result = await api(url, token(worker), route, { body, key });
      if (result.status !== 200) throw new Error(result.body?.error ?? `HTTP ${result.status}`);
      return result.body;
    },
    print: (value: unknown) => printed.push(value),
  } as unknown as CliContext;
  const previous = process.cwd();
  try { process.chdir(checkout); await createWorktree(context, work); } finally { process.chdir(previous); }
  const built = printed[0] as { path: string; branch: string; epoch: number };
  assert.deepEqual({ path: built.path, branch: built.branch, epoch: built.epoch }, { path, branch: legacy, epoch: reworkEpoch }, 'the rework launches at its earlier worktree on the legacy branch');
  assert.equal(git(path, 'rev-parse', '--abbrev-ref', 'HEAD'), legacy, 'the reserved worktree holds the legacy branch');
  assert.equal(git(path, 'rev-parse', 'HEAD'), head, 'it starts from the registered submission head');
  assert.equal(git(path, 'status', '--porcelain'), '', 'the earlier hold was released clean');
  // The released hold is on the item\'s ledger, with the uncommitted diff it carried.
  const events = await api(url, token(operator), `events?work=${work.id}&view=rows&payload=details`).then(result => result.body as { kind: string; details?: { diff?: string } }[]);
  const preserved = events.find(event => event.kind === 'workspace.preserved');
  assert.ok(preserved, 'the earlier hold is recorded');
  assert.match(preserved!.details?.diff ?? '', /wip\.txt/, 'the uncommitted work was kept in the record');
  // Using the reserved legacy workspace: the worker commits and submits on the same branch.
  await writeFile(join(path, 'feature.txt'), 'the reworked change\n');
  git(path, 'add', 'feature.txt'); git(path, 'commit', '-q', '-m', 'the rework');
  const reworked = git(path, 'rev-parse', 'HEAD');
  work = await run(worker, 'submit', work.id, { epoch: reworkEpoch, head: reworked });
  assert.equal(work.submission?.epoch, reworkEpoch);
  assert.equal(work.candidate?.sha, reworked);
  assert.equal(work.candidate?.branch, legacy, 'the rework completes on the pre-rename branch');
  assert.equal(work.lease, null);
});

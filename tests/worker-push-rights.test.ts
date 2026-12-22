import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { git, gitRepo } from './helpers/git-repo.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { harnessDecision } from './helpers/harness-decision.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { sessionHarnessPlan, workerHarnessPlan } from '../src/master/harness.js';
import { parseLocalScopeDiff } from '../src/sync.js';
import type { Observation, Principal, Work } from '../src/model.js';
import { setTimeout as delay } from 'node:timers/promises';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-128: the recovery the control plane authorizes for an ejected or contaminated tip — reset
// the assigned branch to the reviewed head, sync it onto the base, push — must be executable by
// the worker session it dispatches. Each test is named for the proof it produces.
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const exec = promisify(execFile);
const branch = 'mainworks/gy-9-4';
const plan = workerHarnessPlan({ cliPath: launcher, branch, baseBranch: 'main', credentialHome: '/home/x/.config/mainworks' });
const decision = (command: string, rules = plan) => harnessDecision(rules, command).decision;

/** How a worker restores its contaminated branch: fetch, reset to the reviewed head, sync, restore-branch, complete. */
const branchRestoration = (input: { cliPath: string; key: string; epoch: number; reviewedHead: string }) => {
  const cli = `node ${input.cliPath}`;
  return ['git fetch origin', `git reset --hard ${input.reviewedHead}`, `${cli} sync ${input.key}`, `${cli} restore-branch ${input.key} ${input.epoch}`, `${cli} complete ${input.key} ${input.epoch} --head`];
};

test('unit:worker-may-force-with-lease-its-own-branch — the worker restores its assigned branch with a lease push only through restore-branch; every raw force, lease, deletion and base-branch push is denied', () => {
  const cli = `node ${launcher}`;
  // The one rewrite the worker may make: restore-branch, the CLI's lease push of the branch
  // registered for its live lease. A glob cannot limit a raw lease push to one ref, and a Claude
  // worker runs under bypassPermissions, where anything not denied runs; so every raw one is denied.
  assert.equal(decision(`${cli} restore-branch GY-9 4`), 'allow');
  assert.ok(plan.allow.some(entry => entry.rule === `Bash(${cli} restore-branch:*)`));
  assert.deepEqual(plan.allow.filter(entry => /--force/.test(entry.rule)), [], 'no raw force or lease push is allowed');
  // The ordinary pushes of its branch are unchanged.
  for (const command of [`git push origin ${branch}`, `git push -u origin ${branch}`, `git push origin HEAD:${branch}`]) assert.equal(decision(command), 'allow', command);
  // A force push in any spelling is denied, on the assigned branch too.
  for (const command of [`git push --force origin ${branch}`, `git push origin ${branch} --force`, `git push -f origin ${branch}`, `git push origin ${branch} -f`,
    `git push origin +${branch}`, `git push origin +HEAD:${branch}`, `git push --force-with-lease --force origin ${branch}`, `git push --force-if-includes --force-with-lease origin ${branch}`])
    assert.equal(decision(command), 'deny', command);
  // A lease push of any ref, the assigned one included, is refused outright — never merely unmatched.
  for (const command of [`git push --force-with-lease origin ${branch}`, 'git push --force-with-lease origin mainworks/gy-7-1', 'git push --force-with-lease origin HEAD:mainworks/gy-7-1',
    `git push --force-with-lease origin ${branch}:mainworks/gy-7-1`, `git push --force-with-lease origin ${branch} mainworks/gy-7-1`, `git push origin ${branch} --force-with-lease`,
    'git push --force-with-lease=mainworks/gy-7-1:abc origin mainworks/gy-7-1', `git push --force-with-lease=refs/heads/${branch}:abc origin HEAD:refs/heads/${branch}`])
    assert.equal(decision(command), 'deny', command);
  // Deleting or mirroring refs: denied in every form, the empty-source refspec included.
  for (const command of ['git push --mirror origin', 'git push --all origin', `git push origin --delete ${branch}`, `git push -d origin ${branch}`, `git push origin -d mainworks/gy-7-1`,
    `git push origin :${branch}`, 'git push origin :mainworks/gy-7-1', 'git push origin :refs/heads/release', 'git push origin :hot-fix'])
    assert.equal(decision(command), 'deny', command);
  // The spellings git also accepts: abbreviated long options, bundled short flags, any empty-source
  // name, pruning, and a push behind git's global options (-C, -c).
  for (const command of ['git push origin :foo', 'git push --del origin foo', 'git push --de origin foo', 'git push --mirr origin', 'git push --m origin', 'git push --al origin',
    `git push --fo origin ${branch}`, `git push --force-w origin ${branch}`, `git push -uf origin ${branch}`, `git push -fu origin ${branch}`, `git push origin ${branch} -uf`, `git push -ud origin ${branch}`,
    "git push --pru origin 'refs/heads/*:refs/heads/*'", `git -C . push --force origin ${branch}`, `git -c k=v push --force origin ${branch}`, 'git -C . push origin :foo', 'git -C . push --del origin foo',
    'git -C /tmp/x push origin main', `git -C . push -f origin ${branch}`,
    // -d the way -f is matched: alone, first or last in a bundle, before or after the refs.
    `git push -fu origin ${branch}`, 'git push origin other -fu',
    'git push -du origin other', `git push origin ${branch} -d`, 'git push origin other -du', 'git push origin other -ud',
    'git -C . push -du origin other', `git -C . push origin ${branch} -d`, 'git -c k=v push origin other -ud', 'git -C . push -d origin other'])
    assert.equal(decision(command), 'deny', command);
  // The base branch: denied in every form, its full ref spelling and a lease push included.
  for (const command of ['git push origin main', 'git push --force-with-lease origin main', 'git push --force-with-lease origin HEAD:main', 'git push origin HEAD:main', 'git push -u origin main',
    `git push origin ${branch} main`, 'git push origin refs/heads/main', 'git push origin HEAD:refs/heads/main', 'git push --force-with-lease origin refs/heads/main', 'git push origin :main'])
    assert.equal(decision(command), 'deny', command);
  // A compound command is judged per part: a denied part denies the whole.
  assert.equal(decision(`git fetch origin && ${cli} restore-branch GY-9 4`), 'allow');
  assert.equal(decision(`${cli} restore-branch GY-9 4 && git push --force origin main`), 'deny');
  // The launched worker session carries the same push rules as the worktree file.
  const session = sessionHarnessPlan({ role: 'worker', kind: 'claude', branch, cliPath: launcher, repository: 'owner/project', baseBranch: 'main', credentialHome: '/home/x/.config/mainworks', credentialDirectories: ['/home/x/.config/mainworks'] });
  assert.equal(decision(`${cli} restore-branch GY-9 4`, session), 'allow');
  for (const command of [`git push --force origin ${branch}`, 'git push --force-with-lease origin mainworks/gy-7-1', 'git push origin :mainworks/gy-7-1']) assert.equal(decision(command, session), 'deny', command);
  // The restoration the rework reason carries is permitted command by command, with no human shell.
  const steps = branchRestoration({ cliPath: launcher, key: 'GY-9', epoch: 4, reviewedHead: 'f'.repeat(40) });
  assert.deepEqual(steps.map(step => decision(step)), steps.map(() => 'allow'), steps.join('\n'));
  assert.ok(steps.includes(`${cli} restore-branch GY-9 4`));
  assert.ok(!steps.some(step => /^git push/.test(step)), 'no raw push in the restoration');
});

// ---- A contaminated branch, restored end to end by the attempt a rework dispatches ------------
const operator: Principal = { id: 'push-rights-operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'push-rights-worker', role: 'worker', sessionKind: 'ai' };
const host: Principal = { id: 'push-rights-host', role: 'coordinator' };
const credentials = [operator, worker, host].map(principal => ({ ...principal, token: `push-rights-${principal.id}-${'x'.repeat(32)}` }));
let store: Store, engine: Engine, url: string, scratch: string;
useTestStore('worker-push-rights', { repository: 'owner/push-rights', principals: [operator, worker, host], credentials, builderCheck: 'required' }, async ctx => {
  scratch = await temporaryDirectory('push-rights');
  ({ store, engine, url } = ctx);
});

const identity = { GIT_AUTHOR_NAME: 'Push Rights', GIT_AUTHOR_EMAIL: 'push-rights@example.invalid', GIT_COMMITTER_NAME: 'Push Rights', GIT_COMMITTER_EMAIL: 'push-rights@example.invalid' };
const commit = (cwd: string, file: string, text: string, message: string) => { writeFileSync(join(cwd, file), `${text}\n`); git(cwd, 'add', '--', file); git(cwd, 'commit', '-q', '-m', message); };
const tokenOf = (principal: Principal) => credentials.find(entry => entry.id === principal.id)!.token;

test('integration:authorized-rework-is-executable — a rework over an ejected, contaminated tip is carried out by the dispatched attempt alone: reset, sync, lease push, complete', async () => {
  // The repository: main holds both items' files; this item owns src-own.txt, another src-foreign.txt.
  const seed = join(scratch, 'seed'), queue = join(scratch, 'queue'), attempt = join(scratch, 'attempt-2');
  const { origin } = await gitRepo({ root: seed, origin: true, files: { 'README.md': 'base\n', 'src-own.txt': 'own v0\n', 'src-foreign.txt': 'foreign v0\n' }, message: 'Seed' });

  let work: Work = await engine.execute(operator, 'create', null, { type: 'chore',  title: 'Contaminated rework', criteria: [{ id: 'AC-1', text: 'Own change', proofs: ['unit:own', 'e2e:fixture'] }] }, randomUUID());
  const foreign: Work = await engine.execute(operator, 'create', null, { type: 'chore',  title: 'Foreign unlanded', criteria: [{ id: 'AC-1', text: 'Foreign change', proofs: ['unit:foreign', 'e2e:fixture'] }] }, randomUUID());
  const itemBranch = `mainworks/${work.key.toLowerCase()}-1`, pr = 4128;
  // The observer reads the real origin, as the provider would: the PR head, the base tip and the diff between them.
  const observeOrigin = async () => {
    const head = git(seed, 'ls-remote', origin, `refs/heads/${itemBranch}`).split('\t')[0], base = git(seed, 'ls-remote', origin, 'refs/heads/main').split('\t')[0];
    git(seed, 'fetch', '-q', origin, `+refs/heads/*:refs/remotes/observed/*`);
    const scopeFiles = parseLocalScopeDiff(git(seed, 'diff', '--raw', '-M', '-z', '--no-abbrev', base, head), git(seed, 'diff', '--numstat', '-M', '-z', base, head));
    return { candidate: { sha: head, baseSha: base, pr, branch: itemBranch, author: worker.id }, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: true,
      files: scopeFiles.map(file => file.path), scopeFiles, baseTip: base, at: new Date().toISOString() } satisfies Observation;
  };
  // complete's head is read from the origin's own object store, which restore-branch just pushed it to.
  engine.gitRunner = gitRunnerFor(origin); engine.baseBranch = 'main';
  // The provider observation the control plane's sync job records for the submitted head.
  const observed = async () => { const latest = (await store.list()).find(item => item.id === work.id)!; return engine.observe(latest.id, latest.revision, await observeOrigin()); };

  // Epoch 1: the item's own change, reviewed at head R and submitted.
  work = await engine.execute(operator, 'ready', work.id, {}, randomUUID());
  work = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'push-rights-host', path: join(scratch, 'attempt-1'), branch: itemBranch }, randomUUID());
  git(seed, 'checkout', '-q', '-b', itemBranch);
  commit(seed, 'src-own.txt', 'own v1', 'GY-A: own change\n\nAC-1 — met: own change');
  const reviewed = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'push', '-q', 'origin', itemBranch);
  work = await engine.execute(worker, 'submit', work.id, { epoch: 1, pr }, randomUUID());
  work = await observed();
  assert.equal(work.candidate?.sha, reviewed);

  // The queue publishes a speculative tip onto the branch — carrying the other item's unlanded
  // commit — and then ejects it: the branch now holds content that is not this item's.
  git(scratch, 'clone', '-q', origin, queue);
  git(queue, 'checkout', '-q', '-b', 'mainworks/foreign', 'origin/main');
  commit(queue, 'src-foreign.txt', 'foreign v1 (unlanded)', `${foreign.key}: foreign change`);
  const unlanded = git(queue, 'rev-parse', 'HEAD');
  git(queue, 'checkout', '-q', '-b', 'tip', `origin/${itemBranch}`);
  git(queue, 'merge', '-q', '--no-edit', unlanded);
  const ejectedTip = git(queue, 'rev-parse', 'HEAD');
  git(queue, 'push', '-q', 'origin', `HEAD:${itemBranch}`);
  // …and the base moves on meanwhile.
  git(queue, 'checkout', '-q', '-B', 'main', 'origin/main');
  commit(queue, 'README.md', 'base moved', 'Another delivery lands');
  git(queue, 'push', '-q', 'origin', 'main');
  const base = git(queue, 'rev-parse', 'HEAD');

  // The authorized rework (the decision the approver approved applies as this command) and the attempt it dispatches.
  work = await engine.execute(operator, 'rework', work.id, { reason: `Ejected tip ${ejectedTip.slice(0, 12)} carries ${foreign.key}; restore to reviewed head ${reviewed.slice(0, 12)}`, previousWorkerStopped: true }, randomUUID());
  work = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
  assert.equal(work.epoch, 2);
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 2, host: 'push-rights-host', path: attempt, branch: itemBranch }, randomUUID());
  // The rework workspace starts from the branch as it stands: the contaminated tip.
  git(scratch, 'clone', '-q', origin, attempt);
  git(attempt, 'checkout', '-q', '-B', itemBranch, `origin/${itemBranch}`);
  assert.equal(git(attempt, 'rev-parse', 'HEAD'), ejectedTip);

  // The dispatched session's harness and environment: its own worker credential and nothing else.
  const harness = sessionHarnessPlan({ role: 'worker', kind: 'claude', branch: itemBranch, cliPath: launcher, repository: 'owner/push-rights', baseBranch: 'main', credentialHome: join(scratch, 'credentials'), credentialDirectories: [join(scratch, 'credentials')] });
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MAINWORKS_')));
  Object.assign(env, identity, { MAINWORKS_URL: url, MAINWORKS_TOKEN: tokenOf(worker) });
  const run = (command: string) => exec('bash', ['-c', command], { cwd: attempt, env, encoding: 'utf8' });

  // Without restore-branch there is no way through: a plain push is refused as non-fast-forward,
  // and every raw force or lease push is denied by the harness.
  git(attempt, 'reset', '-q', '--hard', reviewed);
  await assert.rejects(run(`git push origin ${itemBranch}`), /rejected|non-fast-forward|fetch first/);
  for (const command of [`git push --force origin ${itemBranch}`, `git push --force-with-lease origin ${itemBranch}`]) assert.equal(harnessDecision(harness, command).decision, 'deny', command);
  git(attempt, 'reset', '-q', '--hard', ejectedTip);
  // restore-branch pushes only the branch of the caller's live lease: from another branch, or for
  // an epoch this worker does not hold, it refuses and the remote is untouched.
  git(attempt, 'checkout', '-q', '-b', 'mainworks/elsewhere');
  await assert.rejects(run(`node ${launcher} restore-branch ${work.key} 2`), /Run restore-branch on/);
  git(attempt, 'checkout', '-q', itemBranch);
  await assert.rejects(run(`node ${launcher} restore-branch ${work.key} 1`), /lease|epoch/i);
  assert.equal(git(seed, 'ls-remote', origin, `refs/heads/${itemBranch}`).split('\t')[0], ejectedTip);

  // The restoration, exactly as the rework carries it: every step permitted by the worker's own
  // harness, run non-interactively in its worktree against the live control plane.
  const steps = branchRestoration({ cliPath: launcher, key: work.key, epoch: 2, reviewedHead: reviewed });
  const outputs: string[] = [];
  for (const step of steps) {
    assert.equal(harnessDecision(harness, step).decision, 'allow', `${step} is permitted to the worker session`);
    if (!/ complete /.test(step)) {
      const { stdout } = await run(step);
      outputs.push(stdout);
      continue;
    }
    // This fixture owns its host loop. The CLI still requests its required trial; only the
    // build-machine verdict is supplied by the test, through the real queue and pump.
    const head = git(attempt, 'rev-parse', 'HEAD');
    const before = (await store.list()).find(item => item.id === work.id)!;
    const untouched = async () => {
      const current = (await store.list()).find(item => item.id === work.id)!;
      assert.deepEqual(current.submission, before.submission, 'no verdict may submit the rework');
      assert.deepEqual(current.lease, before.lease, 'no verdict may end the worker lease');
      assert.equal(current.passedTrialCheck, undefined, 'only the requested passing verdict may record a pass');
    };
    const checked: string[] = [];
    let passed = false;
    const pump = workerVerificationPump(attempt, () => host.id,
      (path, body) => apiOk(url, tokenOf(host), path, { body }), () => scratch,
      undefined, undefined, async request => {
        assert.equal(request.head, head);
        assert.equal(request.work.key, work.key);
        checked.push(request.head);
        return { head: request.head, host: host.id, passed, failures: passed ? [] : ['fixture trial failed'], output: '' };
      });
    // First leave the actual final-head request unserved, reproducing the original wait.
    // Then return a failure and retry with a pass: neither absence nor failure can submit.
    for (passed of [false, true]) {
      const controller = new AbortController();
      let settled = false;
      const completing = exec(process.execPath, [launcher, 'complete', work.key, '2', '--head'],
        { cwd: attempt, env, encoding: 'utf8', timeout: 60_000, signal: controller.signal })
        .then(result => ({ ok: true as const, ...result }), error => ({ ok: false as const, stdout: String(error.stdout), stderr: String(error.stderr) }))
        .finally(() => { settled = true; });
      const deadline = Date.now() + 30_000;
      try {
        let queued;
        do {
          const { rows } = await store.pool.query('SELECT job, executor FROM worker_checks WHERE work_id = $1 AND ended_at IS NULL', [work.id]);
          queued = rows[0];
          if (queued) break;
          assert.equal(settled, false, JSON.stringify(await Promise.race([completing, Promise.resolve(null)])));
          assert.ok(Date.now() < deadline, 'complete must request its final-head trial');
          await delay(25);
        } while (!queued);
        assert.deepEqual(queued.job.input, { mode: 'trial', head, epoch: 2 });
        assert.equal(queued.job.work.id, work.id);
        assert.equal(queued.job.work.lease?.owner, worker.id);
        assert.equal(queued.job.work.lease?.epoch, 2);
        assert.equal(queued.executor, null, 'the request is unserved until this fixture pumps');
        await delay(100);
        assert.equal(settled, false, 'complete waits without a verdict');
        await untouched();
        while (!settled) {
          assert.ok(Date.now() < deadline, 'the fixture pump must settle complete');
          await pump();
          await delay(25);
        }
        const result = await completing;
        assert.match(result.stderr, /no passing trial check/);
        if (!passed) {
          assert.equal(result.ok, false);
          assert.match(result.stderr, /complete refused: the trial check failed/);
          await untouched();
        } else {
          assert.equal(result.ok, true, result.stderr);
          outputs.push(result.stdout);
        }
      } finally {
        controller.abort();
        await completing;
      }
    }
    assert.deepEqual(checked, [head, head], 'both verdicts belong only to the requested synced head');
    const current = (await store.list()).find(item => item.id === work.id)!;
    assert.equal(current.passedTrialCheck?.head, head);
    assert.equal(current.candidate?.author, worker.id);
    assert.equal(current.lastAssignment?.owner, worker.id);
  }
  const synced = JSON.parse(outputs[steps.findIndex(step => / sync /.test(step))]);
  assert.equal(synced.ok, true, JSON.stringify(synced.refused));
  assert.equal(synced.baseTip, base);
  const restored = JSON.parse(outputs[steps.findIndex(step => / restore-branch /.test(step))]);
  assert.deepEqual({ branch: restored.branch, replaced: restored.replaced, head: restored.head }, { branch: itemBranch, replaced: ejectedTip, head: synced.head });

  // A submitted candidate whose head holds only the item's own change, on the current base.
  work = (await store.list()).find(item => item.id === work.id)!;
  assert.equal(work.submission?.epoch, 2);
  assert.equal(work.lease, null, 'complete ended the lease');
  const head = git(seed, 'ls-remote', origin, `refs/heads/${itemBranch}`).split('\t')[0];
  assert.equal(work.candidate?.sha, head);
  assert.equal(work.candidate?.baseSha, base);
  assert.equal(git(attempt, 'rev-parse', 'HEAD'), head, 'the pushed head is the worker\'s synced head');
  git(seed, 'fetch', '-q', origin, `+refs/heads/*:refs/remotes/after/*`);
  assert.doesNotThrow(() => git(seed, 'merge-base', '--is-ancestor', base, head), 'the head is on the current base');
  assert.doesNotThrow(() => git(seed, 'merge-base', '--is-ancestor', reviewed, head), 'the head carries the reviewed change');
  assert.throws(() => git(seed, 'merge-base', '--is-ancestor', unlanded, head), 'the other item\'s unlanded commit is gone from the ancestry');
  assert.throws(() => git(seed, 'merge-base', '--is-ancestor', ejectedTip, head), 'the ejected tip is gone from the ancestry');
  assert.deepEqual(git(seed, 'diff', '--name-only', base, head).split('\n').filter(Boolean), ['src-own.txt']);
  assert.equal(git(seed, 'show', `${head}:src-foreign.txt`), 'foreign v0');
  assert.equal(git(seed, 'show', `${head}:src-own.txt`), 'own v1');
  assert.deepEqual(work.observation?.scopeFiles?.map(file => file.path), ['src-own.txt']);
});

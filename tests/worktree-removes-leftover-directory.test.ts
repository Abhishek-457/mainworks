import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { git, gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { workFixture } from './helpers/work-fixture.js';
import { dispatchLauncher, dispatchTokens } from './helpers/dispatch-fixture.js';

// GY-5326: GY-5025 epoch 17 failed on `fatal: '…/worktrees/GY-5025-17' already exists`, the state
// directory still under its former name at the time: an earlier crashed attempt left a directory on
// disk that git no longer registered as a worktree, and the worktree command let git refuse it,
// releasing the claim as a workspace failure. A directory git does not list, at the path the command
// is about to add, is the host's leftover: it is removed and the worktree is built. A directory git
// does list as a worktree is never touched.
// The real `worktree` command runs against a real repository; the stub stands for the control plane.
const run = promisify(execFile);
const proof = 'integration:worktree-leftover-directory';
const key = 'GY-1', branch = 'mainworks/gy-1-1';
const wip = 'another item\'s uncommitted work\n';
const item = workFixture({ key, epoch: 1, lease: { owner: 'worker-a', epoch: 1, expiresAt: new Date(Date.now() + 600_000).toISOString() } });

/** A repository whose other item GY-2 holds a registered session worktree with uncommitted work in it. */
async function repository() {
  const { root, head } = await gitRepo({ label: 'gy-5326-repo', files: { 'README.md': 'base\n' } });
  git(root, 'remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const other = join(root, '.mainworks', 'worktrees', 'GY-2-1');
  git(root, 'worktree', 'add', '-q', '-b', 'mainworks/gy-2-1', other, 'main');
  await writeFile(join(other, 'wip.txt'), wip);
  return { root, head, other, target: join(root, '.mainworks', 'worktrees', 'GY-1-1') };
}

/** The control plane the worktree command talks to: the leased item, and every POST it receives. */
async function controlPlane() {
  const posted: string[] = [];
  const { url, close } = await listen(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/status') return response.end(JSON.stringify({ actor: { id: 'worker-a', role: 'worker' }, repository: 'owner/project', now: new Date().toISOString() }));
    if (request.method === 'POST') { posted.push(request.url!); for await (const _chunk of request) { /* drain */ } return response.end(JSON.stringify(item)); }
    response.end(JSON.stringify(request.url === `/api/work/${item.key}` || request.url === `/api/work/${item.id}` ? item : [item]));
  });
  const env: NodeJS.ProcessEnv & { MAINWORKS_URL: string } = { ...process.env, MAINWORKS_URL: url, MAINWORKS_TOKEN: dispatchTokens.worker, MAINWORKS_HOST_ID: 'machine-a' };
  delete env.MAINWORKS_TOKEN_FILE; delete env.MAINWORKS_REQUEST_ID;
  return { env, posted, close };
}

/** `worktree GY-1 1` in `root`, as the launcher runs it: what it printed, or the refusal's stderr. */
async function claim(env: NodeJS.ProcessEnv, root: string) {
  return run(process.execPath, [dispatchLauncher, 'worktree', key, '1'], { cwd: root, env }).then(
    ({ stdout }) => ({ printed: JSON.parse(stdout) as { path: string; branch: string; epoch: number }, stderr: '' }),
    (error: { stderr: string }) => ({ printed: null, stderr: error.stderr }));
}

/** The other item's registered worktree is exactly as the fixture left it, and git still lists it. */
function registeredUntouched(root: string, other: string) {
  assert.ok(git(root, 'worktree', 'list', '--porcelain').includes(`worktree ${other}\n`), 'git still lists the other item\'s worktree');
  assert.equal(git(other, 'rev-parse', '--abbrev-ref', 'HEAD'), 'mainworks/gy-2-1', 'the other item\'s worktree keeps its branch');
  assert.equal(readFileSync(join(other, 'wip.txt'), 'utf8'), wip, 'the other item\'s uncommitted work stays');
}

/** What a built GY-1 epoch 1 worktree looks like: on the item's branch at `head`, holding git's checkout and nothing of a leftover. */
function built(root: string, target: string, head: string, posted: string[]) {
  assert.equal(git(target, 'rev-parse', '--abbrev-ref', 'HEAD'), branch, 'the worktree is on the item\'s branch');
  assert.equal(git(target, 'rev-parse', 'HEAD'), head, 'the worktree starts from the base head');
  assert.deepEqual(readdirSync(target).sort(), ['.git', 'README.md'], 'the checkout holds what git wrote and none of the leftover');
  assert.deepEqual(posted, [`/api/work/${item.id}/workspace`], 'the workspace is reserved and the claim is never released: the attempt is not spent');
  assert.ok(git(root, 'worktree', 'list', '--porcelain').includes(`worktree ${target}\n`), 'git lists the new worktree');
}

test(`${proof} — a directory a crashed attempt left at the fresh path is removed and the worktree is built`, async () => {
  const { root, head, other, target } = await repository();
  await mkdir(join(target, 'half-written'), { recursive: true });
  await writeFile(join(target, 'left-behind.txt'), 'from the crashed attempt\n');
  const plane = await controlPlane();
  try {
    const { printed, stderr } = await claim(plane.env, root);
    assert.ok(printed, `the command succeeds: ${stderr}`);
    assert.equal(printed!.path, target, 'the worktree is where the launcher expects it');
    built(root, target, head, plane.posted);
    assert.equal(existsSync(join(target, 'left-behind.txt')), false, 'the leftover is gone');
    registeredUntouched(root, other);
  } finally { await plane.close(); }
});

test(`${proof} — the crashed attempt's own registered worktree, prunable once its .git is gone, is taken over and the branch keeps its commit`, async () => {
  const { root, other, target } = await repository();
  // What a killed `git worktree add` leaves: git's record of the worktree, and a directory whose .git file never got written.
  git(root, 'worktree', 'add', '-q', '-b', branch, target, 'main');
  await rm(join(target, '.git'));
  await writeFile(join(target, 'left-behind.txt'), 'from the crashed attempt\n');
  assert.match(git(root, 'worktree', 'list', '--porcelain'), new RegExp(`worktree ${target}\\nHEAD [0-9a-f]+\\nbranch refs/heads/${branch}\\nprunable `), 'git still records the crashed worktree, as prunable');
  const tip = git(root, 'rev-parse', branch), head = git(root, 'rev-parse', 'main');
  const plane = await controlPlane();
  try {
    const { printed, stderr } = await claim(plane.env, root);
    assert.ok(printed, `the command succeeds: ${stderr}`);
    assert.equal(printed!.path, target);
    built(root, target, head, plane.posted);
    assert.equal(git(root, 'rev-parse', branch), tip, 'the branch ref never moved');
    registeredUntouched(root, other);
  } finally { await plane.close(); }
});

test(`${proof} — a plain file at the path goes the same way`, async () => {
  const { root, head, other, target } = await repository();
  await mkdir(join(root, '.mainworks', 'worktrees'), { recursive: true });
  await writeFile(target, 'not a directory\n');
  const plane = await controlPlane();
  try {
    const { printed, stderr } = await claim(plane.env, root);
    assert.ok(printed, `the command succeeds: ${stderr}`);
    built(root, target, head, plane.posted);
    registeredUntouched(root, other);
  } finally { await plane.close(); }
});

test(`${proof} — a directory git lists as a worktree is never removed: the add fails as before and the claim is released as a workspace failure`, async () => {
  const { root, target } = await repository();
  git(root, 'worktree', 'add', '-q', '--detach', target, 'main');
  await writeFile(join(target, 'keep.txt'), 'a registered worktree\'s file\n');
  const plane = await controlPlane();
  try {
    const { printed, stderr } = await claim(plane.env, root);
    assert.equal(printed, null, 'the command refuses');
    assert.match(stderr, new RegExp(`Git worktree creation failed: .*fatal: '${target}' already exists\\. The claim was released as a workspace failure, so the attempt costs nothing`));
    assert.ok(git(root, 'worktree', 'list', '--porcelain').includes(`worktree ${target}\n`), 'git still lists the worktree');
    assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'a registered worktree\'s file\n', 'its files stay');
    assert.deepEqual(plane.posted, [`/api/work/${item.id}/workspace`, `/api/work/${item.id}/release`], 'the claim is released as a workspace failure, costing no attempt');
  } finally { await plane.close(); }
});

// GY-5605: 7 Builder attempts in the 24 h to 2026-12-09 ended "the agent process exited (code 143)" or by SIGTERM
// that the watch supervisor never sent, and lost their work. The watch now starts such a session once more under the
// same lease in the same worktree, as it does a signed-out one (GY-5232); a second such exit ends the attempt and
// names the outside termination. A termination the supervisor sends itself never starts it again.
// The supervisor, the agent processes, their signals and the worktree files are real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { until } from './helpers/until.js';
import { supervise } from '../src/session-watch.js';

const proof = 'unit:outside-sigterm-relaunch-once';

/**
 * Runs the agent script under `supervise` in a real git worktree. Each start appends a line to `starts` and, on its
 * first start, commits `committed.txt` and leaves `uncommitted.txt`; PLAN[n] says how start n ends:
 * 'sigterm' kills itself with SIGTERM, '143' exits 143, 'ok' records what work it found and exits 0,
 * 'fatal' prints a fatal runtime error and runs on, 'wait' runs on.
 */
async function supervised(plan: string[], options: { refuseAfter?: number; signal?: boolean } = {}) {
  const { root: worktree } = await gitRepo({ root: join(await temporaryDirectory('outside-sigterm-'), 'GY-1-1'), files: { 'base.txt': 'base' } });
  const log = join(await temporaryDirectory('outside-sigterm-log-'), 'run.jsonl');
  const script = `
    const fs = require('node:fs'), { execFileSync } = require('node:child_process');
    process.chdir(process.argv[1]);
    fs.appendFileSync('starts', 'x');
    const n = fs.readFileSync('starts', 'utf8').length - 1, plan = ${JSON.stringify(plan)};
    if (n === 0) {
      fs.writeFileSync('committed.txt', 'kept');
      execFileSync('git', ['add', 'committed.txt']); execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'work']);
      fs.writeFileSync('uncommitted.txt', 'kept');
    }
    const step = plan[n] ?? 'wait';
    if (step === 'sigterm') process.kill(process.pid, 'SIGTERM');
    else if (step === '143') process.exit(143);
    else if (step === 'ok') { fs.writeFileSync('found', String(fs.existsSync('committed.txt') && fs.existsSync('uncommitted.txt'))); process.exit(0); }
    else { if (step === 'fatal') console.error('Error: no conversation found with session ID fixture');
      process.on('SIGTERM', () => { fs.writeFileSync('stopped', ''); process.exit(143); }); fs.writeFileSync('waiting', ''); setInterval(() => {}, 1000); }
  `;
  let renewals = 0;
  const renew = async () => {
    if (options.refuseAfter !== undefined && ++renewals > options.refuseAfter) throw Object.assign(new Error('refused'), { status: 409 });
    return { updatedAt: new Date().toISOString(), lease: { epoch: 1, expiresAt: new Date(Date.now() + 120_000).toISOString() } };
  };
  const causes: string[] = [];
  const ending = supervise(process.execPath, ['-e', script, worktree], 1, renew as any, { intervalMs: 100, graceMs: 200, log, worktree, session: { surrender: async cause => { causes.push(cause); } } });
  if (options.signal) {
    await until(() => existsSync(join(worktree, 'waiting')), 'the agent runs', 10_000, 10);
    process.emit('SIGTERM', 'SIGTERM');
  }
  const code = await ending;
  const starts = readFileSync(join(worktree, 'starts'), 'utf8').length;
  const head = execFileSync('git', ['log', '-1', '--format=%s'], { cwd: worktree, encoding: 'utf8' }).trim();
  const found = existsSync(join(worktree, 'found')) ? readFileSync(join(worktree, 'found'), 'utf8') : null;
  return { code, causes, starts, head, found, worktree, log: existsSync(log) ? readFileSync(log, 'utf8') : '' };
}

test(`${proof} — a SIGTERM Mainworks did not send starts the session once more in the same worktree, with its committed and uncommitted work`, { timeout: 30_000 }, async () => {
  const run = await supervised(['sigterm', 'ok']);
  assert.equal(run.starts, 2);
  assert.equal(run.found, 'true', 'the second start finds the committed and uncommitted work');
  assert.equal(run.head, 'work');
  assert.match(run.log, /terminated from outside Mainworks; starting the session again under the same lease/);
  assert.equal(run.code, 0);
});

test(`${proof} — an exit 143 Mainworks did not cause starts the session once more`, { timeout: 30_000 }, async () => {
  const run = await supervised(['143', 'ok']);
  assert.equal(run.starts, 2);
  assert.equal(run.found, 'true');
  assert.equal(run.code, 0);
});

test(`${proof} — a second outside termination ends the attempt and names the outside termination as its cause`, { timeout: 30_000 }, async () => {
  const run = await supervised(['sigterm', '143', 'ok']);
  assert.equal(run.starts, 2, 'started again only once');
  assert.equal(run.code, 143);
  assert.equal(run.causes.length, 1);
  assert.match(run.causes[0]!, /^the agent process exited \(code 143\) while its lease was live: terminated from outside Mainworks/);
});

test(`${proof} — a lease loss stops the session with the supervisor's own SIGTERM and never starts it again`, { timeout: 30_000 }, async () => {
  const run = await supervised([], { refuseAfter: 3 });
  assert.equal(run.starts, 1);
  assert.ok(existsSync(join(run.worktree, 'stopped')), 'the agent received the supervisor\'s SIGTERM');
  assert.equal(run.code, 1);
});

test(`${proof} — a stop the operator sends the supervisor ends the attempt without starting the session again`, { timeout: 30_000 }, async () => {
  const run = await supervised([], { signal: true });
  assert.equal(run.starts, 1);
  assert.ok(existsSync(join(run.worktree, 'stopped')));
  assert.deepEqual(run.causes, ['the supervisor received SIGTERM']);
  assert.equal(run.code, 1);
});

test(`${proof} — a stop for a fatal runtime error, which ends like an idle stop, never starts the session again`, { timeout: 30_000 }, async () => {
  // The idle stop and the fatal-error stop both release the lease before the supervisor's own SIGTERM;
  // the fatal error is the one a test reaches without 30 quiet minutes.
  const run = await supervised(['fatal']);
  assert.equal(run.starts, 1);
  assert.ok(existsSync(join(run.worktree, 'stopped')));
  assert.equal(run.causes.length, 1);
  assert.match(run.causes[0]!, /^the runtime reported a fatal error/);
  assert.equal(run.code, 1);
});

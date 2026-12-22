import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { patchEnv } from './helpers/env.js';
import { startHeadlessWorker } from '../src/headless-session.js';
import { clearRuns } from '../src/runner/registry.js';
import { supervise } from '../src/session-watch.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5760: a resumed Builder whose runtime printed "No conversation found with session ID" and kept running was
// ended by the live fatal-error check, surrendering the lease and burning an attempt. The supervisor now stops that
// run and starts the fresh session on the same worktree, with the item's request and the earlier commits.
// Any other fatal line, or a run with no fresh command, still ends the attempt.

const proof = 'e2e:builder-fresh-session-when-conversation-gone';
after(() => { clearRuns(); });

/** A stand-in claude: its resume prints ERROR and either hangs, ignores SIGTERM while hanging, or exits 1; a fresh run records its args, prompt, cwd, branch and HEAD (or prints FRESH_FATAL and hangs) before exiting 0. */
const standIn = (error: string, mode: 'hang' | 'ignore-sigterm' | 'exit', freshFatal?: string) => `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--help')) process.exit(0);
if (args.includes('--resume')) {
  if (${JSON.stringify(mode)} === 'ignore-sigterm') process.on('SIGTERM', () => {});
  console.error(${JSON.stringify(error)});
  if (${JSON.stringify(mode)} === 'exit') process.exit(1);
  setInterval(() => {}, 1000);
} else if (${JSON.stringify(freshFatal ?? null)}) {
  console.error(${JSON.stringify(freshFatal ?? '')});
  setInterval(() => {}, 1000);
} else {
  const { execFileSync } = process.getBuiltinModule('child_process');
  const head = execFileSync('git', ['log', '--format=%s', '-1'], { encoding: 'utf8' }).trim();
  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
  process.getBuiltinModule('fs').writeFileSync(process.env.FRESH_FILE, JSON.stringify({ args, prompt: args.join(' '), cwd: process.cwd(), head, branch }));
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fresh-session' }));
}
`;

async function run(label: string, error: string, mode: 'hang' | 'ignore-sigterm' | 'exit', t: TestContext, freshFatal?: string) {
  const base = await temporaryDirectory(label);
  // Executable stand-in lives inside the worktree so the test still runs when /tmp is mounted noexec.
  const bin = await temporaryDirectory(`${label}-bin`, process.cwd());
  const worktree = join(base, 'worktree');
  await mkdir(worktree);
  // The previous attempt's commit on the branch, made with git.
  const git = (...words: string[]) => execFileSync('git', ['-c', 'user.name=builder', '-c', 'user.email=builder@example.test', ...words], { cwd: worktree });
  git('init', '-q', '-b', 'mainworks/gy-1-1');
  await writeFile(join(worktree, 'widget.txt'), 'widgets: 3\n');
  git('add', 'widget.txt');
  git('commit', '-q', '-m', 'GY-1: count widgets');
  await writeFile(join(bin, 'claude'), standIn(error, mode, freshFatal), { mode: 0o755 });
  const freshFile = join(base, 'fresh');
  patchEnv({ FRESH_FILE: freshFile, PATH: `${bin}:${process.env.PATH}` }, t);
  const surrendered: string[] = [];
  let log = '';
  const renew = async () => ({ updatedAt: new Date().toISOString(), lease: { epoch: 1, expiresAt: new Date(Date.now() + 120_000).toISOString() } });
  let code = -1;
  await startHeadlessWorker({ name: 'builder', work: 'GY-1', subject: 'GY-1: widgets', epoch: 1, principal: 'worker', account: null, kind: 'claude', args: [],
    environment: { PATH: `${bin}:${process.env.PATH}`, FRESH_FILE: freshFile }, directory: worktree, supervisor: [],
    prompt: 'trial failed: fix the widget count', session: 'session-on-another-machine', freshPrompt: 'Implement GY-1 from the start.', root: base, timeoutMs: 60_000, startupMs: 30_000,
    exec: async (command, args, options) => {
      log = String(options.env.MAINWORKS_RUN_LOG);
      // `mainworks watch` runs in the exec's working directory, the worktree.
      const home = process.cwd();
      process.chdir(options.cwd);
      try { code = await supervise(command, args, 1, renew, { log, worktree, detached: true, graceMs: 200, intervalMs: 200, session: { surrender: async cause => { surrendered.push(cause); }, waitingOn: async () => null } }); }
      finally { process.chdir(home); }
      if (code) throw new Error(`exited with code ${code}`);
      return '';
    } });
  const lines = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line).text as string);
  const fresh = await readFile(freshFile, 'utf8').then(text => JSON.parse(text) as { args: string[]; prompt: string; cwd: string; head: string; branch: string }, () => null);
  return { code, lines, fresh, surrendered, worktree };
}

test(`${proof} — a resumed Builder whose conversation is gone starts a fresh session on the same worktree and branch instead of ending`, { timeout: 60_000 }, async t => {
  const result = await run('conversation-gone', 'No conversation found with session ID: session-on-another-machine', 'hang', t);
  assert.ok(result.lines.some(line => /No conversation found/.test(line)), `the resume was tried: ${result.lines.join('\n')}`);
  assert.ok(result.lines.some(line => /starting a fresh session/.test(line)), `the run log says the session started fresh: ${result.lines.join('\n')}`);
  assert.ok(result.fresh, `a fresh session started: ${result.lines.join('\n')}`);
  assert.ok(!result.fresh.args.includes('--resume'), 'the fresh session does not pass --resume');
  assert.match(result.fresh.prompt, /Implement GY-1 from the start\./, 'the fresh session got the item\'s request');
  assert.equal(result.fresh.cwd, result.worktree, 'the fresh session ran in the same worktree');
  assert.equal(result.fresh.branch, 'mainworks/gy-1-1', 'the fresh session stayed on the same branch');
  assert.equal(result.fresh.head, 'GY-1: count widgets', 'the fresh session sees the previous attempt\'s commit');
  assert.deepEqual(result.surrendered, ['the agent process exited (code 0) while its lease was live'], 'the lease was kept until the fresh session itself ended');
  assert.equal(result.code, 0, 'the attempt went on to a clean exit');
});

test(`${proof} — a resumed Builder that ignores SIGTERM after reporting a missing conversation is still replaced by a fresh session`, { timeout: 60_000 }, async t => {
  const result = await run('conversation-gone-sigterm', 'No conversation found with session ID: session-on-another-machine', 'ignore-sigterm', t);
  assert.ok(result.fresh, `a fresh session started after SIGKILL escalation: ${result.lines.join('\n')}`);
  assert.equal(result.fresh.cwd, result.worktree, 'the fresh session ran in the same worktree');
  assert.equal(result.fresh.branch, 'mainworks/gy-1-1', 'the fresh session stayed on the same branch');
  assert.equal(result.fresh.head, 'GY-1: count widgets', 'the fresh session sees the previous attempt\'s commit');
  assert.equal(result.code, 0, 'the attempt went on to a clean exit');
});

test(`${proof} — a second missing-conversation error after starting fresh ends the attempt instead of looping`, { timeout: 60_000 }, async t => {
  const result = await run('conversation-gone-twice', 'No conversation found with session ID: session-on-another-machine', 'hang', t, 'No conversation found with session ID: fresh-gone');
  assert.equal(result.lines.filter(line => /starting a fresh session/.test(line)).length, 1, 'starts fresh at most once');
  assert.ok(result.surrendered.some(cause => /the runtime reported a fatal error: No conversation found with session ID: fresh-gone/.test(cause)), `the second fatal line ends the attempt: ${result.surrendered.join('\n')}`);
  assert.equal(result.code, 1, 'the attempt ended with an error');
});

test(`${proof} — any other resume failure still ends the attempt`, { timeout: 60_000 }, async t => {
  const result = await run('conversation-other', 'Error: the model is overloaded', 'exit', t);
  assert.equal(result.fresh, null, 'no fresh session started');
  assert.ok(!result.lines.some(line => /starting a fresh session/.test(line)));
  assert.ok(result.surrendered.length > 0, 'the lease was released');
  assert.equal(result.code, 1, 'the attempt ended with an error');
});

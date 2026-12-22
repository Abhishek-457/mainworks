import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, truncateSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { conversationLendLimitBytes, createLoginHomeClient, ensureLoginHomeTokenFile, isLoginUnavailableError, withBorrowedLogin } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { sessionBoot } from '../src/remote-session-scripts.js';
import { classifyRemoteLaunchFault } from '../src/master/launch-faults.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-5122: an account's conversation files travel to a session only whole and under a fixed limit.
// A 2.5 GB opencode.db arrived incomplete on a build machine and OpenCode refused it; such a history
// now stays on the login home and the session starts a fresh conversation store.
const proof = 'unit:login-lend-conversation-limit';
const conversation = 'owner/project:GY-1';
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const conversationDir = (home: string) => join(home, '.mainworks-conversations', sha(Buffer.from(conversation)));
const cli = [process.execPath, '--import', createRequire(import.meta.url).resolve('tsx'), resolve('src/cli.ts')];

/** A login home holding one OpenCode account: its login and an opencode.db (with a session table) for the work item. */
async function account(label: string) {
  const dir = await temporaryDirectory(label);
  const home = join(dir, 'home'), db = join(conversationDir(home), 'opencode', 'opencode.db');
  await mkdir(join(home, 'opencode'), { recursive: true });
  await mkdir(join(conversationDir(home), 'opencode'), { recursive: true });
  await writeFile(join(home, 'opencode', 'auth.json'), JSON.stringify({ openai: { access: 'a', refresh: 'r' } }));
  const sqlite = new DatabaseSync(db);
  sqlite.exec("PRAGMA journal_mode=DELETE; CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT); INSERT INTO session VALUES ('ses_1', 'first attempt');");
  sqlite.close();
  const tokenFile = join(dir, 'login-home.token'), { token } = ensureLoginHomeTokenFile(tokenFile);
  const server = await startLoginHomeServer({ host: 'host-a', token, allowedHomes: [home] });
  return { dir, home, db, token, tokenFile, server };
}

/** The real `host login-home run` entrypoint, running an OpenCode stand-in that opens its store as OpenCode does. */
function borrowAndRun(fixture: Awaited<ReturnType<typeof account>>) {
  const agent = `const { DatabaseSync } = require('node:sqlite'), { existsSync, mkdirSync, readFileSync } = require('node:fs'), { createHash } = require('node:crypto');
const dir = process.env.XDG_DATA_HOME + '/opencode', db = dir + '/opencode.db', lent = existsSync(db);
const hash = lent ? createHash('sha256').update(readFileSync(db)).digest('hex') : null;
mkdirSync(dir, { recursive: true });
const sqlite = new DatabaseSync(db);
sqlite.exec('CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT)');
const sessions = sqlite.prepare('SELECT id FROM session').all().map(row => row.id);
sqlite.close();
console.log(JSON.stringify({ lent, hash, sessions }));`;
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => execFile(cli[0]!, [...cli.slice(1), 'host', 'login-home', 'run', '--url', fixture.server.url, '--host', 'host-a', '--account', 'opencode-a', '--home', fixture.home,
    '--token-file', fixture.tokenFile, '--session-id', 's1', '--holder', 'host-b', '--conversation', conversation, '--home-var', 'XDG_DATA_HOME', '--', process.execPath, '-e', agent],
  { timeout: 60_000 }, (error, stdout, stderr) => error && typeof error.code !== 'number' ? fail(error) : done({ code: error ? Number(error.code) : 0, stdout, stderr })));
}

test(`${proof} — an account whose conversation files exceed the limit starts with its login only and a fresh store, and its history stays home`, { timeout: 120_000 }, async () => {
  const fixture = await account('lend-oversized');
  try {
    truncateSync(fixture.db, conversationLendLimitBytes + 1024 * 1024);
    const before = statSync(fixture.db).size;
    const ran = await borrowAndRun(fixture);
    assert.equal(ran.code, 0, ran.stderr);
    const seen = JSON.parse(ran.stdout.trim());
    assert.equal(seen.lent, false, 'no part of the oversized database reaches the session');
    assert.deepEqual(seen.sessions, [], 'the session runs on a fresh conversation store');
    assert.match(ran.stderr, /opencode-a: its conversation files are 257 MB, over the 256 MB lending limit, so they stay home and this session starts a fresh conversation store\./, 'the session log says so');
    assert.equal(statSync(fixture.db).size, before, 'the fresh store never replaces the history at home');
    const client = createLoginHomeClient({ url: fixture.server.url, host: 'host-a', token: fixture.token });
    const next = await client.lend({ account: 'opencode-a', home: fixture.home, sessionId: 's2', holder: 'host-b', conversation });
    assert.equal(next.canRefresh, true, 'the session released the account\'s refresh lease');
    assert.deepEqual(next.conversationFiles, {});
    await client.release({ account: 'opencode-a', leaseId: next.leaseId! });
  } finally { await fixture.server.close(); }
});

test(`${proof} — an account under the limit gets its conversation files byte-identical, size and hash checked`, { timeout: 120_000 }, async () => {
  const fixture = await account('lend-small');
  try {
    const home = readFileSync(fixture.db);
    const client = createLoginHomeClient({ url: fixture.server.url, host: 'host-a', token: fixture.token });
    const lent = await client.lend({ account: 'opencode-a', home: fixture.home, sessionId: 's0', holder: 'host-b', conversation });
    assert.deepEqual(lent.conversationDigests?.['opencode/opencode.db'], { size: home.length, sha256: sha(home) }, 'the login home sends each file\'s size and hash');
    await client.release({ account: 'opencode-a', leaseId: lent.leaseId! });
    const ran = await borrowAndRun(fixture);
    assert.equal(ran.code, 0, ran.stderr);
    const seen = JSON.parse(ran.stdout.trim());
    assert.deepEqual(seen, { lent: true, hash: sha(home), sessions: ['ses_1'] }, 'the session opens the same database the login home holds');
    assert.doesNotMatch(ran.stderr, /fresh conversation store/);
  } finally { await fixture.server.close(); }
});

test(`${proof} — a conversation file that arrives incomplete is lent again; one that never arrives whole is no usable login, not a strike`, { timeout: 120_000 }, async () => {
  const fixture = await account('lend-incomplete');
  try {
    const whole = readFileSync(fixture.db);
    let lends = 0, cut = 1;
    const truncating: typeof fetch = async (url, init) => {
      const response = await fetch(url, init);
      if (!String(url).endsWith('/lend') || lends++ >= cut) return response;
      const body = await response.json() as { conversationFiles: Record<string, string> };
      const name = 'opencode/opencode.db';
      body.conversationFiles[name] = Buffer.from(body.conversationFiles[name]!, 'base64').subarray(0, 4096).toString('base64');
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const client = createLoginHomeClient({ url: fixture.server.url, host: 'host-a', token: fixture.token, fetch: truncating });
    const request = { account: 'opencode-a', home: fixture.home, sessionId: 's1', holder: 'host-b', conversation };
    const got = await withBorrowedLogin(client, request, async ({ memoryHome }) => readFileSync(join(memoryHome, 'opencode', 'opencode.db')));
    assert.equal(lends, 2, 'the launch lent again');
    assert.equal(sha(got), sha(whole), 'the retried lend arrived whole');
    lends = 0; cut = Infinity;
    let ran = false;
    const refused = await withBorrowedLogin(client, request, async () => { ran = true; }).then(() => null, error => error);
    assert.equal(ran, false, 'no session starts on a partial database');
    assert.ok(isLoginUnavailableError(refused), `waits or takes another account without a strike: ${refused}`);
    assert.match(String(refused.message), /opencode\/opencode\.db arrived incomplete/);
    const plain = createLoginHomeClient({ url: fixture.server.url, host: 'host-a', token: fixture.token });
    const next = await plain.lend({ ...request, sessionId: 's3' });
    assert.equal(next.canRefresh, true, 'the refused lends released the refresh lease');
    await plain.release({ account: 'opencode-a', leaseId: next.leaseId! });
    assert.equal(readFileSync(fixture.db).equals(whole), true, 'the history at home is untouched');
  } finally { await fixture.server.close(); }
});

test(`${proof} — on a build machine a lent file that is not byte-identical stops the launch before the agent's first turn, as a host fault`, { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('lend-boot');
  const memory = await temporaryDirectory('lend-boot', '/dev/shm');
  const repo = await gitRepo({ label: 'lend-boot', files: { 'README.md': 'fixture' } });
  const db = join(memory, 'opencode', 'opencode.db'), data = Buffer.from('SQLite format 3\0 whole database');
  const boot = (sent: Buffer) => new Promise<{ code: number | null; said: string }>((done, reject) => {
    const child = spawn('python3', ['-I', '-c', sessionBoot.replaceAll('/tmp/mainworks-session', join(dir, `session-${sent.length}`)), process.execPath, '-e', 'console.log("agent turn")'],
      { cwd: repo.root, env: { ...process.env, NODE_TEST_CONTEXT: '', HOME: memory }, stdio: ['pipe', 'pipe', 'pipe'] });
    let said = '';
    child.stdout.on('data', chunk => { said += chunk; });
    child.stderr.on('data', chunk => { said += chunk; });
    child.on('error', reject);
    child.on('close', code => done({ code, said }));
    child.stdin.write(JSON.stringify({ files: { [db]: sent.toString('base64') }, whole: { [db]: [data.length, sha(data)] }, back: [], conversation: [] }) + '\n');
  });
  const partial = await boot(data.subarray(0, 10));
  assert.notEqual(partial.code, 0);
  assert.doesNotMatch(partial.said, /mainworks-started|agent turn/, 'the agent never starts on a partial file');
  assert.match(partial.said, new RegExp(`lent file arrived incomplete: ${db} \\(10 of ${data.length} bytes\\) before the agent started`));
  const fault = classifyRemoteLaunchFault(partial.said.replace(/^\u001emainworks-.*$/gm, ''));
  assert.equal(fault?.step, 'container-boot', 'the launch is a host fault: the attempt is not counted and the next pass retries');
  const intact = await boot(data);
  assert.equal(intact.code, 0, intact.said);
  assert.match(intact.said, /agent turn/, 'a byte-identical file lets the agent start');
  assert.equal(existsSync(db) ? readFileSync(db).equals(data) : false, true);
});

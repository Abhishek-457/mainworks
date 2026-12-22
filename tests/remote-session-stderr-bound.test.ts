import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { spawnSshSession } from '../src/hosts.js';
import { submittedEpochCode } from '../src/model/refusal.js';
import { runRemoteSession } from '../src/remote-session.js';
import { sessionBoot } from '../src/remote-session-scripts.js';
import { supervise } from '../src/session-watch.js';
import { withEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5249: Sampled all 101 live-lease code-1 endings in the 24 h to 2026-12-07 15:39Z (from 175 items updated in
// 24 h, reading masked run logs via /api/work/:key/runs/:run/log):
//  - 32 agy login-home 403 ("login home build-host answered 403: home /home/operator/.gemini/antigravity-cli is outside
//    allowed login homes", e.g. GY-4772 ep 2, GY-5069 ep 3-8/10-11, GY-5074 ep 18) — fixed by GY-5232;
//  - 28 opencode provider quota ("provider.quota" / "Usage limit reached for 5 hour", e.g. GY-5069 ep 13-14,
//    GY-5087 ep 26) — fixed by GY-5124;
//  - 7 opencode DB mismatch ("Database is not empty and has no session table", e.g. GY-5069 ep 16/18,
//    GY-5087 ep 23/25) — fixed by GY-5154;
//  - 11 claude OAuth expired/revoked ("Failed to authenticate: OAuth session expired and could not be refreshed"
//    or "OAuth token revoked", e.g. GY-5025 ep 9, GY-5099 ep 1, GY-5101 ep 1-2, GY-5114 ep 6, GY-5234 ep 1,
//    GY-5239 ep 1, GY-5240 ep 1) — fixed by GY-5232;
//  - 6 cursor signed-out ("Error: Authentication required. Please run 'agent login' first", e.g. GY-5104 ep 17,
//    GY-5114 ep 4, GY-5128 ep 5, GY-5133 ep 1, GY-5137 ep 1, GY-5141 ep 3) — handled by GY-5014/GY-5033/GY-5069;
//  - 7 remote-session wrapper crashes (TOP UNFIXED CAUSE ON MAIN):
//      GY-5103 ep 3 (claude, gy-compute@worker-west-compute, 2026-12-06T18:31Z),
//      GY-5087 ep 30 (claude, gy-compute@worker-west-compute, 2026-12-06T20:10Z),
//      GY-5087 ep 31 (claude, gy-compute@worker-east-compute, 2026-12-06T20:32Z),
//      GY-5087 ep 32 (claude, gy-compute@worker-east-compute, 2026-12-06T20:44Z),
//      GY-5133 ep 5 (claude, gy-compute@worker-west-compute, 2026-12-07T00:38Z),
//      GY-5114 ep 8 (opencode, gy-compute@worker-east-compute, 2026-12-07T00:54Z),
//      GY-5187 ep 3 (claude, gy-compute@worker-east-compute, 2026-12-07T13:10Z).
//    Every one of those 7 ended with:
//      `node:internal/readline/interface:658` / `this[kLine_buffer] += string;` /
//      `RangeError: Invalid string length` / `at [_normalWrite] (node:internal/readline/interface:658:31)`.
//    Cause: remote containers mount /tmp noexec, so Builders put TMPDIR inside the worktree (e.g. $PWD/.tmp-*);
//    sessionBoot's 5 s sync() ran `git add -A` and sent a >512 MiB single-line base64 `work` bundle over SSH
//    stderr, crashing spawnSshSession's unbounded readline.createInterface (src/hosts.ts:391) with exit code 1.

const proof = 'integration:remote-session-stderr-bound';

test(`${proof} — spawnSshSession bounds stderr line length instead of overflowing readline, and keeps reading subsequent lines`, { timeout: 30_000 }, async () => {
  const bin = await temporaryDirectory('ssh-stderr-bound-bin');
  const fakeSsh = join(bin, 'ssh');
  await writeFile(fakeSsh, `#!/usr/bin/env node
process.stderr.write('before-日本語\\r\\n');
// Emit a single line larger than the 4 KiB test cap across multiple chunks with no newline.
for (let i = 0; i < 12; i++) process.stderr.write('x'.repeat(1024));
process.stderr.write('\\nafter-ok\\n');
process.stderr.write('tail-no-nl');
process.exit(0);
`);
  await chmod(fakeSsh, 0o755);

  const lines: string[] = [];
  const overflows: number[] = [];
  const code = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () =>
    (spawnSshSession as any)(['-F', '/dev/null', 'gy-compute@host'], 'run-session bound-test', {
      maxStderrLineBytes: 4096,
      onStderrLine: (line: string) => { lines.push(line); },
      onStderrOverflow: (bytes: number) => { overflows.push(bytes); },
    }),
  );

  assert.equal(code, 0);
  assert.deepEqual(overflows, [12 * 1024], 'oversized stderr line is reported as overflow and dropped');
  assert.deepEqual(lines, ['before-日本語', 'after-ok', 'tail-no-nl'], 'normal lines before and after the overflow are preserved');
});

test(`${proof} — sessionBoot falls back to mirroring committed HEAD when huge untracked scratch inflates work.bundle, keeping the attempt alive under supervise`, { timeout: 60_000 }, async () => {
  const directory = await temporaryDirectory('remote-oversized-work-bundle');
  const { root: localWorktree } = await gitRepo({ root: join(directory, 'local'), files: { 'base.txt': 'base\n' } });
  const remoteWorktree = join(directory, 'remote');
  execFileSync('git', ['clone', '-q', localWorktree, remoteWorktree]);
  execFileSync('git', ['-C', remoteWorktree, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', remoteWorktree, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });

  // Agent script that runs inside sessionBoot on the remote checkout:
  // 1. Makes a real commit (`fix.txt`).
  // 2. Writes a 192 KiB incompressible untracked scratch file (`.tmp-exec/blob.bin`) exceeding our 64 KiB cap.
  // 3. Removes the huge scratch and writes a small uncommitted file (`small.txt`) to prove the inverse path still mirrors.
  const scratchPayload = randomBytes(192 * 1024).toString('base64');
  const agentScript = join(directory, 'agent.mjs');
  await writeFile(agentScript, `import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
writeFileSync('fix.txt', 'committed fix\\n');
execFileSync('git', ['add', 'fix.txt']);
execFileSync('git', ['commit', '-qm', 'add fix']);
mkdirSync('.tmp-exec', { recursive: true });
writeFileSync('.tmp-exec/blob.bin', Buffer.from(${JSON.stringify(scratchPayload)}, 'base64'));
// Let sessionBoot's sync tick fire with the huge untracked scratch present.
await new Promise(resolve => setTimeout(resolve, 350));
rmSync('.tmp-exec', { recursive: true, force: true });
writeFileSync('small.txt', 'small uncommitted\\n');
await new Promise(resolve => setTimeout(resolve, 350));
process.exit(0);
`);

  // Fake ssh that runs the real sessionBoot Python script in remoteWorktree (no Docker/bwrap needed).
  const bin = await temporaryDirectory('remote-oversized-ssh-bin');
  const bootFile = join(directory, 'boot.py');
  await writeFile(bootFile, sessionBoot.replaceAll('/tmp/mainworks-session', join(directory, 'session')));
  const fakeSsh = join(bin, 'ssh');
  await writeFile(fakeSsh, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('-fNM') || args.includes('-O')) process.exit(0);
// Read the request line (first line of stdin) and forward the handover line (second line) to python3 sessionBoot.
let buf = Buffer.alloc(0);
let booted = false;
let py = null;
process.stdin.on('data', chunk => {
  if (booted) { py.stdin.write(chunk); return; }
  buf = Buffer.concat([buf, chunk]);
  const nl = buf.indexOf(0x0a);
  if (nl === -1) return;
  booted = true;
  const rest = buf.subarray(nl + 1);
  py = spawn('python3', [${JSON.stringify(bootFile)}, process.execPath, ${JSON.stringify(agentScript)}], {
    cwd: ${JSON.stringify(remoteWorktree)},
    env: { ...process.env, HOME: ${JSON.stringify(join(directory, 'remote-home'))} },
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (rest.length) py.stdin.write(rest);
  py.on('close', code => process.exit(code ?? 1));
});
process.stdin.on('end', () => { if (py) py.stdin.end(); });
`);
  await chmod(fakeSsh, 0o755);

  const run: ChildRun = async (command, args, options) => {
    if (command === 'docker') return args[0] === 'images' ? '' : `sha256:${'cd'.repeat(32)}`;
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run')) return 'run trial-bound';
    if (command === 'ssh') return '';
    return defaultChildRun(command, args, options);
  };

  let stderrText = '';
  const sink = { write(text: string) { stderrText += text; return true; } } as NodeJS.WritableStream;
  const released: string[] = [];

  // Run under a tight 64 KiB work-bundle cap and 128 KiB stderr-line cap so any unguarded 192 KiB bundle triggers overflow.
  const code = await withEnv({
    PATH: `${bin}:${process.env.PATH}`,
    MAINWORKS_MAX_WORK_BUNDLE_BYTES: String(64 * 1024),
    MAINWORKS_MAX_STDERR_LINE_BYTES: String(128 * 1024),
  }, () =>
    runRemoteSession({
      target: 'gy-compute@boundhost',
      worktree: localWorktree,
      homes: [],
      cli: join(directory, 'cli'),
      hostsFile: join(directory, 'hosts.json'),
      syncSeconds: 0.1,
      run,
      argv: [process.execPath, agentScript],
      env: {},
      output: sink,
      errors: sink,
    }),
  );

  assert.equal(code, 0, `remote session should exit 0 without crashing on oversized scratch: ${stderrText}`);
  assert.equal(existsSync(join(localWorktree, 'fix.txt')), true, 'committed fix.txt must still mirror to the Lead worktree');
  assert.equal(readFileSync(join(localWorktree, 'fix.txt'), 'utf8'), 'committed fix\n');
  assert.equal(existsSync(join(localWorktree, 'small.txt')), true, 'small uncommitted file under the cap still mirrors (inverse path)');
  assert.equal(readFileSync(join(localWorktree, 'small.txt'), 'utf8'), 'small uncommitted\n');
  assert.equal(existsSync(join(localWorktree, '.tmp-exec', 'blob.bin')), false, 'oversized untracked scratch must not be bundled over SSH stderr');
  assert.doesNotMatch(stderrText, /RangeError: Invalid string length/);
  assert.doesNotMatch(stderrText, /dropped oversized remote stderr line/, 'sessionBoot itself should cap work.bundle before stderr overflows');

  // Also verify under supervise that an oversized stderr line from the remote side keeps the lease through submission (no code-1 strike).
  const submittedMark = join(directory, 'submitted');
  const supervisorChild = join(directory, 'oversized-child.mjs');
  await writeFile(supervisorChild, `import { writeFileSync } from 'node:fs';
import { spawnSshSession } from ${JSON.stringify(new URL('../src/hosts.ts', import.meta.url).href)};
let overflowed = 0;
const code = await spawnSshSession(['-F', '/dev/null', 'gy-compute@host'], 'run-session sup', {
  maxStderrLineBytes: 4096,
  onStderrLine: () => {},
  onStderrOverflow: bytes => { overflowed = bytes; },
});
if (code === 0 && overflowed === 10 * 1024) { writeFileSync(${JSON.stringify(submittedMark)}, 'ok'); await new Promise(r => setTimeout(r, 100)); }
process.exit(code);
`);
  const supBin = await temporaryDirectory('sup-ssh-bin');
  await writeFile(join(supBin, 'ssh'), `#!/usr/bin/env node
for (let i = 0; i < 10; i++) process.stderr.write('y'.repeat(1024));
process.stderr.write('\\ndone\\n');
process.exit(0);
`);
  await chmod(join(supBin, 'ssh'), 0o755);
  const supRenew = async () => {
    if (existsSync(submittedMark)) throw Object.assign(new Error('ended when epoch 1 was submitted'), { status: 409, payload: { code: submittedEpochCode } });
    return { lease: { epoch: 1, expiresAt: new Date(Date.now() + 120_000).toISOString() }, updatedAt: new Date().toISOString() };
  };
  const supCode = await withEnv({ PATH: `${supBin}:${process.env.PATH}` }, () =>
    supervise(process.execPath, ['--import', 'tsx', supervisorChild], 1, supRenew as any, {
      intervalMs: 25,
      session: { surrender: async cause => { released.push(cause); } },
    }),
  );
  assert.equal(supCode, 0);
  assert.equal(existsSync(submittedMark), true, 'child survived oversized stderr line and reached submission');
  assert.deepEqual(released, [], 'the lease is kept through submission: no code-1 ending or strike');
});

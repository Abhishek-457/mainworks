import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { sessionBoot } from '../src/remote-session-scripts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';

// 2026-12-05: a Claude login home carries a .claude.json of ~2.5 MB; the boot read its handover line one
// byte at a time into immutable bytes (quadratic), so the agent never started within the 5-minute launch window.
test('remote session boot starts the agent promptly after a multi-megabyte login handover', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('remote-large-handover');
  const home = await temporaryDirectory('remote-large-handover-home');
  const repo = await gitRepo({ label: 'remote-large-handover', files: { 'README.md': 'fixture' } });
  const login = join(home, '.claude.json'), started = Date.now();
  const output = await new Promise<string>((done, reject) => {
    const child = spawn('python3', ['-I', '-c', sessionBoot.replaceAll('/tmp/mainworks-session', join(dir, 'session')),
      process.execPath, '-e', `process.stdout.write(String(require('node:fs').statSync(${JSON.stringify(login)}).size))`],
    { cwd: repo.root, env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    let printed = '';
    child.stdout.on('data', data => { printed += data; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? done(printed) : reject(new Error(`exit ${code}`)));
    child.stdin.write(JSON.stringify({ files: { [login]: Buffer.alloc(3_000_000, 'x').toString('base64') }, back: [login] }) + '\n');
  });
  assert.equal(output, '3000000', 'the agent sees the whole handed-over login file');
  assert.ok(Date.now() - started < 20_000, `the agent started ${Date.now() - started} ms after the handover`);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { createLoginHomeClient, ensureLoginHomeTokenFile } from '../src/login-home.js';

const execFileAsync = promisify(execFile);
const proof = 'unit:login-home-install-restarts';
const cliPath = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>(resolve => srv.close(() => resolve()));
  return port;
}

async function waitForHealth(url: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${url}/health`);
}

test(`${proof} — host login-home serve --install restarts an already-running service when the unit changes so the new --home list is in force`, async t => {
  const dir = await temporaryDirectory('gy-5115-install-restart');
  const dataHome = process.env.MAINWORKS_DATA_HOME;
  const binDir = dataHome ? await temporaryDirectory('gy-5115-bin', dataHome) : join(dir, 'bin');
  const fakeHome = join(dir, 'home');
  const homeA = join(dir, 'home-a');
  const homeB = join(dir, 'home-b');
  const configHome = join(dir, 'empty-config');
  await mkdir(binDir, { recursive: true });
  await mkdir(fakeHome, { recursive: true, mode: 0o700 });
  await mkdir(homeA, { recursive: true, mode: 0o700 });
  await mkdir(homeB, { recursive: true, mode: 0o700 });
  await mkdir(configHome, { recursive: true, mode: 0o700 });
  await writeFile(join(homeA, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'token-a' } }), { mode: 0o600 });
  await writeFile(join(homeB, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'token-b' } }), { mode: 0o600 });

  const tokenFile = join(dir, 'login-home.token');
  const { token: lhToken } = ensureLoginHomeTokenFile(tokenFile);
  const port = await freePort();
  const stateDir = join(dir, 'systemd-state');
  await mkdir(stateDir, { recursive: true });
  const pidFile = join(stateDir, 'service.pid');
  const logFile = join(stateDir, 'systemctl.log');

  // Fake systemctl that faithfully mimics systemd user manager:
  // - `enable --now UNIT`: starts ExecStart ONLY if not already running (leaves a running service untouched!)
  // - `restart UNIT`: kills any running PID and starts the current unit's ExecStart.
  const fakeSystemctlJs = join(binDir, 'fake-systemctl.mjs');
  await writeFile(fakeSystemctlJs, `import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const args = process.argv.slice(2);
const pidFile = ${JSON.stringify(pidFile)};
const logFile = ${JSON.stringify(logFile)};
const unitDir = join(process.env.HOME, '.config', 'systemd', 'user');
appendFileSync(logFile, args.join(' ') + '\\n');

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function readPid() {
  if (!existsSync(pidFile)) return null;
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 && isAlive(pid) ? pid : null;
}
function stopRunning() {
  const pid = readPid();
  if (!pid) return;
  try { process.kill(pid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isAlive(pid)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  try { unlinkSync(pidFile); } catch {}
}
function parseExecStart(unitPath) {
  const text = readFileSync(unitPath, 'utf8');
  const line = /^ExecStart=(.*)$/m.exec(text)?.[1];
  if (!line) throw new Error('No ExecStart in ' + unitPath);
  const words = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\\s/.test(line[i])) i++;
    if (i >= line.length) break;
    if (line[i] === '"') {
      let j = i + 1, escaped = false;
      while (j < line.length && (escaped || line[j] !== '"')) { escaped = !escaped && line[j] === '\\\\'; j++; }
      words.push(JSON.parse(line.slice(i, j + 1)));
      i = j + 1;
    } else {
      let j = i;
      while (j < line.length && !/\\s/.test(line[j])) j++;
      words.push(line.slice(i, j));
      i = j;
    }
  }
  return words;
}
function startUnit(unit) {
  const [cmd, ...cmdArgs] = parseExecStart(join(unitDir, unit));
  const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  writeFileSync(pidFile, String(child.pid));
}

if (args.includes('enable') && args.includes('--now')) {
  const unit = args.at(-1);
  if (!readPid()) startUnit(unit);
} else if (args.includes('restart')) {
  const unit = args.at(-1);
  stopRunning();
  startUnit(unit);
}
`, { mode: 0o755 });
  await writeFile(join(binDir, 'systemctl'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeSystemctlJs)} "$@"\n`, { mode: 0o755 });

  t.after(() => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    }
  });

  const env = {
    ...process.env,
    HOME: fakeHome,
    MAINWORKS_CONFIG_HOME: configHome,
    PATH: `${binDir}:${process.env.PATH}`,
  };
  const url = `http://127.0.0.1:${port}`;
  const client = createLoginHomeClient({ url, host: 'install-host', token: lhToken });

  // First install: allows ONLY homeA.
  await execFileAsync(process.execPath, [
    cliPath, 'host', 'login-home', 'serve', '--install',
    '--host', 'install-host', '--token-file', tokenFile,
    '--home', homeA, '--bind', '127.0.0.1', '--port', String(port),
  ], { env });
  await waitForHealth(url);
  const firstPid = Number((await readFile(pidFile, 'utf8')).trim());

  const lentA1 = await client.lend({ account: 'acc-a', home: homeA, sessionId: 's1', holder: 'install-host' });
  assert.ok(Object.keys(lentA1.files).length > 0, 'first install serves homeA');
  await client.release({ account: 'acc-a', leaseId: lentA1.leaseId! });
  await assert.rejects(
    () => client.lend({ account: 'acc-b', home: homeB, sessionId: 's2', holder: 'install-host' }),
    /403.*outside allowed login homes/i,
    'first install refuses homeB',
  );

  // Second install with a different --home list (homeB): must restart the running service so homeB is now in force.
  await execFileAsync(process.execPath, [
    cliPath, 'host', 'login-home', 'serve', '--install',
    '--host', 'install-host', '--token-file', tokenFile,
    '--home', homeB, '--bind', '127.0.0.1', '--port', String(port),
  ], { env });
  await waitForHealth(url);
  const secondPid = Number((await readFile(pidFile, 'utf8')).trim());
  assert.notEqual(secondPid, firstPid, 'changed unit must restart the running service process');

  const lentB = await client.lend({ account: 'acc-b', home: homeB, sessionId: 's3', holder: 'install-host' });
  assert.ok(Object.keys(lentB.files).length > 0, 'second install serves homeB immediately');
  await client.release({ account: 'acc-b', leaseId: lentB.leaseId! });
  await assert.rejects(
    () => client.lend({ account: 'acc-a', home: homeA, sessionId: 's4', holder: 'install-host' }),
    /403.*outside allowed login homes/i,
    'second install no longer serves removed homeA',
  );

  // Third install with identical --home list (homeB): unit unchanged, so no unnecessary restart.
  await execFileAsync(process.execPath, [
    cliPath, 'host', 'login-home', 'serve', '--install',
    '--host', 'install-host', '--token-file', tokenFile,
    '--home', homeB, '--bind', '127.0.0.1', '--port', String(port),
  ], { env });
  const thirdPid = Number((await readFile(pidFile, 'utf8')).trim());
  assert.equal(thirdPid, secondPid, 'unchanged unit does not restart the running service');
});

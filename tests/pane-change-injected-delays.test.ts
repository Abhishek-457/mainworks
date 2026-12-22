import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import * as harness from './helpers/master-ux-harness.js';

// Match opensDashboard's `playwright` pattern in code so cold trial shards prebuild dist/ before timing this file.
async function runNodeTestFile(file: string, env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  const childEnv = { ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  return await new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--test', file], {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', (code, signal) => {
      resolve({ code: code ?? (signal ? 1 : 0), stdout, stderr });
    });
  });
}

test('unit:pane-change-injected-delays — delayApiResponses delays only /api/* GET and POST responses by a fixed amount', async () => {
  const delayApiResponses = (harness as Record<string, any>).delayApiResponses;
  assert.equal(typeof delayApiResponses, 'function', 'delayApiResponses must be exported from master-ux-harness');

  const http = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, method: req.method, body }));
  });
  const delayed: Array<{ method: string; url: string; delayMs: number }> = [];
  delayApiResponses(http, 250, (entry: { method: string; url: string; delayMs: number }) => {
    delayed.push(entry);
  });
  const { url, close } = await listen(http);
  try {
    const staticRes = await fetch(`${url}/index.html`);
    assert.equal(staticRes.status, 200);
    assert.deepEqual(delayed, [], 'non-/api/ route must not be delayed');

    const getRes = await fetch(`${url}/api/master`);
    assert.equal(getRes.status, 200);
    assert.deepEqual(delayed, [{ method: 'GET', url: '/api/master', delayMs: 250 }], '/api/ GET must be delayed by 250 ms');

    const postRes = await fetch(`${url}/api/sign-in-links`, { method: 'POST', body: '{"ok":true}' });
    assert.equal(postRes.status, 200);
    assert.deepEqual(await postRes.json(), { url: '/api/sign-in-links', method: 'POST', body: '{"ok":true}' });
    assert.deepEqual(
      delayed,
      [
        { method: 'GET', url: '/api/master', delayMs: 250 },
        { method: 'POST', url: '/api/sign-in-links', delayMs: 250 },
      ],
      '/api/ POST must be delayed by 250 ms while preserving body and non-/api/ routes stay undelayed',
    );
  } finally {
    await close();
  }
});

test('unit:pane-change-injected-delays — createInProcessHerdrStream delays terminal emissions in order and cancels on endAll', async () => {
  const dir = await temporaryDirectory('pane-change-delay-stream');
  const stateFile = join(dir, 'master.daemon.json');
  const logFile = join(dir, 'herdr.log');
  await writeFile(stateFile, JSON.stringify({ master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'idle', gap: '' }));

  const delays: Array<{ kind: 'emit' | 'firstFrame'; delayMs: number; type?: string; pane?: string }> = [];
  const streams = (harness.createInProcessHerdrStream as any)(stateFile, () => logFile, {
    delayEmitMs: 70,
    delayFirstFrameMs: () => 50,
    onDelay: (event: { kind: 'emit' | 'firstFrame'; delayMs: number; type?: string; pane?: string }) => {
      delays.push(event);
    },
  });

  const received: Array<{ type: string }> = [];
  let resolveFour!: () => void;
  const fourReceived = new Promise<void>(resolve => { resolveFour = resolve; });
  const stream = streams.open(
    { master: true, control: true, cols: 80, rows: 24 },
    {
      line: (raw: string) => {
        received.push({ type: JSON.parse(raw).type });
        if (received.length >= 4) resolveFour();
      },
      exit: () => {},
    },
    async () => ({ pane: 'w1:master', account: 'test-account', runtime: 'codex', state: 'idle', since: null }),
    undefined,
    20,
  );

  await fourReceived;
  await stream.end();
  const types = received.map(entry => entry.type);
  assert.deepEqual(types.slice(0, 4), ['hello', 'scrollback', 'session', 'terminal.frame'], `expected ordered terminal messages, got ${JSON.stringify(types)}`);
  const emitDelays = delays.filter(entry => entry.kind === 'emit');
  assert.deepEqual(
    emitDelays.slice(0, 4),
    [
      { kind: 'emit', delayMs: 70, type: 'hello' },
      { kind: 'emit', delayMs: 70, type: 'scrollback' },
      { kind: 'emit', delayMs: 70, type: 'session' },
      { kind: 'emit', delayMs: 70, type: 'terminal.frame' },
    ],
    `expected terminal emissions to be delayed by 70 ms in order, got ${JSON.stringify(delays)}`,
  );
  const firstFrameIndex = delays.findIndex(entry => entry.kind === 'firstFrame' && entry.pane === 'w1:master' && entry.delayMs === 50);
  const openingFrameIndex = delays.findIndex(entry => entry.kind === 'emit' && entry.type === 'terminal.frame');
  assert.ok(firstFrameIndex >= 0, `expected opening live frame delay of 50 ms for w1:master, got ${JSON.stringify(delays)}`);
  assert.ok(firstFrameIndex < openingFrameIndex, `opening live frame must emit after firstFrame delay, got ${JSON.stringify(delays)}`);

  // Inverse check: ending a stream before delayEmitMs elapses cancels pending delayed emissions.
  const slowStreams = (harness.createInProcessHerdrStream as any)(stateFile, () => logFile, { delayEmitMs: 500 });
  const cancelled: string[] = [];
  slowStreams.open(
    { master: true, control: true, cols: 80, rows: 24 },
    { line: (raw: string) => { cancelled.push(raw); }, exit: () => {} },
    async () => ({ pane: 'w1:master', account: 'test-account', runtime: 'codex', state: 'idle', since: null }),
    undefined,
    20,
  );
  await new Promise(resolve => setTimeout(resolve, 15));
  await slowStreams.endAll();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(cancelled.length, 0, 'endAll() must cancel pending delayed terminal emissions');
});

test('integration:pane-change-injected-delays — master-page-ux-pane-change-under-load uses injected fixed delays without CPU load and preserves all assertions', async () => {
  const runnerSource = await readFile(join(process.cwd(), 'tests/master-page-ux-pane-change-under-load.test.ts'), 'utf8');
  const specSource = await readFile(join(process.cwd(), 'tests/browser/master-page-ux-pane-change-under-load.spec.ts'), 'utf8');

  // No CPU load generation, no multi-worker browser contention, no taskset affinity pinning.
  assert.doesNotMatch(runnerSource, /boundedMasterUxWorkers/, 'must not spawn multi-worker CPU-pinned browser load');
  assert.doesNotMatch(runnerSource, /taskset/, 'must not pin CPU affinity');
  assert.doesNotMatch(runnerSource, /new\s+Worker\(/, 'must not spawn worker threads for CPU load');
  assert.doesNotMatch(runnerSource, /startBusyLoops/, 'must not spin busy loops');
  assert.match(runnerSource, /--workers=1\b|workers\s*=\s*1\b/, 'must run on a single Playwright worker');
  assert.match(runnerSource, /PLAYWRIGHT_WORKERS:\s*['"]1['"]/, 'must pass PLAYWRIGHT_WORKERS=1');
  assert.match(runnerSource, /MASTER_UX_REPEAT: ['"]1['"]/, 'the deterministic pin replaces repetition');

  // Must inject fixed delays through the API and terminal test seams.
  assert.match(runnerSource, /delayApiResponses\(/, 'must delay API responses through delayApiResponses seam');
  assert.match(runnerSource, /delayEmitMs:/, 'must delay terminal emissions through delayEmitMs seam');
  assert.match(runnerSource, /delayFirstFrameMs:/, 'must delay opening terminal frames through delayFirstFrameMs seam');

  // Spec keeps original timeouts/waits and every pane-change and terminal-state assertion.
  assert.match(specSource, /const settled = \{ timeout: 15_000 \};/, 'must not raise settled timeout');
  assert.match(specSource, /test\.setTimeout\(60_000\);/, 'must not raise test timeout');
  assert.match(specSource, /waitForTimeout\(300\);/, 'must not raise offline wait');
  for (const needle of [
    'screen of w1:master',
    'reconnecting',
    'current.gap',
    'screen of w1:replacement',
    'Lead is restarting…',
    'control',
    'screen of w1:returned',
    'earlier line 0979',
  ]) {
    assert.ok(specSource.includes(needle), `spec must retain assertion for ${needle}`);
  }

  // Run the real entrypoint once to prove it passes with injected delays.
  await ensureDashboardBuilt(process.cwd());
  const result = await runNodeTestFile('tests/master-page-ux-pane-change-under-load.test.ts', {
    ...process.env,
  });
  assert.equal(result.code, 0, `master-page-ux-pane-change-under-load failed:\n${result.stderr.slice(-2_000)}\n${result.stdout.slice(-3_000)}`);
});

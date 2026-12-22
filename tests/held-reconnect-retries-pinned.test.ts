import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { loopPanesRegistry } from '../src/model/loop-presence.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { bridgeTerminals } from '../src/master/terminal-bridge.js';
import type { SessionReader } from '../src/master/terminal-session.js';
import type { Principal } from '../src/model.js';
import { serveXterm } from '../browser-tests/xterm.js';
import { saveMasterState } from '../browser-tests/master-state.js';
import { apiOk } from './helpers/api.js';
import { listen } from './helpers/http-server.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { createInProcessHerdrStream } from './helpers/master-ux-harness.js';

let engine: Engine;
useTestStore('held_reconnect_retries_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

const initialMaster = () => ({
  master: { agentName: 'master', pane: 'w1:master' as string | null, account: 'test-account', runtime: 'codex' },
  status: 'idle',
  gap: '',
});

// GY-4598 / GY-4680: after drop-terminals, when the first reconnect upgrade is held unanswered,
// LiveTerminal used to spend 250 ms (initial backoff) + 2000 ms (unanswered deadline) + 500 ms
// (post-stale backoff in onclose) = 2750 ms in client timers alone — and waited for attempt.onclose
// before scheduling the retry. On a busy trial host, modest server/browser latency pushed that past
// the 5 s expectation, leaving .live-terminal in 'reconnecting'. This seam holds the first reconnect
// upgrade unanswered, drives LiveTerminal's retry timers through Playwright's fake clock, and gates
// the retry's hello behind 2400 ms of simulated time (no host load, no repeated runs, no wall-time
// pass/fail bound): the pre-GY-4598 timing exceeds 5 s of simulated time (2750 + 2400 > 5000 ms)
// and stays 'reconnecting'; the fix retries immediately at 1000 ms (250 + 1000 + 2400 = 3650 ms <
// 5000 ms) and reaches 'control'.
test('integration:held-reconnect-retries-pinned — a held first reconnect retries fast enough to reach control before 5 s of simulated time under injected retry latency', async () => {
  await ensureDashboardBuilt(process.cwd());
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
  const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
  const coordinator: Principal = { id: 'executor-a', role: 'coordinator' };
  loopPanesRegistry(engine).observe({ configHome: null, session: null, host: 'host-1', running: true, master: 'w1:master' });
  const item = await lifecycle(engine, operator, { type: 'chore', title: 'Watch a worker', criteria: [{ id: 'AC-1', text: 'Proven', proofs: ['e2e:fixture'] }] }, { claim: worker });
  await engine.execute(coordinator, 'session', item.id, { id: 'worker-1', kind: 'implementation', runtime: 'claude', host: 'host-1', workspace: 'w1', agentName: 'work-claude',
    pane: 'w1:worker', attach: 'herdr pane attach w1:worker --workspace w1', subject: `${item.key}: Watch a worker`, state: 'running', observed: 'working', observedAt: new Date().toISOString() }, randomUUID());

  const site = await temporaryDirectory('held-reconnect-retries');
  const stateFile = join(site, 'master.daemon.json');
  const current = initialMaster();
  await saveMasterState(stateFile, current);
  const logFile = join(site, 'herdr.log');
  const http = server(engine, [
    { ...operator, token: 'test-human-operator' } as any,
    { ...coordinator, token: 'test-coordinator' } as any,
  ]);
  const upgrade = http.listeners('upgrade') as ((req: IncomingMessage, socket: Duplex, head: Buffer) => void)[];
  http.removeAllListeners('upgrade');
  const sockets = new Set<Duplex>();
  const timeline: string[] = [];
  let droppedAt = 0;
  const note = (event: string) => { if (droppedAt) timeline.push(`${Date.now() - droppedAt} ms: ${event}`); };
  let holdNext = false, held: Duplex | null = null, dropped = false, retryHelloDelayed = false;
  let markHeld!: () => void;
  const firstReconnectHeld = new Promise<void>(resolve => { markHeld = resolve; });
  let markRetryHelloStarted!: () => void;
  const retryHelloStarted = new Promise<void>(resolve => { markRetryHelloStarted = resolve; });
  let releaseRetryHello!: () => void;
  const retryHelloGate = new Promise<void>(resolve => { releaseRetryHello = resolve; });
  http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (req.url?.startsWith('/api/terminal?')) {
      note(holdNext ? 'held upgrade' : 'retry upgrade');
      if (holdNext) { holdNext = false; held = socket; markHeld(); return; }
      sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    }
    for (const listener of upgrade) listener(req, socket, head);
  });
  const dropTerminalsOnce = () => { droppedAt = Date.now(); dropped = true; holdNext = true; for (const socket of sockets) socket.destroy(); };
  const { url, close } = await listen(http);
  const readSession: SessionReader = async () => {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    const master = state.master ?? {};
    return { account: master.account ?? null, runtime: master.runtime ?? null, pane: master.pane ?? null, state: master.pane ? (state.status ?? 'idle') : 'absent', since: master.startedAt ?? null };
  };
  const streams = createInProcessHerdrStream(stateFile, () => logFile, {
    beforeHello: async () => {
      if (!dropped || retryHelloDelayed) return;
      retryHelloDelayed = true;
      note('retry hello delay starts');
      markRetryHelloStarted();
      await retryHelloGate;
      note('retry hello delay ends');
    },
  });
  const bridgeStopping = new AbortController();
  await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', bridgeStopping.signal, done, readSession, undefined, 20, streams.open));

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1050, height: 720 } });
    await serveXterm(context);
    const page = await context.newPage();
    page.on('websocket', socket => {
      socket.on('framereceived', () => note('browser received frame'));
      socket.on('close', () => note('browser socket closed'));
      socket.on('socketerror', error => note(`browser socket error: ${error}`));
    });
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      const opened: WebSocket[] = (window as any).__terminalSockets = [];
      window.WebSocket = class extends NativeWebSocket {
        constructor(wsUrl: string | URL, protocols?: string | string[]) {
          super(wsUrl, protocols);
          if (String(wsUrl).includes('/api/terminal')) opened.push(this);
        }
      } as typeof WebSocket;
    });
    const { code } = await apiOk(url, 'test-human-operator', 'sign-in-links', { method: 'POST' }) as { code: string };
    await page.goto(`${url}/#sign-in=${code}&master`);
    await page.getByRole('heading', { name: 'Lead', exact: true }).waitFor({ state: 'visible', timeout: 15_000 });
    await page.evaluate(() => { location.hash = '#master/live'; });
    await page.locator('.xterm-rows').filter({ hasText: 'screen of w1:master' }).waitFor({ timeout: 15_000 });
    await page.locator('.live-terminal[data-terminal="control"]').waitFor({ timeout: 15_000 });

    current.master.pane = null; current.master.agentName = '';
    await saveMasterState(stateFile, current);
    await page.getByRole('status').filter({ hasText: 'Lead is restarting…' }).waitFor({ timeout: 15_000 });

    const socketsBeforeDrop = await page.evaluate(() => (window as any).__terminalSockets.length as number);
    // Pause at a fixed future instant, beyond the whole file's five-minute budget.
    // Reading Date.now() first races the CDP round trips and can pause in the past.
    await page.clock.pauseAt(new Date('2026-01-01T02:00:00Z'));
    dropTerminalsOnce();
    await page.locator('.live-terminal[data-terminal="reconnecting"]').waitFor({ timeout: 15_000 });

    const retryLatencyMs = 2_400;
    const budgetMs = 5_000;
    const stepMs = 50;
    let simulatedMs = 0;
    let retryHelloAt: number | null = null;
    let observedSockets = socketsBeforeDrop;
    let back = false;
    while (simulatedMs + stepMs < budgetMs) {
      await page.clock.runFor(stepMs);
      simulatedMs += stepMs;
      const currentSockets = await page.evaluate(() => (window as any).__terminalSockets.length as number);
      if (currentSockets > observedSockets) {
        observedSockets = currentSockets;
        if (observedSockets === socketsBeforeDrop + 1) {
          await firstReconnectHeld;
        } else if (observedSockets === socketsBeforeDrop + 2) {
          await retryHelloStarted;
          await page.waitForFunction(
            expected => (window as any).__terminalSockets.length >= expected && (window as any).__terminalSockets[expected - 1]?.readyState === WebSocket.OPEN,
            observedSockets,
            { timeout: 15_000 },
          );
          retryHelloAt = simulatedMs;
        }
      }
      if (retryHelloAt !== null && simulatedMs - retryHelloAt >= retryLatencyMs) {
        releaseRetryHello();
        await page.locator('.live-terminal[data-terminal="control"]').waitFor({ timeout: 15_000 });
        back = true;
        break;
      }
    }
    await page.clock.resume();

    assert.ok(held, `the seam must hold the first reconnect after the drop; ${timeline.join('; ')}`);
    assert.equal(retryHelloDelayed, true, `the retry hello delay seam must run; ${timeline.join('; ')}`);
    assert.equal(back, true, `after drop-terminals the terminal must return to control before ${budgetMs} ms of simulated time; it stayed ${await page.locator('.live-terminal').getAttribute('data-terminal')} at ${simulatedMs} ms; ${timeline.join('; ')}`);
    assert.ok(simulatedMs < budgetMs, `expected simulated recovery under ${budgetMs} ms, got ${simulatedMs} ms`);

    // The terminal works again: the pane returns and typed keys reach it.
    current.master.pane = 'w1:returned'; current.master.agentName = 'master';
    await saveMasterState(stateFile, current);
    await page.locator('.xterm-rows').filter({ hasText: 'screen of w1:returned' }).waitFor({ timeout: 15_000 });
    await page.locator('.terminal-host').click();
    await page.keyboard.type('retried');
    const typed = async () => (await readFile(logFile, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(entry => entry.pane === 'w1:returned' && entry.command?.type === 'terminal.input').map(entry => entry.command.text).join('');
    for (let wait = 0; wait < 100 && !(await typed()).includes('retried'); wait++) await new Promise(done => setTimeout(done, 50));
    assert.equal(await typed(), 'retried');
    await context.close();
  } finally {
    releaseRetryHello();
    await browser.close();
    bridgeStopping.abort();
    await streams.endAll();
    for (const socket of sockets) socket.destroy();
    (held as Duplex | null)?.destroy();
    await close();
  }
});

// Direct transport/timer seam: even when close() on a stuck CONNECTING socket never fires onclose,
// the unanswered deadline closes it and retries immediately without an extra backoff timer, while
// consecutive unanswered attempts still back off (1000 ms -> 2000 ms).
test('integration:held-reconnect-retries-pinned — unanswered deadline retries immediately even if the stuck socket never emits close, and backs off on consecutive timeouts', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { Terminal } from '@xterm/xterm';
        import LiveTerminal from './web/components/live-terminal';

        export async function run() {
          const timers = new Map();
          const realSetTimeout = window.setTimeout;
          const realClearTimeout = window.clearTimeout;
          let nextId = -1;
          window.setTimeout = (cb, ms, ...args) => {
            if (ms === 250 || ms === 500 || ms === 1000 || ms === 2000 || ms === 4000) {
              const id = nextId--;
              timers.set(id, { ms, cb });
              return id;
            }
            return realSetTimeout(cb, ms, ...args);
          };
          window.clearTimeout = id => {
            if (typeof id === 'number' && id < 0) timers.delete(id);
            else realClearTimeout(id);
          };
          const fireMs = ms => {
            for (const [id, entry] of [...timers]) {
              if (entry.ms === ms) { timers.delete(id); entry.cb(); return true; }
            }
            return false;
          };
          const pendingMs = () => [...timers.values()].map(entry => entry.ms);

          let ready;
          const connected = new Promise(resolve => { ready = resolve; });
          const sockets = [];
          class Socket {
            static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
            readyState = 0;
            silentClose = false;
            closedCalled = false;
            constructor() { sockets.push(this); queueMicrotask(ready); }
            send() {}
            close() { this.closedCalled = true; this.readyState = 3; if (!this.silentClose) this.onclose?.(); }
            open() { this.readyState = 1; this.onopen?.(); }
            message(data) { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(data) }); }
          }
          window.WebSocket = Socket;
          const append = document.head.append.bind(document.head);
          document.head.append = (...nodes) => {
            const script = nodes.find(node => node instanceof HTMLScriptElement);
            if (!script?.src.includes('@xterm/xterm')) { append(...nodes); return; }
            globalThis.Terminal = Terminal;
            script.onload?.(new Event('load'));
          };

          const host = document.createElement('div');
          document.body.append(host);
          const root = createRoot(host);
          const states = [];
          const observer = new MutationObserver(changes => {
            for (const change of changes) states.push(change.target.getAttribute('data-terminal'));
          });
          observer.observe(host, { subtree: true, attributes: true, attributeFilter: ['data-terminal'] });
          flushSync(() => root.render(<LiveTerminal token="test" label="Live session" />));
          await connected;

          const step = async fn => { flushSync(fn); await Promise.resolve(); };
          const hello = s => step(() => { s.open(); s.message({ type: 'hello', mode: 'control', session: { pane: 'w1:master', state: 'idle' } }); });

          // Initial connect succeeds.
          await hello(sockets[0]);
          // Drop the active terminal.
          await step(() => sockets[0].close());
          // First reconnect opens after 250 ms and is held unanswered with a silent close().
          await step(() => fireMs(250));
          const held = sockets[1];
          held.silentClose = true;
          const firedAt1000 = fireMs(1000);
          const socketsAfterDeadline = sockets.length;
          const retryPendingAfterDeadline = pendingMs();
          // Retry socket succeeds immediately without waiting for any extra backoff timer.
          if (sockets[2]) await hello(sockets[2]);
          const stateAfterRetry = host.querySelector('.live-terminal')?.getAttribute('data-terminal');
          const statesAfterRetry = [...states];

          // Inverse path: two consecutive unanswered reconnects back off (1000 ms -> 2000 ms).
          await step(() => sockets.at(-1).close());
          await step(() => fireMs(250));
          const firstDeadline = pendingMs();
          fireMs(1000);
          const secondDeadline = pendingMs();

          flushSync(() => root.unmount());
          observer.disconnect();
          return {
            firedAt1000,
            heldClosed: held.closedCalled,
            socketsAfterDeadline,
            retryPendingAfterDeadline,
            stateAfterRetry,
            states: statesAfterRetry,
            firstDeadline,
            secondDeadline,
            allClosedOnUnmount: sockets.every(s => s.readyState === 3),
          };
        }
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'proof',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const result = await page.evaluate(() => (window as any).proof.run());
    assert.equal(result.firedAt1000, true, 'first held reconnect must time out at 1000 ms');
    assert.equal(result.heldClosed, true, 'the held socket must be closed on deadline');
    assert.equal(result.socketsAfterDeadline, 3, 'deadline must retry immediately without waiting for onclose or another backoff timer');
    assert.equal(result.stateAfterRetry, 'control', 'terminal must reach control on the retry');
    assert.deepEqual(result.states, ['control', 'reconnecting', 'control']);
    assert.deepEqual(result.firstDeadline, [1000], 'first unanswered reconnect deadline is 1000 ms');
    assert.deepEqual(result.secondDeadline, [2000], 'second consecutive unanswered reconnect backs off to 2000 ms');
    assert.equal(result.allClosedOnUnmount, true, 'unmount closes every socket');
  } finally {
    await browser.close();
  }
});

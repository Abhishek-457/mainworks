import { listen } from './helpers/http-server.js';
import { patchEnv } from './helpers/env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/cli/context.js';
import { requestWorkerVerification } from '../src/cli/worker-verification.js';
import { gitRepo } from './helpers/git-repo.js';

test('unit:worker-verification-long-wait — verify survives six minutes before headers, is resent when dropped after them; refusal and unreachable stay distinct', async t => {
  const { root, head } = await gitRepo({ label: 'verification-long-wait', files: {}, message: 'fixture' });
  let mode: 'long' | 'drop-once' | 'refusal' | 'disconnect' = 'long';
  let submitted = false, verificationCalls = 0, nudge: NodeJS.Timeout | undefined;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  // AbortSignal.timeout uses internal timers: connect its requested duration to the virtual clock.
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  const { url, close } = await listen(async (req, res) => {
    if (req.url === '/healthz') { res.end('{}'); return; }
    let body = ''; for await (const chunk of req) body += chunk;
    if (req.url?.endsWith('/worker-verification')) {
      verificationCalls++; clearInterval(nudge);
      assert.equal(req.headers.authorization, 'Bearer test-token');
      assert.ok(req.headers['idempotency-key']);
      assert.deepEqual(JSON.parse(body), { mode: 'verify', head, epoch: 1 });
      if (mode === 'disconnect' || mode === 'drop-once') { t.mock.timers.tick(6 * 60_000); if (mode === 'drop-once') mode = 'long'; req.socket.destroy();
        // The CLI's one-second reconnect pause runs on the mocked clock: move it along until the resend arrives.
        let ticks = 0; nudge = setInterval(() => { if (ticks++ < 5) t.mock.timers.tick(1_000); }, 20); return; }
      if (mode === 'refusal') { res.writeHead(409); res.end('{"error":"verification refused"}'); return; }
      t.mock.timers.tick(6 * 60_000);
      res.end(JSON.stringify({ record: { key: 'GY-1', head, clean: true, at: new Date().toISOString(), ran: [], outstanding: [] }, rerun: { flaked: [], baseFailures: [] } }));
      return;
    }
    assert.equal(req.url, '/api/work/id-1/submit');
    assert.deepEqual(JSON.parse(body), { epoch: 1, head });
    submitted = true; res.end('{"submitted":true}');
  });
  const restoreEnv = patchEnv({ MAINWORKS_URL: url, MAINWORKS_TOKEN: 'test-token', MAINWORKS_TOKEN_FILE: undefined });
  const complete = async () => {
    const context = await createContext('complete', 'GY-1', ['1', '--head', head], false);
    context.repositoryRoot = () => root;
    context.print = () => {};
    await requestWorkerVerification(context, { id: 'id-1', key: 'GY-1' }, { mode: 'verify', epoch: 1 });
  };
  try {
    await complete();
    assert.equal(submitted, false);
    // Verification records are local-only, as in an assigned repository.
    await import('node:fs/promises').then(fs => fs.writeFile(`${root}/.git/info/exclude`, '.mainworks/\n'));
    // 2026-12-05: a redeploy dropped a host trial 18 minutes in, and the CLI gave up without resending it.
    mode = 'drop-once';
    const dropped = verificationCalls;
    await complete();
    assert.equal(verificationCalls, dropped + 2, 'a request dropped after the reconnect window is resent');
    for (const next of ['refusal', 'disconnect'] as const) {
      mode = next; submitted = false;
      const before = verificationCalls;
      await assert.rejects(complete(), next === 'disconnect' ? /Control plane unreachable.*after 60 seconds/ : next === 'refusal' ? /verification refused/ : /Worker verification timed out.*after 60 minutes/);
      assert.equal(submitted, false);
      assert.equal(verificationCalls, before + (next === 'disconnect' ? 2 : 1), 'no replay of an HTTP refusal; a drop is resent once its window opens');
    }
    // A closed listener is an actual connection failure, not a verification timeout.
    await close();
    const context = await createContext('complete', 'GY-1', [], false);
    t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
    t.mock.method(Date, 'now', (() => { let now = 0; return () => now += 60_000; })());
    await assert.rejects(context.api('work/id-1/worker-verification', {}), /Control plane unreachable.*after 60 seconds/);
  } finally {
    clearInterval(nudge);
    await close();
    restoreEnv();
  }
});

// GY-5029: the three 30-minute idle Builder endings in 24 h (GY-4693 attempt 9, GY-4695 attempts 3 and 7) each went
// silent right after committing a clean head: the session was waiting on `check trial`, whose request the control plane
// holds open until a build machine runs the head (up to 55 minutes), printing nothing while it is queued. The watch saw no
// log, CPU or file change and ended the attempt at 30 minutes. Now the watch asks the control plane first: a session
// waiting on its host verification goes on (and says so in its log); once nothing is pending, idleness ends it as before.
// Real server, real queue, real watch supervisor; time runs on an injected clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { assignmentWaiting, sessionIdleMs, supervise } from '../src/session-watch.js';
import type { Engine } from '../src/engine.js';

const minute = 60_000;
const worker = { id: 'worker', role: 'worker' as const }, operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
const credentials = [{ ...worker, token: 'worker-test-token' }, { id: 'host', role: 'coordinator' as const, token: 'host-test-token' }];
let engine: Engine, url = '';
useTestStore('idle-builder-hang-pinned', { leaseSeconds: 7200, principals: [operator, ...credentials], credentials }, ctx => { ({ engine, url } = ctx); });

const size = (file: string) => { try { return statSync(file).size; } catch { return 0; } };
const call = (path: string, token: string, body?: unknown) => fetch(`${url}/api/${path}`, {
  method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: body === undefined ? undefined : JSON.stringify(body),
});

test('unit:idle-builder-hang-pinned — a session silent while its check trial is queued or running goes on past 30 minutes; once the trial answers, 30 idle minutes end it with that cause', { timeout: 120_000 }, async () => {
  assert.equal(sessionIdleMs, 30 * minute, 'the 30-minute idle ceiling stays');
  const work = await lifecycle(engine, operator, { type: 'feature', title: 'Idle hang', criteria: [{ id: 'AC-1', text: 'Flow passes', proofs: ['e2e:flow'] }] }, { claim: worker });
  await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'test', path: '/tmp/unused', branch: `mainworks/${work.key.toLowerCase()}-1` }, randomUUID());

  // The Builder commits and runs `check trial`: the request waits on a build machine.
  const trial = call(`work/${work.id}/worker-verification`, 'worker-test-token', { mode: 'trial', head: 'a'.repeat(40), epoch: 1 }).then(response => response.json());
  const waitingOn = assignmentWaiting(1, ['node', 'mainworks.mjs', 'watch', work.key, '1', '--', 'codex'], { MAINWORKS_URL: url, MAINWORKS_TOKEN: 'worker-test-token' });
  assert.ok(waitingOn);
  for (let i = 0; i < 100 && !(await waitingOn()); i++) await delay(10);
  assert.equal(await waitingOn(), 'its check trial (queued)');

  // The supervised session prints once, then sits on the trial: no output, no CPU, no file change.
  const log = join(await temporaryDirectory('idle-builder-hang-'), 'run.jsonl');
  let current = 0, nextId = 0, done = false;
  const tasks = new Map<number, { at: number; every: number | null; fn: () => void }>();
  const add = (fn: () => void, ms = 0, every: number | null = null) => { const id = ++nextId; tasks.set(id, { at: current + Math.max(0, ms), every, fn }); return id; };
  const remove = (id: unknown) => { tasks.delete(id as number); };
  const clock = { now: () => current, setTimeout: (fn: () => void, ms?: number) => add(fn, ms), clearTimeout: remove, setInterval: (fn: () => void, ms?: number) => add(fn, ms, Math.max(1, ms ?? 0)), clearInterval: remove };
  const causes: string[] = [];
  const renew = async () => ({ updatedAt: new Date(0).toISOString(), lease: { epoch: 1, expiresAt: new Date(240 * minute).toISOString() } });
  const supervising = supervise(process.execPath, ['-e', "console.log('started'); setInterval(() => {}, 1000)"], 1, renew,
    { intervalMs: minute, graceMs: 50, clock, log, worktree: dirname(log), session: { surrender: async cause => { causes.push(cause); }, waitingOn } });
  void supervising.finally(() => { done = true; });
  while (size(log) === 0) await delay(5);

  let answeredAt = -1, takenId = '';
  while (!done && current < 150 * minute) {
    for (let i = 0; i < 4; i++) await Promise.resolve();
    // At minute 40 a build machine takes the trial; at minute 70 it answers and `check trial` returns.
    if (current >= 40 * minute && answeredAt < 0) {
      const taken = await (await call('worker-verifications/take', 'host-test-token', { host: 'test' })).json() as { id: string }[];
      if (taken.length) {
        assert.equal(await waitingOn(), 'its check trial (running)');
        answeredAt = 0;
        takenId = taken[0]!.id;
      }
    }
    if (current >= 70 * minute && answeredAt === 0) {
      const finished = await call('worker-verifications/finish', 'host-test-token', { id: takenId, result: { head: 'a'.repeat(40), host: 'gy-compute@build', passed: true, failures: [], output: 'ok' } });
      assert.equal(finished.status, 200, await finished.clone().text());
      assert.equal((await trial).passed, true);
      assert.equal(await waitingOn(), null);
      answeredAt = current;
    }
    let soonest: [number, { at: number; every: number | null; fn: () => void }] | undefined;
    for (const entry of tasks) if (!soonest || entry[1].at < soonest[1].at) soonest = entry;
    if (!soonest) { await delay(1); continue; }
    const [id, task] = soonest;
    current = task.at;
    if (task.every !== null) task.at = current + task.every; else tasks.delete(id);
    task.fn();
    await delay(20);
  }
  const code = await Promise.race([supervising, delay(10_000).then(() => 'still running')]);
  const text = readFileSync(log, 'utf8');
  assert.equal(code, 1, 'the session ends once it is idle with nothing pending');
  assert.match(text, /quiet for 30 minutes while waiting on its check trial \((queued|running)\); the session goes on/);
  assert.deepEqual(causes, ['the session wrote no output, used no CPU and changed no file for 30 minutes'], 'the idle cause is recorded and the slot freed');
  // It outlived the 30-minute ceiling twice while the trial was pending, and ended within one idle window of the answer.
  assert.ok(answeredAt >= 70 * minute && current > answeredAt && current - answeredAt <= 31 * minute, `ended at minute ${current / minute}, trial answered at ${answeredAt / minute}`);
});

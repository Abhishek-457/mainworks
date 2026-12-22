import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import type { SessionHandle } from '../src/model/sessions.js';
import { coordinationSnapshot } from '../src/server/work-view.js';
import { runLogLines } from '../src/session-watch.js';
import { runLogTail, workerRunsDirectory } from '../src/headless-session.js';
import { workerLaunchHealth, earlyExitKey } from '../src/daemon/worker-launch-health.js';
import { launchBackoff } from '../src/daemon/sessions.js';
import type { Cycle } from '../src/daemon/cycle.js';

// GY-5026: of the 49 attempts in the 24 h to 04:00Z on 2026-12-06 that the watch supervisor ended because
// the agent process exited (code 0) while its lease was live, 44 were Muse Builders (0 of 44 Muse attempts
// submitted): `muse exec` ended its one task after minutes of edits, before complete. The loop read each
// as recovered, recorded no ending and relaunched the same runtime (GY-4830: 7 Muse attempts in 6 minutes).
let store: Store, engine: Engine;
useTestStore('exit-zero-live-lease-cause-pinned', {}, ctx => { ({ store, engine } = ctx); });

const operator = { id: 'operator', role: 'admin', sessionKind: 'human' } as const;
const worker = { id: 'worker-a', role: 'worker', sessionKind: 'ai' } as const;

/** One Muse attempt replayed: a real claim, a real process whose output the run log keeps, exit 0, then the supervisor's release. */
async function museExitsZero(root: string, lines: string[]) {
  const work = await engine.execute(operator, 'create', null, { title: `Muse stops early ${randomUUID()}`, type: 'chore', priority: 2,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:exit-zero-live-lease-cause-pinned', 'e2e:create-work-item'] }] }, randomUUID());
  await engine.execute(operator, 'ready', work.id, {}, randomUUID());
  const claimed = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
  const epoch = claimed.lease!.epoch, run = randomUUID(), log = join(workerRunsDirectory(root), run, 'log.jsonl');
  await mkdir(join(workerRunsDirectory(root), run), { recursive: true });
  const startedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  const child = spawn(process.execPath, ['-e', `for (const line of ${JSON.stringify(lines)}) console.log(line); process.exit(0);`], { stdio: ['ignore', 'pipe', 'pipe'] });
  runLogLines(child.stdout, 'stdout', log); runLogLines(child.stderr, 'stderr', log);
  const [code] = await once(child, 'close');
  await engine.execute(worker, 'release', work.id, { epoch, cause: `Watch supervisor ended attempt ${epoch}: the agent process exited (code ${code}) while its lease was live` }, randomUUID());
  const item = coordinationSnapshot({ work: [(await store.workItem(work.id))!] }).work[0]!;
  const session: SessionHandle = { id: `${worker.id}:${epoch}`, kind: 'implementation', principal: worker.id, runtime: 'muse', host: 'machine-a', state: 'finished',
    startedAt, runtimeStartedAt: startedAt, transcript: `run:${run}`, subject: item.title } as SessionHandle;
  return { item, session, epoch };
}

test('unit:exit-zero-live-lease-cause-pinned — a Builder that exits 0 without submitting has its run log read: an early stop is recorded as its ending and keeps its runtime off the item; a sign-out holds the account', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('exit-zero-live-lease');
  const config = loopConfig(), state = loopState(config);
  const held: string[] = [];
  const effects = loopEffects({ sessionScreen: session => runLogTail(root, session.transcript!.slice(4)), holdSignedOutWorker: async (_session, reason) => { held.push(reason); } });
  const health = (item: Parameters<typeof workerLaunchHealth>[1], session: SessionHandle) => workerLaunchHealth({ config, state, effects, clock: Date.now() } as Cycle, item, session);

  // An early stop: the agent ended its turn mid-change, five minutes in.
  const early = await museExitsZero(root, ['Edited src/daemon/cycle.ts.', 'Next I will run the tests and then submit the change.']);
  const reason = await health(early.item, early.session);
  assert.equal(reason, `${early.item.key} epoch ${early.epoch}: the muse session stopped (code 0) without submitting; it last said: Edited src/daemon/cycle.ts. / Next I will run the tests and then submit the change.`);
  assert.equal(state.actions[earlyExitKey(early.item)]?.state, 'failed', 'the ending is recorded, not forgiven as recovered');
  assert.equal(state.actions[earlyExitKey(early.item)]?.detail, reason);
  assert.ok(launchBackoff(state, 'muse', early.item, Date.now()), 'Muse is kept off the item, so the next attempt goes to another runtime');
  assert.equal(launchBackoff(state, 'codex', early.item, Date.now()), null, 'other runtimes stay eligible');
  assert.equal(await health(early.item, early.session), reason, 'a later cycle reports the same ending once');
  assert.deepEqual(held, []);

  // A sign-out printed as the last thing before a clean exit holds the account instead.
  const out = await museExitsZero(root, ['missing meta credentials: run `muse login`']);
  assert.equal(await health(out.item, out.session), 'The muse account is signed out: missing meta credentials: run `muse login`');
  assert.deepEqual(held, ['missing meta credentials: run `muse login`']);
  assert.equal(launchBackoff(state, 'muse', out.item, Date.now()), null, 'a signed-out account is not charged to the item');
});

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

// GY-5406: 6 attempts in 24 h exited with 'Not logged in · Please run /login'. Session-watch names that line in the
// attempt's ending, but the loop read only the run log, which it skips past 4000 chars, so the account kept being dispatched.
let store: Store, engine: Engine;
useTestStore('login-expired-exit-cause-holds-account', {}, ctx => { ({ store, engine } = ctx); });

const operator = { id: 'operator', role: 'admin', sessionKind: 'human' } as const;
const worker = { id: 'worker-a', role: 'worker', sessionKind: 'ai' } as const;

/** One Claude attempt replayed: a real claim, a real process that works at length then prints the sign-out and exits 1, and the supervisor's release naming it. */
async function signedOutMidRun(root: string, line = 'Not logged in · Please run /login') {
  const work = await engine.execute(operator, 'create', null, { title: `Signed out mid-run ${randomUUID()}`, type: 'chore', priority: 2,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:login-expired-exit-cause-holds-account', 'e2e:create-work-item'] }] }, randomUUID());
  await engine.execute(operator, 'ready', work.id, {}, randomUUID());
  const claimed = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
  const epoch = claimed.lease!.epoch, run = randomUUID(), log = join(workerRunsDirectory(root), run, 'log.jsonl');
  await mkdir(join(workerRunsDirectory(root), run), { recursive: true });
  const startedAt = new Date(Date.now() - 20 * 60_000).toISOString();
  const script = `for (let n = 0; n < 200; n++) console.log('Edited src/daemon/cycle.ts line ' + n + ' and ran the affected tests.'); console.error(${JSON.stringify(line)}); process.exit(1);`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  runLogLines(child.stdout, 'stdout', log); runLogLines(child.stderr, 'stderr', log);
  const [code] = await once(child, 'close');
  await engine.execute(worker, 'release', work.id, { epoch, cause: `Watch supervisor ended attempt ${epoch}: the agent process exited (code ${code}) while its lease was live: ${line}` }, randomUUID());
  const item = coordinationSnapshot({ work: [(await store.workItem(work.id))!] }).work[0]!;
  const session: SessionHandle = { id: `${worker.id}:${epoch}`, kind: 'implementation', principal: worker.id, runtime: 'claude', host: 'machine-a', state: 'finished',
    startedAt, runtimeStartedAt: startedAt, transcript: `run:${run}`, subject: item.title } as SessionHandle;
  return { item, session, epoch };
}

test('unit:login-expired-exit-cause-holds-account — a Builder whose ending names a sign-out holds its account, however long its run log or with no screen at all', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('login-expired-exit-cause');
  // A pane screen holds the whole run; the run log tail may be cut to 4000 chars; either way past what detectLoggedOut reads, or absent.
  for (const screenOf of [(session: { transcript?: string | null }) => runLogTail(root, session.transcript!.slice(4), 64_000), async () => null]) {
    const config = loopConfig(), state = loopState(config);
    const held: string[] = [];
    const effects = loopEffects({ sessionScreen: screenOf, holdSignedOutWorker: async (_session, reason) => { held.push(reason); } });
    const out = await signedOutMidRun(root);
    const screen = await screenOf(out.session);
    if (screen) assert.ok(screen.length > 4000, 'the run log is past what the screen reader judges');
    const reason = await workerLaunchHealth({ config, state, effects, clock: Date.now() } as Cycle, out.item, out.session);
    assert.equal(reason, 'The claude account is signed out: Not logged in · Please run /login');
    assert.deepEqual(held, ['Not logged in · Please run /login'], 'the account is held for the line the runtime printed');
    assert.equal(state.actions[earlyExitKey(out.item)], undefined, 'no strike is charged to the item');
    assert.equal(launchBackoff(state, 'claude', out.item, Date.now()), null, 'the runtime stays eligible for the item on another account');
  }

  // A login the host could not lend names no sign-out: the account is not held.
  const config = loopConfig(), state = loopState(config);
  const held: string[] = [];
  const effects = loopEffects({ sessionScreen: async () => null, holdSignedOutWorker: async (_session, reason) => { held.push(reason); } });
  const waited = await signedOutMidRun(root, 'No usable login for claude: not logged in');
  assert.equal(await workerLaunchHealth({ config, state, effects, clock: Date.now() } as Cycle, waited.item, waited.session), 'The claude session waited for a usable login');
  assert.deepEqual(held, []);
});

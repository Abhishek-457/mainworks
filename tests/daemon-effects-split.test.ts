import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChildRun } from '../src/child-runner.js';
import { daemonEffects } from '../src/daemon/effects.js';
import { mergeRecordKey } from '../src/daemon/cycle-merge-writer.js';
import type { MergeRecordEvent } from '../src/merge-writer/executor.js';
import type { SessionHandle } from '../src/model/sessions.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5291: the session-ending effects and the merge writer's ports left effects-production.ts for
// effects-session-endings.ts and effects-merge-writer.ts, which daemonEffects incorporates. The
// move changes nothing the loop sees: every moved member is still a member of the effects the loop
// acts through, still keeps the attempt's work in its own worktree and records through the
// coordinator's mutation it is given, and the merge writer's ports are still read from the live
// configuration when used — never when the effects are built.

/** The session-ending effects GY-5291 moved, by member name. */
const sessionEnding = ['holdSignedOutWorker', 'workerRunRecord', 'markAccountBroken', 'holdBrokenRuntime', 'sessionHasLog', 'endSilentLaunch', 'endExpiredLease', 'worktreeState', 'endAttemptBound', 'releaseRegistrySession', 'endRegistrySession', 'reclaimLease', 'removeWorktree'] as const;
const HOST = 'loop-host';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A Builder's session handle as the loop records it, with no durable run record on this host. */
const session = (epoch: number | undefined, id = 'worker-a:3') => ({ id, kind: 'implementation', principal: 'worker-a', epoch, runtime: 'claude', host: HOST, tab: null, pane: null, agentName: 'agent-builder', role: null, head: null, attach: null, transcript: null, subject: 'GY-1', startedAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z', endedAt: null, state: 'running', outcome: null }) as unknown as SessionHandle;
/** The loop's own command runner over a real checkout, as a test hands it to the production wiring. */
const runner = () => ((command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })) as unknown as ChildRun;

test('unit:daemon-effects-split — the effects the loop acts through hold every moved session-ending member: each ending keeps the attempt\'s work in its own worktree and records through the mutation, a refusal reaches the caller, and a session with no run record holds no account', async () => {
  const { root: install } = await gitRepo({ label: 'daemon-effects-split', files: { '.gitignore': '.mainworks/\n', 'README.md': 'base\n' } });
  const worktree = join(install, '.mainworks', 'worktrees', 'gy-1-1');
  git(install, 'worktree', 'add', '-q', '-b', 'mainworks/gy-1-1', worktree);
  const posted: { path: string; data: any; key?: string }[] = [];
  let refusal: Error | null = null;
  const effects = daemonEffects(install, loopConfig({ hostId: HOST }), {
    snapshot: async () => ({ work: [], now: new Date().toISOString() }),
    mutate: async (path, data, key) => { if (refusal) throw refusal; posted.push({ path, data, key }); return {}; },
    run: runner(),
  });
  for (const name of [...sessionEnding, 'mergeWriter']) assert.ok(Object.hasOwn(effects, name), `${name} is still a member of the effects the loop acts through`);
  const space = { host: HOST, epoch: 1, path: worktree, owner: 'worker-a', branch: 'mainworks/gy-1-1' };
  const item = workFixture({ key: 'GY-1', workspaces: [space] });
  const base = git(worktree, 'rev-parse', 'HEAD');
  const capacities = () => posted.filter(entry => entry.path === `work/${item.id}/capacity`).map(entry => entry.data);

  // The attempt's reading of its worktree: clean, then a fingerprint of what changed that each further edit advances, then clean again.
  assert.deepEqual(await effects.worktreeState!({ path: worktree, epoch: 1 }), { head: base, dirty: null });
  await writeFile(join(worktree, 'finding.ts'), 'export const found = 1;\n');
  const dirty = await effects.worktreeState!({ path: worktree, epoch: 1 });
  assert.equal(dirty?.head, base);
  assert.match(dirty!.dirty!, /^[0-9a-f]{16}$/);
  await writeFile(join(worktree, 'finding.ts'), 'export const found = 2;\n');
  assert.notEqual((await effects.worktreeState!({ path: worktree, epoch: 1 }))?.dirty, dirty?.dirty, 'an edit to the same file advances the fingerprint');

  // A lapsed lease on this host: what the attempt had not committed becomes one WIP commit on its own branch before any cleanup, and the exhaustion that ends the lease names it.
  const expired = await effects.endExpiredLease!(item, { epoch: 1, owner: 'worker-a' });
  assert.equal(expired?.state, 'committed');
  assert.equal(expired?.commit, git(worktree, 'rev-parse', 'HEAD'));
  assert.equal(expired?.branch, 'mainworks/gy-1-1');
  assert.equal(git(worktree, 'status', '--porcelain'), '', 'the worktree is clean once its work is kept');
  assert.deepEqual(capacities(), [{ event: 'exhausted', role: 'worker', epoch: 1, cause: 'interrupted', profile: 'worker-a', account: null, runtime: null,
    reason: 'was ended by its lapsed lease: nothing was submitted, and its uncommitted work was kept before the worktree cleanup', resetsAt: null, partialWork: expired }]);
  assert.match(posted.at(-1)!.key!, uuid, 'each capacity write is its own request');
  // The same lease for an attempt whose worktree stands on another host: nothing of it is this host's to keep or record.
  assert.equal(await effects.endExpiredLease!({ ...item, workspaces: [{ ...space, host: 'another-host' }] }, { epoch: 1, owner: 'worker-a' }), null);
  assert.equal(capacities().length, 1);

  // A silent launch ends with nothing kept; a refused record is the caller's error, never a silent success.
  await effects.endSilentLaunch!(item, session(undefined, 'worker-a:4'), 'wrote no run log line');
  assert.deepEqual(capacities().at(-1), { event: 'exhausted', role: 'worker', epoch: 4, cause: 'interrupted', profile: 'worker-a', account: null, runtime: 'claude',
    reason: 'wrote no run log line', resetsAt: null, partialWork: { state: 'not-applicable', detail: 'the silent launch wrote no run log line' } });
  const written = posted.length;
  refusal = new Error('the control plane refused the capacity write');
  await assert.rejects(effects.endSilentLaunch!(item, session(undefined, 'worker-a:4'), 'wrote no run log line'), /refused the capacity write/);
  assert.equal(posted.length, written, 'the refused write is not recorded as made');
  refusal = null;

  // The attempt bound's stop of an attempt this host holds no worktree for: nothing kept, and the ending names why.
  const stopped = await effects.endAttemptBound!(item, session(2), 'no file change for 20 minutes');
  assert.deepEqual(stopped, { state: 'not-applicable', detail: 'the bound stop found no registered worktree on this host to keep work from' });
  assert.deepEqual(capacities().at(-1), { event: 'exhausted', role: 'worker', epoch: 2, cause: 'interrupted', profile: 'worker-a', account: null, runtime: 'claude',
    reason: 'stopped by the attempt bound: no file change for 20 minutes', ending: 'no file change for 20 minutes', resetsAt: null, partialWork: stopped });

  // The lease's reconciliation on the control plane, then the attempt's worktree itself: gone from the disk it stood on, while anything else is left alone.
  await effects.reclaimLease!(item);
  assert.deepEqual([posted.at(-1)?.path, posted.at(-1)?.data, typeof posted.at(-1)?.key], [`work/${item.id}/resync`, {}, 'string']);
  assert.match(posted.at(-1)!.key!, uuid);
  assert.equal(await effects.removeWorktree!(worktree, true), true);
  assert.equal(existsSync(worktree), false);
  assert.equal(await effects.removeWorktree!(install, true), false);
  assert.equal(existsSync(join(install, 'README.md')), true);

  // A session with no durable run record on this host holds no account and has no log to read: nothing is written for it.
  const recordless = session(undefined);
  const holds = posted.length;
  assert.equal(effects.sessionHasLog!(recordless), null);
  assert.equal(effects.sessionHasLog!({ ...recordless, transcript: 'run:00000000-0000-4000-8000-000000000000' }), null, 'a run this host does not hold has no log');
  assert.equal(effects.workerRunRecord!(recordless, worktree), null);
  await effects.holdSignedOutWorker!(recordless, 'logged out', Date.now());
  await effects.holdBrokenRuntime!(recordless, 'bash: command not found', Date.now());
  assert.equal(posted.length, holds);
});

test('unit:daemon-effects-split — mergeWriter is still an accessor, so each access answers the configuration as it stands then, and createWork and attest exist only while it names the operator agent', async () => {
  const root = await temporaryDirectory('daemon-effects-split-merge-writer');
  let config = loopConfig();
  const posted: { path: string; data: unknown; key?: string }[] = [];
  const effects = daemonEffects(root, () => config, {
    snapshot: async () => ({ work: [], now: new Date().toISOString() }),
    mutate: async (path, data, key) => { posted.push({ path, data, key }); return {}; },
    run: (async () => { throw new Error('building the merge writer\'s ports runs no command'); }) as never,
  });
  const descriptor = Object.getOwnPropertyDescriptor(effects, 'mergeWriter')!;
  assert.equal(typeof descriptor.get, 'function', 'mergeWriter is an accessor of the effects: a spread would have read it once here, at construction');
  assert.deepEqual([descriptor.set, descriptor.enumerable, descriptor.configurable], [undefined, true, true]);
  const first = effects.mergeWriter!;
  assert.equal(first.baseBranch, 'main');
  config = { ...config, baseBranch: 'develop' };
  const second = effects.mergeWriter!;
  assert.equal(second.baseBranch, 'develop', 'each access is read from the configuration as it stands then');
  assert.notEqual(second, first);
  assert.equal(first.baseBranch, 'main', 'an earlier read keeps the configuration it was read from');
  assert.equal('createWork' in first, false, 'no operator agent named: no re-land is filed');
  assert.equal('attest' in first, false);
  config = { ...config, operatorAgent: { id: 'mainworks-master-operator', credentialFile: '/outside/operator.token' } };
  const provisioned = effects.mergeWriter!;
  assert.equal(typeof provisioned.createWork, 'function');
  assert.equal(typeof provisioned.attest, 'function');
  config = loopConfig();
  assert.equal('createWork' in effects.mergeWriter!, false, 'the operator agent withdrawn, the next read files none again');

  // The ports still write through the mutation: a merge step under its record key, a note and a case run under their own.
  const item = workFixture({ key: 'GY-1' });
  const event: MergeRecordEvent = { kind: 'pushed', mergeSha: 'a'.repeat(40), pushedAt: new Date().toISOString() };
  await second.record(item, event);
  await second.note?.(item, 'queued behind the batch gate', 'note-key');
  await provisioned.recordCaseRun?.('smoke', { verdict: 'pass' }, 'case-key');
  assert.deepEqual(posted, [
    { path: `work/${item.id}/merge-record`, data: event, key: mergeRecordKey(item, event) },
    { path: `work/${item.id}/request`, data: { type: 'note', reason: 'queued behind the batch gate' }, key: 'note-key' },
    { path: 'scenarios/smoke/runs', data: { verdict: 'pass' }, key: 'case-key' },
  ]);
});

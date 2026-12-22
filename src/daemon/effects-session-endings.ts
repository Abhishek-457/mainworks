// Concern: the effects that end a session's or an attempt's hold, split from effects-production.ts (GY-5291) — the account holds an ended Builder leaves, its silent-launch, lapsed-lease and attempt-bound endings with the worktree reading the bound judges by, the registry sessions the close step releases, the lease's reconciliation and the attempt worktree's removal.
import type { DaemonEffects } from './effects.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildRun } from '../child-runner.js';
import type { MasterConfig } from '../master/profiles.js';
import { transcriptRun, type SessionHandle } from '../model/sessions.js';
import { preservePartialWork } from '../master/launch.js';
import { removeAttemptWorktree } from '../master/worktrees.js';
import { recordBrokenAccount, recordLoggedOut, recordRuntimeBroken } from '../master/environments.js';
import { endRegistrySlot, endRegistrySessionById } from '../master/registry-slot.js';
import { testRunIn } from '../master/local-jobs.js';
import { cancelWorkerRun, cliCallMark, readWorkerRecord, runHasLog, workerRunsDirectory } from '../headless-session.js';

/**
 * GY-2961, GY-5231: reads an attempt worktree's HEAD commit and a fingerprint of every uncommitted
 * change (tracked or untracked). Hashing each dirty/untracked file's contents (or stat for large
 * files) ensures repeated edits to the same file without committing still advance the fingerprint.
 */
export async function readWorktreeState(path: string, run: ChildRun): Promise<{ head: string | null; dirty: string | null; testing?: true } | null> {
  const reading = await readGitState(path, run);
  // GY-5259: a test script the attempt runs in its checkout counts as progress in the close step.
  return reading && testRunIn(path) ? { ...reading, testing: true } : reading;
}
async function readGitState(path: string, run: ChildRun): Promise<{ head: string | null; dirty: string | null } | null> {
  let head: string | null;
  try { head = String(await run('git', ['-C', path, 'rev-parse', 'HEAD'], { timeoutMs: 30_000 })).trim() || null; } catch { return null; }
  let raw = '';
  try { raw = String(await run('git', ['-C', path, 'status', '--porcelain', '-uall', '-z'], { timeoutMs: 30_000 })); } catch { raw = ''; }
  if (!raw) return { head, dirty: null };
  const hash = createHash('sha256').update(raw);
  const entries = raw.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!, code = entry.slice(0, 2), file = entry.slice(3);
    if (code.includes('R') || code.includes('C')) i += 1;
    if (!file) continue;
    const full = join(path, file);
    const info = await stat(full).catch(() => null);
    hash.update('\0').update(file).update('\0');
    if (!info) hash.update('missing');
    else if (info.isFile() && info.size <= 1_048_576) {
      const content = await readFile(full).catch(() => null);
      hash.update(content ?? `${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
    } else hash.update(`${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
  }
  return { head, dirty: hash.digest('hex').slice(0, 16) };
}

/**
 * The session-ending effects of one coordinator process: over its checkout `root`, its live configuration `current`, its
 * command runner and the coordinator's mutation. daemonEffects spreads these members in.
 */
export function sessionEndingEffects(deps: {
  root: string;
  current: () => MasterConfig;
  run: ChildRun;
  mutate: (path: string, data: unknown, requestId?: string) => Promise<any>;
}): Pick<DaemonEffects, 'holdSignedOutWorker' | 'workerRunRecord' | 'markAccountBroken' | 'holdBrokenRuntime' | 'sessionHasLog' | 'endSilentLaunch' | 'endExpiredLease' | 'worktreeState' | 'endAttemptBound' | 'releaseRegistrySession' | 'endRegistrySession' | 'reclaimLease' | 'removeWorktree'> {
  const { root, current, run, mutate } = deps;
  /** A headless run's durable record (GY-5069): the account it names and whether its session's Mainworks CLI calls left their mark in its worktree; null for a session this installation holds no run of. */
  const runRecord = (session: Pick<SessionHandle, 'transcript'>) => { const id = transcriptRun(session.transcript); return id ? readWorkerRecord(join(workerRunsDirectory(root), id)) : null; };
  const workerRunRecord: NonNullable<DaemonEffects['workerRunRecord']> = (session, worktree) => {
    const record = runRecord(session);
    return record ? { account: record.account, calledCli: existsSync(cliCallMark(worktree, root, record.epoch)) } : null;
  };
  return {
    holdSignedOutWorker: async (session, reason, endedAt) => {
      const account = runRecord(session)?.account;
      if (account) await recordLoggedOut(current(), account, reason, undefined, endedAt);
    },
    workerRunRecord,
    markAccountBroken: (account, reason, at) => recordBrokenAccount(current(), account, reason, undefined, at),
    holdBrokenRuntime: async (session, line, endedAt) => {
      const account = runRecord(session)?.account;
      if (account) await recordRuntimeBroken(current(), account, line, undefined, endedAt);
    },
    // GY-4719: whether a headless worker run on this host has written any run log line yet, and its silent-launch stop.
    sessionHasLog: session => {
      const id = transcriptRun(session.transcript);
      return id ? runHasLog(root, id) : null;
    },
    endSilentLaunch: async (item, session, reason) => {
      cancelWorkerRun(root, transcriptRun(session.transcript), session.agentName, reason);
      const epoch = session.epoch ?? Number(/:(\d+)$/.exec(session.id)?.[1]);
      await mutate(`work/${item.id}/capacity`, {
        event: 'exhausted', role: 'worker', epoch, cause: 'interrupted',
        profile: session.principal.slice(0, 80), account: null, runtime: session.runtime?.slice(0, 40) ?? null,
        reason: reason.slice(0, 500), resetsAt: null,
        partialWork: { state: 'not-applicable' as const, detail: 'the silent launch wrote no run log line' },
      }, randomUUID());
    },
    // GY-2953: a lease a supervisor's time bound or a worker's silence ended without a submission
    // still holds the attempt's work in its worktree. Before the cleanup removes that tree, the
    // uncommitted rest is committed on the attempt's own branch and the capacity record that ends
    // the lease names the commit, so the redispatch's handoff advertises it instead of sending the
    // next worker back to the shared base to redo the attempt blind.
    endExpiredLease: async (item, lease) => {
      const space = item.workspaces?.find(entry => entry.epoch === lease.epoch);
      if (!space || space.host !== current().hostId) return null;
      const partialWork = await preservePartialWork(space.path, `${item.key} attempt ${lease.epoch} expired`, run);
      await mutate(`work/${item.id}/capacity`, {
        event: 'exhausted', role: 'worker', epoch: lease.epoch, cause: 'interrupted',
        profile: lease.owner.slice(0, 80), account: null, runtime: null,
        reason: 'was ended by its lapsed lease: nothing was submitted, and its uncommitted work was kept before the worktree cleanup',
        resetsAt: null, partialWork,
      }, randomUUID());
      return partialWork;
    },
    // GY-2961, GY-5231: the attempt bound's reading of the attempt's worktree — HEAD and every uncommitted file change.
    worktreeState: space => readWorktreeState(space.path, run),
    // GY-2961, GY-5231: the attempt bound's stop — cancels any live headless run, keeps uncommitted work
    // on the attempt's branch, and records the ending on the capacity event that releases the lease.
    endAttemptBound: async (item, session, why, stoppedBy = 'stopped by the attempt bound') => {
      const config = current();
      const epoch = session.epoch ?? Number(/:(\d+)$/.exec(session.id)?.[1]);
      cancelWorkerRun(root, transcriptRun(session.transcript), session.agentName, `${stoppedBy}: ${why}`);
      const space = Number.isSafeInteger(epoch) ? item.workspaces?.find(entry => entry.epoch === epoch) : undefined;
      const partialWork = space && space.host === config.hostId
        ? await preservePartialWork(space.path, `${item.key} attempt ${epoch} ${stoppedBy}`, run)
        : { state: 'not-applicable' as const, detail: 'the bound stop found no registered worktree on this host to keep work from' };
      const runAccount = runRecord(session)?.account ?? null;
      await mutate(`work/${item.id}/capacity`, {
        event: 'exhausted', role: 'worker', epoch, cause: 'interrupted',
        profile: session.principal.slice(0, 80), account: runAccount, runtime: session.runtime?.slice(0, 40) ?? null,
        reason: `${stoppedBy}: ${why}`.slice(0, 500),
        ending: why.slice(0, 200),
        resetsAt: null, partialWork,
      }, randomUUID());
      return partialWork;
    },
    // The agent-registry session a review or proof session ran under, ended when the close step
    // judges it over (GY-2944): the ledgers name it, the fleet client ends it.
    releaseRegistrySession: (session, reason) => endRegistrySlot(root, current(), session, reason),
    endRegistrySession: (id, reason) => endRegistrySessionById(current(), id, reason),
    reclaimLease: work => mutate(`work/${work.id}/resync`, {}, randomUUID()),
    removeWorktree: (path, force) => removeAttemptWorktree(root, path, run, force),
  };
}

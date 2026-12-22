// Concern: `master unblock` clearing a blocker, retried when the item's revision moved under it.
import { randomUUID } from 'node:crypto';
import type { Work } from '../model.js';
import { answerCommand, parkedOnHuman } from '../model/human-request.js';
import { blockerAuthor, blockerSince } from '../model/work.js';
import { setting } from '../setting.js';

/** How many times `master unblock` writes before a stale-revision refusal is reported (GY-1103). */
export const unblockAttempts = 3;
/** How many times `master release` writes before a stale-revision refusal is reported (GY-4742). */
export const releaseAttempts = 5;
/**
 * The Idempotency-Key of one write: a caller's MAINWORKS_REQUEST_ID on the first, suffixed on each
 * retry since a retry binds a different revision; a fresh key when the caller names none.
 */
export const attemptKey = (attempt: number, request = setting('REQUEST_ID'), action = 'unblock') => request ? (attempt > 1 ? `${request}:${action}-${attempt}` : request) : randomUUID();
const staleRevision = (error: unknown) => error instanceof Error && /Task revision changed/.test(error.message);

/**
 * Clearing a blocker is idempotent intent, but an observation or heartbeat landing between the
 * read and the write moves the revision under it (GY-1103). A stale-revision refusal reloads the
 * item and writes again on the fresh revision while the same blocker stands, up to
 * `unblockAttempts` writes; a cleared or changed blocker is reported instead, since the intent
 * judged no longer matches the item. Any other refusal is reported at once.
 */
export async function unblockWithRetry<T>(work: Work, write: (work: Work, attempt: number) => Promise<T>, reload: (key: string) => Promise<Work>): Promise<T> {
  const judged = work.blocker, judgedRequest = parkedOnHuman(work) ? work.humanRequest!.id : null;
  for (let attempt = 1; ; attempt++) {
    try { return await write(work, attempt); }
    catch (error) {
      if (attempt >= unblockAttempts || !staleRevision(error)) throw error;
      const fresh = await reload(work.key);
      const freshRequest = parkedOnHuman(fresh) ? fresh.humanRequest!.id : null;
      if (!fresh.blocker && !freshRequest) throw new Error(`${work.key} is no longer blocked at revision ${fresh.revision}; nothing was unblocked`);
      if (fresh.blocker !== judged || freshRequest !== judgedRequest) throw new Error(`${work.key}'s blocker changed at revision ${fresh.revision}, so it was not unblocked: was ${JSON.stringify(judged)}, now ${JSON.stringify(fresh.blocker)}`);
      work = fresh;
    }
  }
}

/**
 * GY-4742: releasing a held item right after `master hold` races with the trial cancel's
 * `merge-writer.trial` / `merge-writer.refused` writes and the observation woken by `hold`.
 * Reload and retry on stale revision while the same hold (or unreleased backlog state) still
 * stands, up to `releaseAttempts` writes; report if the item was already released or its hold
 * changed instead of silently overwriting a different state.
 */
export async function releaseWithRetry<T>(work: Work, write: (work: Work, attempt: number) => Promise<T>, reload: (key: string) => Promise<Work>): Promise<T> {
  const wasHeld = Boolean(work.hold), judgedReason = work.holdReason;
  for (let attempt = 1; ; attempt++) {
    try { return await write(work, attempt); }
    catch (error) {
      if (attempt >= releaseAttempts || !staleRevision(error)) throw error;
      const fresh = await reload(work.key);
      if (wasHeld) {
        if (!fresh.hold) throw new Error(`${work.key} is no longer held at revision ${fresh.revision}; nothing was released`);
        if (fresh.holdReason !== judgedReason) throw new Error(`${work.key}'s hold changed at revision ${fresh.revision}, so it was not released: was ${JSON.stringify(judgedReason)}, now ${JSON.stringify(fresh.holdReason)}`);
      } else {
        if (fresh.ready && !fresh.hold) throw new Error(`${work.key} is already released at revision ${fresh.revision}; nothing was released`);
        if (fresh.hold) throw new Error(`${work.key} was held at revision ${fresh.revision}, so it was not released`);
      }
      work = fresh;
    }
  }
}

/**
 * GY-3996: one line printed after `master release` when the released item still carries an open
 * recorded blocker — its first 120 characters, who recorded it and when (each as the item records
 * it), and the command that clears it: the Lead's unblock, or the owner's answer while the item
 * waits on a human decision. Null when no blocker remains.
 */
export function remainingBlockerNotice(work: Pick<Work, 'key' | 'blocker' | 'blockedAt' | 'agentRequests' | 'capacity' | 'humanRequest' | 'humanRequests' | 'pipeline'> | null | undefined): string | null {
  if (!work?.blocker) return null;
  const text = work.blocker.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!text) return null;
  const who = blockerAuthor(work), since = blockerSince(work);
  const recorded = [who && `by ${who}`, work.blockedAt ? `at ${work.blockedAt}` : since !== null ? `at ${new Date(since).toISOString()}` : null].filter(Boolean).join(' ');
  const clear = parkedOnHuman(work) ? `the owner answers it with: ${answerCommand(work.key, work.humanRequest!)}` : `clear it with: mainworks master unblock ${work.key} REASON`;
  return `Note: ${work.key} still has an open blocker${recorded ? ` (recorded ${recorded})` : ''}: ${text} — ${clear}`;
}

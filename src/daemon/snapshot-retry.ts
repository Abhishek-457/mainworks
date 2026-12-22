// Concern: the coordination snapshot read's one jittered retry, so a single failed read never fails a cycle.
import { setTimeout as delay } from 'node:timers/promises';

/** The pause before the one retry of a failed snapshot read: a second or so, jittered so loops never retry in step. */
export const snapshotRetryDelayMs = (random: () => number = Math.random) => Math.round(500 + random() * 1000);

/** What a failed snapshot read was waiting on, as far as its error says. */
type SnapshotWait = 'snapshot read timeout' | 'database statement timeout' | 'control plane connection' | 'database lock';

/**
 * GY-5882: which wait a failed read ended in. The loop's read is bounded by its own AbortSignal and
 * the store bounds every statement, so a failure can name the wait rather than only the runtime's
 * words: the next diagnosis tells a slow read from a database lock or a dead plane, per unit and revision.
 */
export function snapshotWaitSource(error: unknown): SnapshotWait | null {
  const name = (error as { name?: unknown } | null)?.name, code = (error as { code?: unknown } | null)?.code;
  const text = error instanceof Error ? error.message : String(error);
  if (name === 'TimeoutError' || name === 'AbortError' || /aborted due to timeout|timed out/i.test(text)) return 'snapshot read timeout';
  if (code === '57014' || /statement timeout|canceling statement/i.test(text)) return 'database statement timeout';
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up/i.test(text)) return 'control plane connection';
  if (/deadlock|lock timeout|lock not available/i.test(text)) return 'database lock';
  return null;
}

/**
 * GY-5882: a read that ran out its own time is not retried. Retrying a timeout doubled the loop's
 * wait — two 30 s attempts inside one 60 s cycle step, the second still running when the step's own
 * bound passed — and the supervisor's watchdog then killed a loop that was merely waiting on a slow
 * snapshot. A read that failed fast (a refused connection, a reset socket) is still retried after
 * the jittered pause; a timeout is the measured wait itself, and asking a server that is already
 * late for the same read again only adds to its load.
 */
export const snapshotTimedOut = (error: unknown) => { const wait = snapshotWaitSource(error); return wait === 'snapshot read timeout' || wait === 'database statement timeout'; };

/**
 * The coordination snapshot read, retried once unless it timed out. The read is an idempotent GET,
 * and one refused or reset read is usually the network or a restarting server, not a fault worth a
 * failed cycle and its backoff: it is tried again after a jittered pause, and only a second failure
 * fails the cycle (GY-187). `master run` wraps its snapshot effect in this.
 */
export function retriedSnapshot<T>(read: () => Promise<T>, pause: () => number = snapshotRetryDelayMs): () => Promise<T> {
  return async () => {
    try { return await read(); }
    catch (error) { if (snapshotTimedOut(error)) throw error; await delay(pause()); return read(); }
  };
}

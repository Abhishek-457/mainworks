// Request/reply transport to the equipped host loop. GY-5811: each request is a worker_checks row, so a
// control-plane restart adopts the queued and running ones and a loop restart queues its running ones again,
// in their place; the waiting worker's resent request joins its check and receives its real verdict.
// GY-5840: the queue in memory and the records agree at every step: a take that fails hands out nothing and
// returns every claim it made, and a newer head replaces what the queue holds now, not what it held before Git answered.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { demand, type Principal, type Work } from '../model.js';
import { Refusal } from '../model/refusal.js';
import type { Services } from './routes.js';
import type { WorkerVerificationResult } from '../cli/worker-verification.js';
import { workerVerificationTimeoutMs, type WorkerVerificationInput } from '../merge-writer/worker-verification.js';
import type { BuilderTrialResult, WorkerCheckResult } from '../merge-writer/worker-check.js';
import { checkoutRoot, gitRunnerFor } from '../merge-writer/local-observation.js';

export interface WorkerVerificationJob {
  id: string; host: string; branch: string; work: Work; input: WorkerVerificationInput; baseBranch: string;
}
type Result = WorkerVerificationResult | WorkerCheckResult | BuilderTrialResult;
interface Pending {
  job: WorkerVerificationJob; executor?: string; runHost?: string; requestedAt: number;
  /** GY-5794: settles when a machine starts the run; the time limit counts from then, never from the queue.
   * GY-5811: `requeued` settles when a loop restart queues the run again, so the limit counts from its next start. */
  run: { started: Promise<void>; start: () => void; requeued: Promise<void>; requeue: () => void };
  /** The host's launcher lines so far (GY-3332): what the waiting worker's `verify` prints. */
  lines: string[];
  /** GY-3525: what every caller asking for this same verification awaits. */
  identity: string; result: Promise<Result>;
  resolve: (result: Result) => void; reject: (error: Error) => void;
  /** GY-5811: how many callers wait on it now; a run that ends with none is kept for the caller's resent request. */
  waiting: number; ended?: boolean; persisting?: boolean;
  /** GY-5835: why a newer head ended it while its record was still being written. */
  superseded?: string;
}
const adoptions = new WeakMap<Services, Promise<Map<string, Pending>>>();
const runState = (): Pending['run'] => {
  let start!: () => void, requeue!: () => void;
  const started = new Promise<void>(yes => { start = yes; }), requeued = new Promise<void>(yes => { requeue = yes; });
  return { started, start, requeued, requeue };
};
function entryFor(job: WorkerVerificationJob, identity: string, requestedAt: number): Pending {
  let resolve!: Pending['resolve'], reject!: Pending['reject'];
  const result = new Promise<Result>((yes, no) => { resolve = yes; reject = no; });
  result.catch(() => undefined); // Every caller may have given up before it settles.
  return { job, requestedAt, lines: [], identity, result, resolve, reject, run: runState(), waiting: 0 };
}
/** The pending checks, oldest first; on this server's first use, the open checks of the plane before it (GY-5811). */
function queue(services: Services) {
  let adopted = adoptions.get(services);
  if (!adopted) {
    adopted = (async () => {
      const { rows } = await services.engine.store.pool.query(`SELECT id, job, identity, executor, requested_at, started_at, host FROM worker_checks WHERE ended_at IS NULL ORDER BY requested_at, id`);
      const pending = new Map<string, Pending>();
      for (const row of rows) {
        const entry = entryFor(row.job, row.identity, Date.parse(row.requested_at));
        if (row.executor) entry.executor = row.executor;
        if (row.started_at) { entry.runHost = row.host ?? undefined; entry.run.start(); }
        pending.set(row.id, entry);
      }
      return pending;
    })();
    adoptions.set(services, adopted);
    adopted.catch(() => adoptions.delete(services));
  }
  return adopted;
}
const record = (services: Services, sql: string, values: unknown[]) => services.engine.store.pool.query(sql, values);
/** GY-5811, GY-5840: back in the queue, in its place; a caller waiting on the check waits for its next start. */
const requeue = (pending: Pending) => {
  const { requeue: settled } = pending.run;
  Object.assign(pending, { executor: undefined, runHost: undefined, lines: [], run: runState() });
  settled();
};
const endSuperseded = (services: Services, id: string, error: string) =>
  record(services, `UPDATE worker_checks SET ended_at = now(), job = jsonb_build_object('input', job->'input'), outcome = 'error', error = $2 WHERE id = $1 AND ended_at IS NULL`, [id, error]);
const outcomeOf = (result: Result) => ('passed' in result ? result.passed : result.record.ran.length > 0 && result.record.ran.every(run => run.result === 'pass')) ? 'pass' : 'fail';
/** How long a request waits for its verification once a machine starts it; a field so a test can shorten it. */
export const verificationQueue = { waitMs: workerVerificationTimeoutMs };
/** GY-3525: a repeated request for the same work, lease epoch, head and inputs joins the pending one; changed inputs run their own.
 * A caller whose time runs out leaves the running verification in place for its repeat to join. */
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value as object).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])])) : value;
const identityOf = (job: Omit<WorkerVerificationJob, 'id'>) => JSON.stringify(canonical(
  [job.work.id, job.work.criteria, job.host, job.branch, job.baseBranch, { ...job.input, preserves: job.input.preserves?.length ? job.input.preserves : undefined }]));
export async function dispatchWorkerVerification<R extends Result = WorkerVerificationResult>(services: Services, job: Omit<WorkerVerificationJob, 'id'>): Promise<R> {
  const pending = await queue(services);
  // GY-5835: a newer head under the same item and lease epoch ends every older head still queued or running; the loop stops a running one on its next take.
  // Only a head the control plane's checkout shows descending from each of them replaces them; any other (older, unrelated or unreadable) is refused and ends nothing.
  const otherHeads = () => [...pending.values()].filter(other => !other.ended && other.job.work.id === job.work.id && other.job.input.epoch === job.input.epoch && other.job.input.head !== job.input.head);
  // GY-5840: each comparison and write below waits, so two requests for newer heads can each compare against the same check.
  // A round counts only if the queue of this lease stood still while it waited; the new check joins or queues in the same step as its last comparison.
  for (;;) {
    const older = otherHeads();
    if (!older.length) break;
    if (services.engine.gitRunner === undefined) services.engine.gitRunner = gitRunnerFor(checkoutRoot());
    const descends: boolean[] = [];
    for (const other of older) descends.push(await services.engine.gitRunner!(['merge-base', '--is-ancestor', other.job.input.head, job.input.head]).then(run => run.status === 0, () => false));
    const current = otherHeads();
    if (current.length !== older.length || current.some(other => !older.includes(other))) continue;
    const refused = older.filter((_, index) => !descends[index]);
    if (refused.length) throw new Refusal(`Head ${job.input.head.slice(0, 12)} is not a commit on top of ${refused[0]!.job.input.head}, which this lease is already checking: check that head or one built on it`, 409);
    for (const other of older) {
      const error = `Verification superseded by ${job.input.head}`;
      // GY-5840: the record ends before the check leaves the queue, so a restart never adopts an obsolete head; one still being written ends once its record exists.
      if (other.persisting) other.superseded = error; else await endSuperseded(services, other.job.id, error);
      pending.delete(other.job.id);
      other.reject(new Refusal(error, 409));
    }
  }
  const identity = identityOf(job);
  let entry = [...pending.values()].find(candidate => candidate.identity === identity);
  if (!entry) {
    const id = randomUUID();
    entry = entryFor({ ...job, id }, identity, Date.now());
    entry.persisting = true;
    pending.set(id, entry);
    try {
      await record(services, `INSERT INTO worker_checks (id, work_id, job, identity, requested_at, host) VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, job.work.id, JSON.stringify(entry.job), identity, new Date(entry.requestedAt), job.host]);
      entry.persisting = false;
      if (entry.superseded) await endSuperseded(services, id, entry.superseded);
    } catch (error) {
      pending.delete(id);
      entry.reject(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }
  const joined = entry;
  if (joined.ended) pending.delete(joined.job.id); // Its caller came back for the verdict.
  joined.waiting++;
  try {
    for (;;) {
      const { started, requeued } = joined.run;
      const first = await Promise.race([joined.result, started.then(() => 'started' as const), requeued.then(() => 'requeued' as const)]);
      if (first === 'requeued') continue;
      if (first !== 'started') return first as R;
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<'timeout'>(yes => { timer = setTimeout(() => yes('timeout'), verificationQueue.waitMs).unref(); });
      const next = await Promise.race([joined.result, limit, requeued.then(() => 'requeued' as const)]).finally(() => clearTimeout(timer));
      if (next === 'timeout') throw new Refusal('Host worker verification timed out', 504);
      if (next !== 'requeued') return next as R;
    }
  } finally { joined.waiting--; }
}
/** A new loop queues its predecessor's assigned requests again, in their place; queued work stays queued (GY-5811). */
export async function restartWorkerVerifications(services: Services, actor: Principal, body: unknown) {
  demand(actor.role === 'coordinator', 'Only the host coordinator restarts worker verification', 403);
  const { host } = z.object({ host: z.string().min(1) }).strict().parse(body);
  let requeued = 0;
  for (const [id, pending] of await queue(services)) {
    if (pending.ended || pending.job.host !== host || pending.executor !== actor.id) continue;
    // GY-5840: the record is released first, so a restart that fails leaves the check owned as it was and the loop's next restart releases it.
    await record(services, `UPDATE worker_checks SET executor = NULL, started_at = NULL, host = $2 WHERE id = $1`, [id, pending.job.host]);
    requeue(pending);
    requeued++;
  }
  return { requeued };
}

/** Explicit diagnostic fields only: never expose the job's work document or credentials. */
export async function pendingWorkerVerifications(services: Services, actor: Principal, visible: { id: string }[], now = Date.now()) {
  if (!['coordinator', 'operator-agent', 'admin'].includes(actor.role)) return [];
  const pending = await queue(services);
  const ids = new Set(visible.map(work => work.id));
  return [...pending.values()].filter(entry => !entry.ended && !entry.persisting && ids.has(entry.job.work.id)).map(entry => ({
    key: entry.job.work.key, head: entry.job.input.head, epoch: entry.job.input.epoch,
    host: entry.runHost ?? entry.job.host, executor: entry.executor ?? null,
    requestedAt: new Date(entry.requestedAt).toISOString(), ageSeconds: Math.max(0, (now - entry.requestedAt) / 1000),
    state: entry.executor ? 'running' : 'queued', progress: [...entry.lines],
  }));
}
export async function takeWorkerVerifications(services: Services, actor: Principal, body: unknown) {
  demand(actor.role === 'coordinator', 'Only the host coordinator runs worker verification', 403);
  const { host } = z.object({ host: z.string().min(1) }).strict().parse(body);
  const jobs: WorkerVerificationJob[] = [], claims: Pending[] = [];
  try {
    for (const pending of (await queue(services)).values()) {
      if (pending.ended || pending.persisting || pending.job.host !== host || pending.executor) continue;
      // GY-5794: a Builder trial check starts when its build machine does (its host report); every other run starts here.
      const starts = pending.job.input.mode !== 'trial';
      pending.executor = actor.id;
      claims.push(pending);
      await record(services, `UPDATE worker_checks SET executor = $2, started_at = CASE WHEN $3 THEN now() END WHERE id = $1`, [pending.job.id, actor.id, starts]);
      if (starts) pending.run.start();
      jobs.push(pending.job);
    }
  } catch (error) {
    // GY-5840: the loop received no jobs, so nothing this take claimed is owned. The records it had already claimed are released
    // as far as the database allows, then every claimed check is back in the queue, in its place; the next take that succeeds claims again whatever record stayed claimed.
    await Promise.all(claims.map(pending => record(services, `UPDATE worker_checks SET executor = NULL, started_at = NULL WHERE id = $1 AND executor = $2 AND ended_at IS NULL`, [pending.job.id, actor.id]).catch(() => undefined)));
    for (const pending of claims) requeue(pending);
    throw error;
  }
  return jobs;
}
/** A verdict kept for a caller whose request was cut by a restart, until it comes back for it. */
const keptMs = 10 * 60_000;
export async function finishWorkerVerification(services: Services, actor: Principal, body: unknown) {
  demand(actor.role === 'coordinator', 'Only the host coordinator returns worker verification', 403);
  const input = z.object({ id: z.string().uuid(), result: z.custom<Result>().optional(), error: z.string().optional() }).strict().parse(body);
  const queued = await queue(services), pending = queued.get(input.id);
  demand(pending && !pending.ended && pending.executor === actor.id, 'No verification assigned to this coordinator', 409);
  demand(!!input.result !== !!input.error, 'Return a result or a runner error', 400);
  // An ended check keeps only what its record shows, not the work document it ran against.
  await record(services, `UPDATE worker_checks SET ended_at = now(), job = jsonb_build_object('input', job->'input'), outcome = $2, error = $3, host = COALESCE($4, host) WHERE id = $1`,
    [input.id, input.error ? 'error' : outcomeOf(input.result!), input.error?.slice(0, 2000) ?? null, (input.result as BuilderTrialResult | undefined)?.host || null]);
  pending!.ended = true;
  if (pending!.waiting) queued.delete(input.id);
  else setTimeout(() => { if (queued.get(input.id) === pending) queued.delete(input.id); }, keptMs).unref();
  // The runner's own words (a refusal, a failing rerun) reach the worker, never a bare 500.
  if (input.error) pending!.reject(new Refusal(input.error, 422));
  else pending!.resolve(input.result!);
  return { accepted: true };
}
/** GY-3332 / GY-5187: one launcher line or execution host update from the coordinator running a verification. */
export async function progressWorkerVerification(services: Services, actor: Principal, body: unknown) {
  demand(actor.role === 'coordinator', 'Only the host coordinator reports worker verification', 403);
  const input = z.object({ id: z.string().uuid(), line: z.string().max(2000).optional(), host: z.string().min(1).max(200).optional() }).strict()
    .refine(value => value.line !== undefined || value.host !== undefined, 'Report a progress line or host').parse(body);
  const pending = (await queue(services)).get(input.id);
  demand(pending && !pending.ended && pending.executor === actor.id, 'No verification assigned to this coordinator', 409);
  if (input.line !== undefined && pending!.lines.length < 100) pending!.lines.push(input.line);
  if (input.host !== undefined) {
    pending!.runHost = input.host; pending!.run.start();
    await record(services, `UPDATE worker_checks SET host = $2, started_at = COALESCE(started_at, now()) WHERE id = $1`, [input.id, input.host]);
  }
  return { accepted: true };
}
/** The verifications pending for work item `id`, oldest first: their launcher lines, and (GY-5029) what each session waits on. */
export async function workerVerificationLines(services: Services, actor: Principal, id: string) {
  demand(actor.role === 'worker', 'Only an implementation worker reads its verification progress', 403);
  const pending = [...(await queue(services)).values()].filter(entry => !entry.ended && !entry.persisting && (entry.job.work.id === id || entry.job.work.key === id));
  return {
    lines: pending.flatMap(entry => entry.lines),
    waiting: pending.map(({ job: { input }, executor }) => ({ epoch: input.epoch, mode: input.mode, ...(input.check ? { check: input.check } : {}), state: executor ? 'running' : 'queued' })),
  };
}
/** GY-5811: each check the item's Builders asked for, oldest first: when it was requested, started and ended, where it ran and how it ended. */
export async function workerCheckRecords(services: Services, workId: string) {
  const { rows } = await services.engine.store.pool.query(`SELECT job->'input'->>'mode' AS mode, job->'input'->>'check' AS check, job->'input'->>'head' AS head,
    requested_at, started_at, host, ended_at, outcome, error FROM worker_checks WHERE work_id = $1 ORDER BY requested_at, id`, [workId]);
  return rows.map(row => ({ mode: row.mode, ...(row.check ? { check: row.check } : {}), head: row.head,
    requested: row.requested_at.toISOString(), started: row.started_at?.toISOString() ?? null, host: row.host ?? null,
    ended: row.ended_at?.toISOString() ?? null, outcome: row.outcome ?? (row.started_at ? 'running' : 'queued'), ...(row.error ? { error: row.error } : {}) }));
}

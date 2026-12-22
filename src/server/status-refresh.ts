// Concern: GY-5660 — /api/status's expensive reads computed in the background and answered from memory, and one fleet read per tick.
import type { Work } from '../model.js';
import { setting } from '../setting.js';

/** How often the background refresher recomputes, and the oldest answer a read is given without waiting. */
const statusRefreshMs = 5_000, statusMaxAgeMs = 10_000;
/**
 * The test suite (src/cli/test-isolation.ts) sets MAINWORKS_STATUS_REFRESH=off: its tests change the ledger and read
 * status and the board at once, so there each read computes its own answer, as every read did before GY-5660.
 */
export const statusRefreshOff = () => setting('STATUS_REFRESH') === 'off';
/** A refresher stops once no read has come for this long; the next read starts it again. */
const idleMs = 60_000;

/**
 * GY-5660: the fleet (store.fleet()) read once per tick and shared by status, the board, the flow and
 * the not-moving alarm: a read within the tick, or while one is in flight, gets that read, unless this
 * process has committed a write since it was taken, so an item just created is on the next board read.
 */
const fleets = new WeakMap<object, { at: number; commits: number; version: string | null; work: Promise<Work[]> }>();
/** GY-5821: changes whenever any open work item is added, updated or removed, or a new work item lands from any process. */
const workVersionSql = "SELECT COALESCE((SELECT max(number)::text FROM work_index), '') || '|' || md5(COALESCE(string_agg(id::text || ':' || xmin::text, ',' ORDER BY number), '')) AS version FROM work_index WHERE stage <> 'done'";
export async function tickFleet(store: { fleet(): Promise<Work[]>; commits: number; pool?: { query(sql: string): Promise<{ rows: { version?: string }[] }> } }, now = Date.now()): Promise<Work[]> {
  if (statusRefreshOff()) return store.fleet();
  // GY-5821: a seed or another process writing straight into the database does not advance this process's `commits`.
  const version = store.pool ? (await store.pool.query(workVersionSql)).rows[0]?.version ?? null : null;
  const held = fleets.get(store);
  if (held && now - held.at < statusRefreshMs && held.commits === store.commits && held.version === version) return held.work;
  const work = store.fleet();
  fleets.set(store, { at: now, commits: store.commits, version, work });
  work.catch(() => { if (fleets.get(store)?.work === work) fleets.delete(store); });
  return work;
}

interface Refresher<T> { last?: { at: number; value: T; version: string }; error?: unknown; running?: Promise<void>; timer?: NodeJS.Timeout; readAt: number }
const refreshers = new WeakMap<object, Refresher<any>>();

/**
 * GY-5660: one computation per KEY every 5 s while anyone reads, however many read. A read answers the
 * last result with when it was computed; only a read finding none, or one older than 10 s (the first
 * read after the refresher went idle), waits for the computation in flight. GY-5717: a read whose VERSION differs
 * from the last result's (a serve record rewritten since) computes its own answer, so a record just written is read.
 * GY-5716: a result's time is when its computation finished, not when it started. A slow computation
 * overran the 10 s age on arrival, so the reads after it waited for the next one; the answer's own
 * age was overstated by the computation's duration too.
 */
export async function refreshed<T>(key: object, compute: () => Promise<T>, now = Date.now(), version: () => string = () => ''): Promise<{ value: T; at: number }> {
  let job = refreshers.get(key) as Refresher<T> | undefined;
  if (!job) refreshers.set(key, job = { readAt: now });
  job.readAt = now;
  const run = (own: Refresher<T>) => {
    const started = Date.now(), seen = version();
    own.timer = undefined;
    own.running = compute().then(value => { own.last = { at: Date.now(), value, version: seen }; own.error = undefined; }, error => { own.error = error; console.error(`status refresh failed: ${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => {
        own.running = undefined;
        if (refreshers.get(key) === own && Date.now() - own.readAt < idleMs) (own.timer = setTimeout(() => run(own), Math.max(0, started + statusRefreshMs - Date.now()))).unref();
      });
  };
  if (!job.running && !job.timer) run(job);
  const current = version();
  if (job.last && job.last.version !== current) { job.last = { at: Date.now(), value: await compute(), version: current }; return job.last; }
  if (!job.last || now - job.last.at > statusMaxAgeMs) await job.running;
  if (!job.last) throw job.error;
  return job.last;
}

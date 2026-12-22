import type pg from 'pg';
import type { Work } from '../model.js';
import { dashboardCounts } from '../model/dashboard-snapshot.js';
import { noRelease, verifiedLive, type LiveReleaseView, type ReleaseView } from '../model/release.js';
import { isClosed } from '../model/closure.js';
import { recentSessionsSql } from './closed-sql.js';
import { goalName } from '../model/project-memory.js';

/** Board fields; the whole observation, launch, trial and histories belong to the item read. */
export function dashboardWork(work: Work): Work {
  const { description, why, simplest, containedFailures, productReview, validation, observation, reviewLaunch, reviewLaunches, mergeLedger, evidence, pipeline, gates, autoDispatch, actionQueue, sessions, ...rest } = work;
  return { ...rest, summary: true,
    observation: observation && { source: observation.source, merged: observation.merged, mergedAt: observation.mergedAt, mergeSha: observation.mergeSha, at: observation.at },
    mergeLedger: mergeLedger && { key: mergeLedger.key, state: mergeLedger.state, head: mergeLedger.head, refusal: mergeLedger.refusal, intentAt: mergeLedger.intentAt, pushedAt: mergeLedger.pushedAt, trialStep: mergeLedger.trialStep, trial: mergeLedger.trial && { head: mergeLedger.trial.head } },
    evidence: (evidence ?? []).map(({ id, proof, result, sha, baseSha, policyRevision, trusted, at, producer, executed, skipped, revocation }) => ({ id, proof, result, sha, baseSha, policyRevision, trusted, at, producer, executed, skipped, revocation })),
    gates: (gates ?? []).map(({ name, passed, reasons }) => ({ name, passed, reasons })),
    pipeline: pipeline && { submittedAt: pipeline.submittedAt, resubmittedAt: pipeline.resubmittedAt, reworkRounds: pipeline.reworkRounds, ...(pipeline.notStarted ? { notStarted: pipeline.notStarted } : {}), attempts: pipeline.attempts.slice(-1).map(({ epoch, owner, claimedAt, endedAt, end }) => ({ epoch, owner, claimedAt, endedAt, end })) },
    autoDispatch: autoDispatch && { ...autoDispatch, history: [] },
    actionQueue: actionQueue && { actions: actionQueue.actions.map(({ history, ...row }) => ({ ...row, history: [] })), history: [] },
    sessions: sessions?.map(({ outcome, ...session }) => session),
  } as unknown as Work;
}

// Done items come from the work index alone: their board fields and the pipeline fields the counts
// read are stored there at write time (closed-sql.ts), so a poll never reads a done row's document.
const closedSql = (sessions: boolean, paged: boolean) => `SELECT i.number, ${sessions ? `i.closed || jsonb_build_object('sessions', ${recentSessionsSql(`COALESCE(i.sessions, '[]'::jsonb)`)})` : 'i.closed'} AS document FROM work_index i
  WHERE i.stage = 'done' AND ($1::text[] IS NULL OR i.id::text = ANY($1) OR i.key = ANY($1))${paged ? ' AND i.number > $2 ORDER BY i.number LIMIT $3' : ' ORDER BY i.number'}`;

export async function dashboardSnapshot(pool: pg.Pool, options: { closed?: boolean; unreleased?: boolean; goal?: string | null; sessions?: boolean; after?: string | null; cursor?: number; pageSize?: number; dayStart?: number; visible?: readonly string[]; release?: ReleaseView; liveFor?: (done: readonly Work[]) => Promise<LiveReleaseView | null> } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const visible = options.visible ?? null;
    // GY-5348: an opened goal reads only its own done items, never the whole ledger.
    const kept = (w: Work) => (options.goal ?? null) === null || (!!w.goal && goalName(w.goal) === options.goal);
    const paged = !!options.closed && (options.cursor !== undefined || options.pageSize !== undefined);
    if (paged) {
      const cursor = options.cursor ?? 0, pageSize = options.pageSize ?? 500;
      const rows = (await client.query(closedSql(!!options.sessions, true), [visible, cursor, pageSize + 1])).rows as { number: string; document: Work }[];
      const now = (await client.query('SELECT statement_timestamp() AS now')).rows[0].now as Date;
      await client.query('COMMIT');
      const hasMore = rows.length > pageSize;
      const slice = hasMore ? rows.slice(0, pageSize) : rows;
      const after = options.after ? Date.parse(options.after) : Number.NaN;
      const work = slice.map(r => r.document).filter(w => kept(w) && (!Number.isFinite(after) || Date.parse(w.delivery?.mergedAt ?? w.closure?.at ?? w.updatedAt) >= after));
      const nextCursor = slice.length ? Number(slice.at(-1)!.number) : cursor;
      return { work, counts: dashboardCounts(work, now.getTime(), options.dayStart ?? new Date(now).setUTCHours(0, 0, 0, 0), options.release ?? noRelease), now: now.toISOString(), jobs: [], cursor: now.toISOString(), nextCursor, hasMore, view: 'closed' };
    }
    const closed = (await client.query(closedSql(!!options.sessions, false), [visible])).rows.map(r => r.document as Work);
    const open = options.closed ? [] : (await client.query(`SELECT w.document FROM work_index i JOIN work_items w ON w.id = i.id
      WHERE i.stage <> 'done' AND ($1::text[] IS NULL OR i.id::text = ANY($1) OR i.key = ANY($1)) ORDER BY i.number`, [visible])).rows.map(r => r.document as Work);
    const now = (await client.query('SELECT statement_timestamp() AS now')).rows[0].now as Date;
    const jobs = options.closed ? [] : (await client.query(`SELECT work_id, available_at, locked_until, error, deferred_reason, unobserved FROM jobs WHERE work_id = ANY($1::uuid[])`, [open.map(w => w.id)])).rows;
    await client.query('COMMIT');
    const live = options.liveFor ? await options.liveFor(closed) : null;
    const baseRelease = options.release ?? noRelease;
    const release = live ? { ...baseRelease, live } : baseRelease;
    const after = options.after ? Date.parse(options.after) : Number.NaN;
    // GY-5510: Overview's Awaiting release reads only the merges the served release does not hold yet.
    const unreleased = (w: Work) => !options.unreleased || (w.stage === 'done' && !isClosed(w) && (release.live ? release.live.waiting.has(w.key) : !verifiedLive(w, release.environment, release)));
    return { work: options.closed ? closed.filter(w => kept(w) && unreleased(w) && (!Number.isFinite(after) || Date.parse(w.delivery?.mergedAt ?? w.closure?.at ?? w.updatedAt) >= after)) : open.map(dashboardWork),
      counts: dashboardCounts([...open, ...closed], now.getTime(), options.dayStart ?? new Date(now).setUTCHours(0, 0, 0, 0), release),
      now: now.toISOString(), jobs, cursor: now.toISOString(), view: options.closed ? 'closed' : 'dashboard' };
    // Each poll is an authoritative open set. An old/unknown since cursor safely resets it,
    // including removals when an item closes, without retaining a closed ledger in the browser.
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}

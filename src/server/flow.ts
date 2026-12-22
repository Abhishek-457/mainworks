// Concern: GY-3624 — the ledger rows the flow numbers read, turned into item histories, and the numbers for each window.
import type { Work } from '../model.js';
import { onboardingBranch } from '../model/onboarding-work.js';
import { unproducedManualProofs } from '../model/unproduced-attestation.js';
import type { DeployHistoryEntry, GitRead } from '../deploy-watch.js';
import { outcomeLimits, outcomeReadings, type OutcomeLimits, type OutcomeReading } from '../outcome-limits.js';
import { flowAttention, flowNumbers, flowWindows, type ReleaseCheckOutcome, type FlakeEvent, type FlowEvent, type FlowItem, type FlowNumbers, type FlowWindow, type LeadLoadReading, type ReactiveSource } from '../flow-numbers.js';
import { deriveNotMoving, isReactiveItem, notMovingSubjects, type HeldItem, type NotMovingItem } from '../daemon/stall-alarm.js';
import { isBaseRepair, isGateRepair, isHotfix } from '../model/merge-queue.js';
import { isReviewFinding } from '../model/goal-review.js';

interface Queryable { query: (text: string, values: unknown[]) => Promise<{ rows: any[] }> }
export const flowKinds = ['rework', 'merge.intent', 'merge.trial', 'merge.refused', 'merge.serve-revert', 'blocked', 'unblock', 'hold', 'ready', 'complete.base-failure'];
/** The longest merge window; cohort outcomes also read older attempts of those merged items. */
const readSpanMs = 7 * 24 * 3_600_000;
const columns = `work_id, kind, created_at, seq, stage,
    CASE WHEN kind = 'rework' THEN COALESCE(payload->'details'->>'reason', payload->'details'->'intent'->>'reason')
      WHEN kind = 'merge.refused' THEN payload->>'reason' END AS reason,
    CASE WHEN kind = 'merge.refused' THEN payload->>'cause' END AS cause,
    CASE WHEN kind = 'rework' THEN COALESCE(payload->'details'->>'binding', payload->'details'->'intent'->>'binding') END AS binding,
    CASE WHEN kind IN ('merge.trial', 'merge.refused') THEN payload->>'head' END AS head,
    CASE WHEN kind = 'merge.trial' THEN payload->>'baseTip' END AS base_tip,
    CASE WHEN kind = 'merge.trial' THEN payload->>'durationMs' END AS duration_ms,
    CASE WHEN kind = 'merge.trial' THEN payload ? 'flaked' END AS flaked,
    CASE WHEN kind = 'merge.trial' THEN jsonb_build_object('flaked', payload->'flaked', 'failed', payload->'tests'->'failed', 'assertions', payload->'tests'->'assertions') END AS trial,
    CASE WHEN kind = 'complete.base-failure' THEN jsonb_array_length(payload->'details'->'cases') > 0 END AS base_failure,
    CASE WHEN kind = 'merge.serve-revert' THEN payload->>'outcome' = 'reverted' END AS reverted`;
/**
 * GY-3763: the window's rows, each half a range scan on insertion time: the whole-document rows
 * through events_work_flow, the flow kinds through events_kind_created. Neither tests a payload
 * outside the window. GY-3765: a whole-document row's stage is its own column, so only a rework's
 * document is opened, for its reason; a row with no stage carries no document.
 */
export const flowLedgerSql = `SELECT ${columns} FROM events WHERE work_id IS NOT NULL AND created_at > $1 AND payload ? 'work'
  UNION ALL SELECT ${columns} FROM events WHERE work_id IS NOT NULL AND created_at > $1 AND kind = ANY($2::text[]) AND stage IS NULL
  UNION ALL SELECT ${columns} FROM events WHERE created_at <= $1
    AND work_id IN (SELECT id FROM work_index WHERE merged_at > $1)
    AND kind IN ('complete.base-failure', 'merge.trial', 'merge.refused', 'merge.intent')
  ORDER BY seq`;
/**
 * GY-5329: the same rows, only for the items the not-moving alarm reads (open items and the last 50
 * finished, $3), each branch an index probe per item: whole-document rows through events_work_whole,
 * the rest through events_work_history, whose routine-kind predicate each branch repeats so the
 * planner may use it. The merged items' older rows are fenced (OFFSET 0) so their kind and time
 * never select events_kind_created over all history. The window's rows of other items are never read.
 */
const routineFree = `NOT (kind = ANY ('{github.observed,heartbeat}'::text[]))`;
export const notMovingLedgerSql = `SELECT ${columns} FROM events WHERE work_id = ANY($3::uuid[]) AND created_at > $1 AND payload ? 'work'
  UNION ALL SELECT ${columns} FROM events WHERE work_id = ANY($3::uuid[]) AND ${routineFree} AND created_at > $1 AND kind = ANY($2::text[]) AND stage IS NULL
  UNION ALL SELECT ${columns} FROM (SELECT work_id, kind, created_at, seq, stage, payload FROM events
      WHERE work_id = ANY($3::uuid[]) AND ${routineFree} AND work_id IN (SELECT id FROM work_index WHERE merged_at > $1) OFFSET 0) events
    WHERE created_at <= $1 AND kind IN ('complete.base-failure', 'merge.trial', 'merge.refused', 'merge.intent')
  ORDER BY seq`;

/**
 * Each item's attempts, the fields the flow reads, from the work index (GY-3764): no event and
 * no whole document is read. Only items open, merged within the window, or whose stage or attempts
 * changed within it are read; an item with neither had no attempt end inside the window.
 */
export const flowAttemptsSql = `SELECT id, attempts FROM work_index WHERE attempts IS NOT NULL AND (NOT settled OR merged_at > $1 OR touched_at > $1)`;
type Attempts = Map<string, { claimedAt: string; endedAt: string | null; end?: string | null; cause?: string; ending?: string }[]>;

const onboardingItemSql = `(COALESCE(w.document->>'title' = 'Add Mainworks onboarding', false)
  OR COALESCE(w.document->'candidate'->>'branch' = '${onboardingBranch}', false)
  OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.document->'workspaces') = 'array' THEN w.document->'workspaces' ELSE '[]'::jsonb END) AS space WHERE space->>'branch' = '${onboardingBranch}'))`;
/**
 * GY-4059, GY-4484: the repository's onboarding, from timestamps already recorded: connected at the
 * control plane's first schema record or its first work item, whichever is earlier, to its first
 * merge, plus minutes from onboarding finishing (the onboarding change's merge, else connection) to
 * the first merged item that is not the onboarding change.
 */
export const onboardingSql = `SELECT LEAST((SELECT min(applied_at) FROM mainworks_schema),
  (SELECT (w.document->>'createdAt')::timestamptz FROM work_index i JOIN work_items w ON w.id = i.id ORDER BY i.number LIMIT 1)) AS connected_at,
  (SELECT min(merged_at) FROM work_index) AS merged_at,
  (SELECT i.merged_at FROM work_index i JOIN work_items w ON w.id = i.id WHERE i.merged_at IS NOT NULL AND ${onboardingItemSql} ORDER BY i.merged_at ASC LIMIT 1) AS onboarding_merged_at,
  (SELECT i.merged_at FROM work_index i JOIN work_items w ON w.id = i.id WHERE i.merged_at IS NOT NULL AND NOT ${onboardingItemSql} ORDER BY i.merged_at ASC LIMIT 1) AS first_real_merged_at`;
/** One connected repository's onboarding: minutes from connection to first merge, and from onboarding finishing to its first merged real item. */
export interface OnboardingTime { repository: string; connectedAt: string; firstMergeAt: string | null; minutes: number; waiting: boolean; firstRealMergeAt: string | null; firstRealMinutes: number | null }
async function onboarding(pool: Queryable, repository: string | null | undefined, now: number): Promise<OnboardingTime[]> {
  const row = (await pool.query(onboardingSql, [])).rows[0];
  if (!row?.connected_at) return [];
  const connected = new Date(row.connected_at).getTime(), merged = row.merged_at ? new Date(row.merged_at).getTime() : null;
  const onboardingFinished = row.onboarding_merged_at ? new Date(row.onboarding_merged_at).getTime() : connected;
  const firstReal = row.first_real_merged_at ? new Date(row.first_real_merged_at).getTime() : null;
  return [{ repository: repository ?? 'This repository', connectedAt: new Date(connected).toISOString(), firstMergeAt: merged === null ? null : new Date(merged).toISOString(),
    minutes: Math.max(0, Math.round(((merged ?? now) - connected) / 60_000)), waiting: merged === null,
    firstRealMergeAt: firstReal === null ? null : new Date(firstReal).toISOString(),
    firstRealMinutes: firstReal === null ? null : Math.max(0, Math.round((firstReal - onboardingFinished) / 60_000)) }];
}

/** GY-5574: the Lead machine's load readings, and GY-5661: the outcome limits, from the dispatch cursor that ticked last. */
export const leadLoadSql = `SELECT data->'leadLoad' AS readings, data->'outcomeLimits' AS limits FROM loop_state WHERE kind = 'dispatch' ORDER BY data->>'lastTickAt' DESC NULLS LAST LIMIT 1`;
async function loopReadings(pool: Queryable): Promise<{ leadLoad: LeadLoadReading[]; limits: OutcomeLimits }> {
  const row = (await pool.query(leadLoadSql, [])).rows[0];
  return { leadLoad: Array.isArray(row?.readings) ? row.readings : [], limits: outcomeLimits(row?.limits ?? {}) };
}

async function rows(pool: Queryable, now: number) {
  const since = new Date(now - readSpanMs);
  const [ledger, attempts] = await Promise.all([pool.query(flowLedgerSql, [since, flowKinds]), pool.query(flowAttemptsSql, [since])]);
  return { ledger: ledger.rows, attempts: new Map(attempts.rows.filter(row => Array.isArray(row.attempts)).map(row => [row.id, row.attempts])) as Attempts };
}

type Flowed = Pick<Work, 'id' | 'key' | 'title' | 'stage' | 'stageEnteredAt' | 'delivery' | 'observation'> & Partial<Pick<Work, 'goal' | 'dependencies' | 'faultKey'>> & { createdAt?: string };
/**
 * Each item's history: its attempts from its timeline, its stages, reworks and trials from the
 * ledger. A trial is flaky when its rerun passed, or when the refusal that answers it — the item's
 * next refusal, of the same head — finds its failing tests fail on the base too. A head held for a
 * red base is refused without a trial of its own, so that refusal flags none.
 */
function ledgerEvents(ledger: readonly any[]): Map<string, FlowEvent[]> {
  const events = new Map<string, FlowEvent[]>(), unanswered = new Map<string, FlowEvent>();
  for (const row of ledger) {
    const list = events.get(row.work_id) ?? [];
    const at = (row.created_at instanceof Date ? row.created_at : new Date(row.created_at)).toISOString();
    if (row.kind === 'merge.refused') {
      const trial = unanswered.get(row.work_id);
      unanswered.delete(row.work_id);
      const reason = String(row.reason ?? ''), cause = row.cause ?? null;
      if (trial && trial.head === row.head && (cause ? cause === 'host-fault' : reason.startsWith('base failure'))) { trial.flaky = true; delete trial.failures; }
      if (trial && trial.head === row.head && reason.startsWith('base failure:')) trial.unchangedBaseFailure = true;
      if ((!cause || cause === 'ahead-of-review') && /acceptance gate awaits .*manual:/.test(reason))
        list.push({ kind: row.kind, at, reason: row.reason ?? null, cause, head: row.head ?? null });
    } else {
      const flakes = row.flakes ?? row.trial?.flaked, failed = row.trial?.failed, assertions = row.trial?.assertions;
      const event: FlowEvent = { kind: row.kind, at, stage: row.stage ?? null, reason: row.reason ?? null, binding: row.binding ?? null, head: row.head ?? null, base: row.base_tip ?? null,
        ...(row.base_failure ? { unchangedBaseFailure: true } : {}),
        durationMs: row.duration_ms == null ? null : Number(row.duration_ms), flaky: !!row.flaked,
        ...(flakes ? { flakes: (flakes.files as string[]).map(file => ({ file, at, assertion: flakes.assertions?.[file] ?? null })) } : {}),
        ...(Array.isArray(failed) && failed.length ? { failures: (failed as string[]).map(file => ({ file, at, assertion: assertions?.[file] ?? null })) } : {}), reverted: !!row.reverted };
      list.push(event);
      if (row.kind === 'merge.trial') unanswered.set(row.work_id, event);
      else if (row.kind === 'merge.intent') unanswered.delete(row.work_id);
    }
    events.set(row.work_id, list);
  }
  return events;
}

/**
 * GY-5596: a reactive item's source, by the prefix its filer puts on its title or fault key. Every item the batch gate
 * files carries the gate-repair criterion, so that criterion decides only for an item with no fault key.
 */
export function reactiveSource(item: Pick<Work, 'title' | 'criteria' | 'faultKey'>): ReactiveSource {
  const title = item.title ?? '', key = item.faultKey ?? '';
  if (isReviewFinding(title)) return 'goal review';
  if (title.startsWith('Diagnostic failure on main: ') || key.startsWith('diagnostic:')) return 'diagnostic failure';
  if (/^(?:Flaky check on main: |Flake burst in )/.test(title) || /^flake(?:-burst)?:/.test(key)) return 'flaky check';
  if (isHotfix(item) || isBaseRepair(item) || title.startsWith('Known red on main: ') || key.startsWith('known-red:')) return 'main red or hotfix';
  if (key) return 'fault';
  return isGateRepair(item) ? 'main red or hotfix' : 'other';
}

export function flowItems(work: readonly Flowed[], ledger: readonly any[], attempts: Attempts = new Map(), deployed: ReadonlyMap<string, string | null> = new Map(), now = Date.now()): FlowItem[] {
  const events = ledgerEvents(ledger);
  // GY-5236: an item's chain is it and every item it depends on, transitively; the chain starts at the earliest filing.
  const byRef = new Map(work.flatMap(item => [[item.id, item], [item.key, item]] as const));
  const chainStarts = new Map<string, string | null>();
  const chainStart = (item: Flowed, seen = new Set<string>()): string | null => {
    if (chainStarts.has(item.id)) return chainStarts.get(item.id)!;
    seen.add(item.id);
    const starts = [item.createdAt, ...(item.dependencies ?? []).flatMap(ref => { const dep = byRef.get(ref); return dep && !seen.has(dep.id) ? [chainStart(dep, seen)] : []; })]
      .filter((at): at is string => !!at && Number.isFinite(Date.parse(at)));
    const start = starts.length ? starts.reduce((a, b) => Date.parse(b) < Date.parse(a) ? b : a) : null;
    chainStarts.set(item.id, start);
    return start;
  };
  const full = work.filter((item): item is Work => 'gates' in item && Array.isArray((item as Work).gates) && Array.isArray((item as Work).criteria) && Array.isArray((item as Work).violations));
  const atNow = new Date(now);
  return work.map(item => {
    const awaitingSignoff = item.stage === 'acceptance' && 'gates' in item && Array.isArray((item as Work).gates) && Array.isArray((item as Work).criteria) && Array.isArray((item as Work).violations)
      ? unproducedManualProofs(item as Work, full, atNow).length > 0 : false;
    return { key: item.key, title: item.title, stage: item.stage, stageEnteredAt: item.stageEnteredAt,
      ...(item.createdAt ? { createdAt: item.createdAt } : {}),
      goal: item.goal ?? null, ...(isReactiveItem(item as Work) ? { reactive: true, source: reactiveSource(item as Work) } : { reactive: false }), chainStartedAt: chainStart(item),
      mergedAt: item.delivery?.mergedAt ?? item.observation?.mergedAt ?? null,
      ...(deployed.has(item.id) ? { deployedAt: deployed.get(item.id) } : {}),
      ...(awaitingSignoff ? { awaitingSignoff: true } : {}),
      attempts: (attempts.get(item.id) ?? []).map(attempt => ({ claimedAt: attempt.claimedAt, endedAt: attempt.endedAt, end: attempt.end ?? null, ...(attempt.cause ? { cause: attempt.cause } : {}), ...(attempt.ending ? { ending: attempt.ending } : {}) })),
      events: events.get(item.id) ?? [] };
  });
}

/**
 * GY-3725: each merge's first serving deploy, fixed once found, so a read walks only the merges not
 * yet serving and only the deploys since the oldest of them. A merge found missing from the newest
 * deploy is not walked again until a newer deploy lands.
 */
const served = new Map<string, string | { missingFrom: string }>();
async function resolveDeployedAt(work: readonly Flowed[], deploys: readonly DeployHistoryEntry[], git: GitRead | null | undefined, now: number): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  const newest = deploys.at(-1);
  if (!newest || !git) return result;
  const from = now - readSpanMs;
  const candidates = work.flatMap(item => {
    const mergedAt = item.delivery?.mergedAt ?? item.observation?.mergedAt ?? null;
    const sha = item.delivery?.mergeSha?.toLowerCase();
    const at = mergedAt ? Date.parse(mergedAt) : Number.NaN;
    return sha && /^[0-9a-f]{40}$/.test(sha) && Number.isFinite(at) && at > from && at <= now ? [{ id: item.id, sha, at }] : [];
  });
  const inWindow = new Set(candidates.map(candidate => candidate.sha));
  for (const sha of served.keys()) if (!inWindow.has(sha)) served.delete(sha);
  const pending = candidates.filter(candidate => {
    const hit = served.get(candidate.sha);
    return hit === undefined || (typeof hit !== 'string' && hit.missingFrom !== newest.commit);
  });
  if (pending.length) {
    const since = Math.min(...pending.map(candidate => candidate.at)) - 60_000;
    const recent = deploys.filter(entry => Date.parse(entry.at) >= since);
    const unmatched = new Set(pending.map(candidate => candidate.sha));
    const walked: string[] = [];
    for (const deploy of recent.length ? recent : [newest]) {
      if (!unmatched.size) break;
      try {
        const output = await git(['rev-list', ...(walked.length ? [] : ['--max-count=5000']), deploy.commit, ...walked.map(commit => `^${commit}`)]);
        for (const line of output.split('\n')) {
          const sha = line.trim().toLowerCase();
          if (unmatched.delete(sha)) served.set(sha, deploy.at);
        }
        walked.push(deploy.commit);
      } catch { /* commit missing in this checkout */ }
    }
    if (walked.length) for (const sha of unmatched) {
      try { await git(['cat-file', '-e', `${sha}^{commit}`]); served.set(sha, { missingFrom: newest.commit }); } catch { /* not in this checkout */ }
    }
  }
  for (const candidate of candidates) {
    const hit = served.get(candidate.sha);
    if (typeof hit === 'string') result.set(candidate.id, hit);
    else if (hit) result.set(candidate.id, null);
  }
  return result;
}

interface FlowLiveOptions { repository?: string | null; deploys?: readonly DeployHistoryEntry[]; git?: GitRead | null; releaseFlakes?: readonly FlakeEvent[]; releaseOutcomes?: readonly ReleaseCheckOutcome[] }
/** GY-5661: `outcomes` are the last 24 hours' four outcome numbers beside `limits`. */
export type Flow = Record<FlowWindow, FlowNumbers> & { attention: ReturnType<typeof flowAttention>; onboarding: OnboardingTime[]; limits?: OutcomeLimits; outcomes?: OutcomeReading[] };
/** The flow as every reader gets it: the stored numbers, when they were computed and how long ago. */
export type FlowReport = Flow & { asOf: string; ageSeconds: number };
export type NotMovingReport = { notMoving: NotMovingItem[]; waitingOnPerson: NotMovingItem[]; held: HeldItem[]; asOf: string; ageSeconds: number };

function numbers(items: readonly FlowItem[], now: number, limits = outcomeLimits(), releaseFlakes: readonly FlakeEvent[] = [], leadLoad: readonly LeadLoadReading[] = [], releaseOutcomes?: readonly ReleaseCheckOutcome[]): Omit<Flow, 'onboarding'> {
  const windows = Object.fromEntries(Object.entries(flowWindows).map(([name, hours]) => [name, flowNumbers(items, hours, now, releaseFlakes, leadLoad, releaseOutcomes)])) as Record<FlowWindow, FlowNumbers>;
  return { ...windows, attention: flowAttention(windows['24h']), limits, outcomes: outcomeReadings(windows['24h'], limits) };
}

/** The flow numbers for 6 hours, 24 hours and 7 days over `work`, and the attention line the 24 hours raise. */
export async function readFlow(pool: Queryable, work: readonly Flowed[], now: number, live?: FlowLiveOptions): Promise<Flow & { items: FlowItem[] }> {
  const [{ ledger, attempts }, deployed, onboarded, loop] = await Promise.all([
    rows(pool, now),
    live?.deploys?.length && live.git ? resolveDeployedAt(work, live.deploys, live.git, now) : Promise.resolve(new Map<string, string | null>()),
    onboarding(pool, live?.repository, now),
    loopReadings(pool),
  ]);
  const items = flowItems(work, ledger, attempts, deployed, now);
  return { ...numbers(items, now, loop.limits, live?.releaseFlakes, loop.leadLoad, live?.releaseOutcomes), onboarding: onboarded, items };
}

/** GY-5329: the not-moving alarm alone, reading the ledger rows of only the items it judges or takes stage medians from. */
export async function readNotMoving(pool: Queryable, work: readonly Flowed[], now: number): Promise<StallReport> {
  const ids = notMovingSubjects(work as readonly Work[]);
  const ledger = ids.length ? (await pool.query(notMovingLedgerSql, [new Date(now - readSpanMs), flowKinds, ids])).rows : [];
  return deriveNotMoving(work as readonly Work[], now, ledgerEvents(ledger));
}

type StallReport = { notMoving: NotMovingItem[]; waitingOnPerson: NotMovingItem[]; held: HeldItem[] };
/** What one flow computation stores: when it ran, the fleet it read, and each item's history beside the numbers. */
export type FlowStored = { at: number; work: readonly (Flowed & { reportedBy?: string })[]; flow: Flow & { items: FlowItem[] } };
type Job<T> = { last?: T; running?: Promise<T>; error?: string };
const jobs = new WeakMap<object, Job<FlowStored>>(), stallJobs = new WeakMap<object, Job<StoredStall>>();
type StoredStall = { at: number; work: readonly { id: string; key: string }[]; stall: StallReport };
/** Drops the stored flow so the next reader computes it again: a test that changes the ledger and reads again within the minute. */
export const forgetFlow = (key: object) => { jobs.delete(key); stallJobs.delete(key); };
/**
 * GY-3763: one computation per server at most once a minute, shared by every reader. A reader gets the
 * stored result with its age; one that finds it a minute old starts the next computation and still
 * answers from the stored one. The job is the stored result and the computation in flight, if any.
 */
function sharedJob<T extends { at: number }>(jobs: WeakMap<object, Job<T>>, key: object, now: number, compute: (now: number) => Promise<T>): Job<T> {
  let job = jobs.get(key);
  if (!job) jobs.set(key, job = {});
  if (!job.running && (!job.last || now - job.last.at >= 60_000)) {
    const own = job, running = compute(now).then(result => (own.last = result));
    own.running = running;
    running.finally(() => { if (own.running === running) own.running = undefined; }).catch(() => {});
  }
  return job;
}
/** What GET /api/flow answers while no report is stored: the server's first read starts the computation and the next read, within a minute, has it — or, when a computation has failed, why. */
export type FlowUnmeasured = { measured: false; error: string | null };
export type FlowAnswer = FlowReport | FlowUnmeasured;
const logged = (key: object, compute: (now: number) => Promise<FlowStored>) => async (now: number) => compute(now).then(result => {
  const job = jobs.get(key);
  if (job) delete job.error;
  return result;
}, error => {
  const job = jobs.get(key), reason = error instanceof Error ? error.message : String(error);
  if (job) job.error = reason;
  console.error(`flow report failed: ${reason}`);
  throw error;
});
/**
 * GY-5456: starts the server's flow computation with nothing to answer, for a server that has just started
 * (src/server/main.ts), so its first read finds a report sooner. A read starts one itself when none is stored.
 */
export const startFlow = (key: object, compute: (now: number) => Promise<FlowStored>) => { sharedJob(jobs, key, Date.now(), logged(key, compute)); };
/**
 * GY-3763: one computation per server at most once a minute, shared by every reader, each answered from
 * the stored result with its age.
 * GY-5456: a read never computes and never waits. The first read after each restart used to wait for the
 * computation (49 s under load on 12-08), the Overview gave it up at 15 s and showed no goal merges; now a
 * read starts the computation when none is running and answers the stored report, or `{ measured: false }` while
 * none is stored, and the page reads again.
 */
export async function sharedFlow(key: object, now: number, compute: (now: number) => Promise<FlowStored>,
  visible: <T extends { id: string; key: string }>(items: T[]) => T[] = items => items): Promise<FlowAnswer> {
  const job = sharedJob(jobs, key, now, logged(key, compute));
  if (!job.last) return { measured: false, error: job.error ?? null };
  const stored = job.last;
  // A reporter sees only its own items: its numbers come from the stored histories, not a new read.
  const keys = new Set(visible([...stored.work]).map(item => item.key));
  const { items: _items, ...flow } = keys.size === stored.work.length ? stored.flow : { ...numbers(stored.flow.items.filter(item => keys.has(item.key)), stored.at, stored.flow.limits), onboarding: stored.flow.onboarding, items: [] };
  return { ...flow, asOf: new Date(stored.at).toISOString(), ageSeconds: Math.max(0, Math.round((now - stored.at) / 1000)) };
}
/** GY-4000: not-moving open items, human-waiting items, and held items; GY-5329: computed at most once a minute apart from the flow numbers. */
export async function sharedNotMoving(key: object, now: number, compute: (now: number) => Promise<StoredStall>,
  visible: <T extends { id: string; key: string }>(items: T[]) => T[] = items => items): Promise<NotMovingReport> {
  const job = sharedJob(stallJobs, key, now, compute), stored = job.last ?? await job.running!, keys = new Set(visible([...stored.work]).map(item => item.key)), { stall } = stored;
  return { notMoving: stall.notMoving.filter(i => keys.has(i.key)), waitingOnPerson: stall.waitingOnPerson.filter(i => keys.has(i.key)), held: stall.held.filter(i => keys.has(i.key)), asOf: new Date(stored.at).toISOString(), ageSeconds: Math.max(0, Math.round((now - stored.at) / 1000)) };
}

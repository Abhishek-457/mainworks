// Concern: one alarm for any open change that has stopped moving (GY-4000) — judged by time since
// its last moving event against 3x the median of the last 50 finished items in that stage (30m..4h;
// 30m regardless when nobody owns the next step), plus the empty-board alarm (GY-3778) and manual holds older than 24h (GY-4917).
import { isClosed, type Work } from '../model.js';
import { formatDuration } from '../model/duration.js';
import { parkedOnHuman } from '../model/human-request.js';
import { isBaseRepair, isGateRepair, isHotfix, submittedAtOf } from '../model/merge-queue.js';
import { reworkCapHeld } from '../model/rework-ground.js';
import { unproducedManualProofs } from '../model/unproduced-attestation.js';
import { machineName } from '../model/machine-load.js';
import { quotaExhaustedEnding } from '../model/capacity.js';
import { detectLoggedOut, isLoginUnavailableMessage } from '../master/runtime-prompt.js';
import { parseBaseFailureReason } from '../merge-writer/executor.js';
import { supervisorCause, type FlowEvent } from '../flow-numbers.js';
import type { CoordinationRounds } from '../server/work-view.js';
import { actionDetailMax, storeAction, type DaemonState } from './state.js';

export const stallAlarmKey = 'stall-alarm';
/** GY-3778: at least this many free builder slots with no ready, released or releasable work for 15 minutes raise the empty-board alarm. */
const emptyBoardMinFreeSlots = 3;
const emptyBoardIdleMs = 15 * 60_000;
const emptyBoardCauseMarker = 'the line has no work to build';
export const isEmptyBoardAlarm = (detail: string) => detail.includes(emptyBoardCauseMarker);

/** GY-4783: >=1 item waiting in merge/test with 0 merges landed for 2 hours raises the zero-merge throughput stall alarm. */
const throughputStallMs = 2 * 3_600_000;
const throughputStallCauseMarker = 'zero-merge throughput stall';
export const isThroughputStallAlarm = (detail: string) => detail.includes(throughputStallCauseMarker);

/** GY-4783: any open P0 item reaching >=3 attempts on its own work without merging raises the looping-P0 repair alarm; GY-5504: attempts that ended on an account or quota fault do not count, and a submitted head in review or test raises none. */
const p0LoopMinAttempts = 3;
const p0LoopCauseMarker = 'looping P0 repair';
export const isP0LoopAlarm = (detail: string) => detail.includes(p0LoopCauseMarker);

const minStallMs = 30 * 60_000, maxStallMs = 4 * 3_600_000;
const nonMovingKinds = new Set(['heartbeat', 'github.observed', 'priority', 'horizon', 'message', 'taste', 'sync']);

export type NextStepOwner = 'a builder' | 'a reviewer' | 'the merge step' | 'the Lead' | 'a person' | 'nobody';
export interface NotMovingItem { key: string; title: string; stage: string; ageMs: number; owner: NextStepOwner; blocker?: string }
export interface HeldItem { key: string; title: string; stage: string; ageMs: number; reason: string }
/** GY-4046: an item deliberately held by the Lead with a recorded reason is shown as held, not alarmed as not moving. */
export const isHeldWithReason = (item: Pick<Work, 'hold' | 'holdReason'>): boolean => Boolean(item.hold && item.holdReason?.trim());
export interface StallReadings {
  now: number;
  /** Full snapshot work (including done/merged and held items); defaults to `open` when omitted. */
  work?: readonly Work[];
  open: readonly Work[]; ready: readonly Work[]; releasable?: readonly Work[];
  released?: number; freeSlots: number; state: Pick<DaemonState, 'actions' | 'lock'> & Partial<Pick<DaemonState, 'mergeWriter' | 'idleTrialHosts'>>;
  hosts?: readonly { host: string; local?: boolean; away: boolean; cores: number | null; busy?: number | null; runs: number | null }[];
  waitingTrials?: readonly { key: string; host?: string }[];
  holders?: readonly { label: string; host: string; step: string }[];
}

const iso = (at: number) => new Date(at).toISOString();
const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

const lastFinished = (work: readonly Work[]) => work.filter(item => item.stage === 'done' && !isClosed(item))
  .sort((a, b) => Date.parse(b.delivery?.mergedAt ?? b.observation?.mergedAt ?? b.stageEnteredAt) - Date.parse(a.delivery?.mergedAt ?? a.observation?.mergedAt ?? a.stageEnteredAt))
  .slice(0, 50);
/** GY-5329: the items whose events deriveNotMoving reads: every open item and the last 50 finished. */
export const notMovingSubjects = (work: readonly Work[]): string[] =>
  [...work.filter(item => item.stage !== 'done' && !isClosed(item)), ...lastFinished(work)].map(item => item.id);

/** Median time spent in each stage over the last 50 finished items. */
function stageMedians(work: readonly Work[], eventsByWork: ReadonlyMap<string, readonly FlowEvent[]>): Record<string, number> {
  const finished = lastFinished(work);
  const samples = new Map<string, number[]>();
  for (const item of finished) {
    const marks = (eventsByWork.get(item.id) ?? []).filter(e => e.stage && Number.isFinite(Date.parse(e.at))).map(e => ({ at: Date.parse(e.at), stage: e.stage! })).sort((a, b) => a.at - b.at);
    const perStage = new Map<string, number>();
    for (let i = 0; i < marks.length; i++) {
      if (i > 0 && marks[i - 1]!.stage === marks[i]!.stage) continue;
      const next = marks.slice(i + 1).find(later => later.stage !== marks[i]!.stage);
      if (next && marks[i]!.stage !== 'done') perStage.set(marks[i]!.stage, (perStage.get(marks[i]!.stage) ?? 0) + Math.max(0, next.at - marks[i]!.at));
    }
    for (const [stage, dur] of perStage) samples.set(stage, [...(samples.get(stage) ?? []), dur]);
  }
  return Object.fromEntries([...samples].flatMap(([stage, list]) => { const m = median(list); return m === null ? [] : [[stage, m]]; }));
}

/** Last instant that changed an item's stage, head, session, verdict, blocker or hold. */
function lastMovedAt(item: Work, events: readonly FlowEvent[], now: number): number {
  const times: number[] = [
    item.stageEnteredAt, item.blockedAt, item.humanRequest?.at, item.candidate?.createdAt, item.lastRework?.at, item.productReview?.at, item.mergeLedger?.intentAt, item.mergeLedger?.pushedAt,
    ...(item.sessions ?? []).flatMap(s => [s.startedAt, s.endedAt, s.workTree?.at]),
    ...(item.observation?.reviews ?? []).map(r => r.submittedAt), ...(item.evidence ?? []).map(e => e.at),
  ].map(ts => Date.parse(ts ?? ''));
  let prevStage: string | null = null;
  for (const event of events) {
    const at = Date.parse(event.at);
    if (!Number.isFinite(at)) continue;
    const stageChanged = !!event.stage && prevStage !== null && event.stage !== prevStage;
    if (event.stage) prevStage = event.stage;
    if (stageChanged || !nonMovingKinds.has(event.kind)) times.push(at);
  }
  const valid = times.filter(t => Number.isFinite(t) && t <= now);
  return valid.length ? Math.max(...valid) : Math.min(Date.parse(item.createdAt) || now, now);
}

/** Who owns the next step on an open item. */
function nextStepOwner(item: Work, all: readonly Work[], now: number): NextStepOwner {
  const asks = (item.agentRequests ?? []).filter(request => request.state === 'open');
  if (parkedOnHuman(item) || asks.some(request => !!request.humanDecision || request.decider?.kind === 'human')) return 'a person';
  if (asks.some(request => (request.type as string) === 'scope-request')) return 'the Lead';
  const awaitingSignoff = item.stage === 'acceptance' && Array.isArray(item.gates) && Array.isArray(item.criteria) && Array.isArray(item.violations) && unproducedManualProofs(item, [...all], new Date(now)).length > 0;
  if (!item.criteria?.length || item.hold || reworkCapHeld(item) || awaitingSignoff) return 'the Lead';
  const sessions = (item.sessions ?? []).filter(s => s.state === 'running');
  const backedOff = (item.actionQueue?.actions ?? []).some(a => a.state === 'pending' && !!a.retryAt && Date.parse(a.retryAt) <= now && !(a.claim && Date.parse(a.claim.expiresAt) > now));
  if ((backedOff || item.blocker) && !sessions.length) return 'nobody';
  // Ready work with no blocker waits in the queue for a builder slot, judged by the ready stage's usual time.
  if (sessions.some(s => s.kind === 'implementation') || item.stage === 'ready' || (!!item.lease && Date.parse(item.lease.expiresAt) > now && item.stage === 'build')) return 'a builder';
  if (item.stage === 'review') return sessions.some(s => s.kind === 'review') ? 'a reviewer' : 'nobody';
  return item.stage === 'test' || item.stage === 'merge' || item.stage === 'acceptance' ? 'the merge step' : 'nobody';
}

/** Derive not-moving open items, items waiting on a person, and items held with a reason (listed separately), oldest first. */
export function deriveNotMoving(work: readonly Work[], now: number, eventsByWork: ReadonlyMap<string, readonly FlowEvent[]> = new Map()): { notMoving: NotMovingItem[]; waitingOnPerson: NotMovingItem[]; held: HeldItem[] } {
  const medians = stageMedians(work, eventsByWork), notMoving: NotMovingItem[] = [], waitingOnPerson: NotMovingItem[] = [], held: HeldItem[] = [];
  for (const item of work) {
    if (item.stage === 'done' || isClosed(item)) continue;
    const ageMs = Math.max(0, now - lastMovedAt(item, eventsByWork.get(item.id) ?? [], now));
    if (isHeldWithReason(item)) {
      held.push({ key: item.key, title: item.title, stage: item.stage, ageMs, reason: item.holdReason!.trim() });
      continue;
    }
    // Work waiting on an open dependency is not itself stalled: the dependency is, and is reported.
    if ((!item.ready && item.stage === 'backlog') || item.dependencies?.some(id => work.find(dep => dep.id === id)?.stage !== 'done')) continue;
    const owner = nextStepOwner(item, work, now);
    const entry: NotMovingItem = { key: item.key, title: item.title, stage: item.stage, ageMs, owner, ...(item.blocker ? { blocker: item.blocker } : {}) };
    if (owner === 'a person') { waitingOnPerson.push(entry); continue; }
    const thresholdMs = owner === 'nobody' ? minStallMs : Math.min(maxStallMs, Math.max(minStallMs, 3 * (medians[item.stage] ?? 0)));
    if (ageMs > thresholdMs) notMoving.push(entry);
  }
  const oldestFirst = <T extends { ageMs: number; key: string }>(a: T, b: T) => b.ageMs - a.ageMs || a.key.localeCompare(b.key);
  return { notMoving: notMoving.sort(oldestFirst), waitingOnPerson: waitingOnPerson.sort(oldestFirst), held: held.sort(oldestFirst) };
}

export const formatNotMovingLine = (item: NotMovingItem) =>
  `${item.key} ${item.title.length > 50 ? `${item.title.slice(0, 49)}…` : item.title} — ${formatDuration(item.ageMs / 60_000)} in ${item.stage}, next: ${item.owner}`;
export const formatNotMovingLines = (items: readonly NotMovingItem[]) =>
  items.length ? [...items.slice(0, 5).map(formatNotMovingLine), ...(items.length > 5 ? [`+${items.length - 5} more not moving`] : [])] : [];
export const formatHeldLine = (item: HeldItem) =>
  `${item.key} ${item.title.length > 50 ? `${item.title.slice(0, 49)}…` : item.title} — held (${item.reason})`;
export const formatHeldLines = (items: readonly HeldItem[]) => items.map(formatHeldLine);

/** GY-3778: the newest builder start (running implementation session or completed dispatch), else the loop's own start. */
function lastBuilderStartAt(state: StallReadings['state'], work: readonly Work[]): number | null {
  const times: number[] = [];
  for (const item of work) for (const session of item.sessions ?? []) {
    if (session.kind === 'implementation' && session.state === 'running') times.push(Date.parse(session.startedAt ?? ''));
  }
  for (const [key, action] of Object.entries(state.actions)) if (key.startsWith('dispatch:') && action.state === 'done') times.push(Date.parse(action.at));
  const seen = times.filter(Number.isFinite);
  return seen.length ? Math.max(...seen) : state.lock ? Date.parse(state.lock.startedAt) : null;
}

type WorkWithRounds = Work & { attemptCount?: number; reworkRounds?: number; notStarted?: number };
const isOpenUnmerged = (item: Work) => item.stage !== 'done' && !isClosed(item) && !item.delivery?.mergedAt && !item.observation?.merged;
export const isRepairItem = (item: Work) => item.priority === 0 || isBaseRepair(item) || isGateRepair(item) || isHotfix(item) || !!item.yardRepair;
/** GY-5236: a fault or a repair: what the flow numbers and the plan review's reactive share count as reactive.
 *  GY-5381: yard repairs and host faults fix the host, not the plan, so they are not reactive. */
export const isReactiveItem = (item: Work) => !item.yardRepair && !item.faultKey?.startsWith('host-cause:') && (!!item.faultKey || isRepairItem(item));

function attemptCountOf(item: WorkWithRounds): number {
  // GY-5833: an epoch spent on a claim that never started (no machine had room) is no attempt.
  return Math.max((item.epoch ?? 0) - (item.pipeline?.notStarted ?? item.notStarted ?? 0), item.pipeline?.attempts?.length ?? item.attemptCount ?? 0, item.reworkHistory?.length ?? 0);
}

/** GY-5504: an attempt that ended on its account (a spent quota or a login it could not use) said nothing about the item's own work. */
const accountEnding = (cause: string | null) => !!cause && (cause.includes(quotaExhaustedEnding) || isLoginUnavailableMessage(cause) || !!detectLoggedOut(cause));
const ownWorkAttempts = (item: WorkWithRounds & CoordinationRounds) => attemptCountOf(item) - (item.attemptCauses ?? []).filter(accountEnding).length;
const submittedInReview = (item: Work) => !!item.submission && item.submission.epoch === item.epoch && !item.reworkRequested && (item.stage === 'review' || item.stage === 'test');

function lastMergeAt(work: readonly Work[], state: StallReadings['state']): number | null {
  const times: number[] = [];
  const recorded = state.mergeWriter?.lastMergeAt ? Date.parse(state.mergeWriter.lastMergeAt) : Number.NaN;
  if (Number.isFinite(recorded)) times.push(recorded);
  for (const item of work) {
    if (item.stage !== 'done' || isClosed(item)) continue;
    const at = Date.parse(item.delivery?.mergedAt ?? item.observation?.mergedAt ?? '');
    if (Number.isFinite(at)) times.push(at);
  }
  return times.length ? Math.max(...times) : null;
}

function queuedForMergeOrTest(work: readonly Work[], state: StallReadings['state'], now: number): { keys: string[]; items: Work[]; oldestQueuedAt: number | null } {
  const byKey = new Map(work.map(item => [item.key, item]));
  const keys = new Set<string>();
  const queuedTimes: number[] = [];
  const noteTime = (at: number) => { if (Number.isFinite(at) && at > 0 && at <= now) queuedTimes.push(at); };
  const activeEntries = [
    ...(state.mergeWriter?.inFlights ?? (state.mergeWriter?.inFlight && !state.mergeWriter.inFlight.revert ? [state.mergeWriter.inFlight] : [])),
    ...(state.mergeWriter?.queue ?? []),
  ];
  for (const entry of activeEntries) {
    const item = byKey.get(entry.key);
    if (item && (!isOpenUnmerged(item) || item.reworkRequested)) continue;
    keys.add(entry.key);
    const ts = 'submittedAt' in entry ? Date.parse(entry.submittedAt) : Date.parse(entry.startedAt);
    noteTime(ts);
  }
  for (const item of work) {
    if (!isOpenUnmerged(item) || item.reworkRequested || item.hold) continue;
    if (item.stage === 'test' || item.stage === 'merge') {
      keys.add(item.key);
      noteTime(submittedAtOf(item) || Date.parse(item.stageEnteredAt));
    }
  }
  const sortedKeys = [...keys].sort();
  const items = sortedKeys.flatMap(key => { const item = byKey.get(key); return item ? [item] : []; });
  return { keys: sortedKeys, items, oldestQueuedAt: queuedTimes.length ? Math.min(...queuedTimes) : null };
}

function dependencyChainKeys(root: Work, allWork: readonly Work[]): string[] {
  const byId = new Map(allWork.map(item => [item.id, item]));
  const chain = [root.key];
  const seen = new Set([root.id]);
  let current: Work | undefined = root;
  while (current?.dependencies?.length) {
    const dep: Work | undefined = current.dependencies.map(id => byId.get(id)).find(item => item && isOpenUnmerged(item) && !seen.has(item.id));
    if (!dep) break;
    seen.add(dep.id);
    chain.push(dep.key);
    current = dep;
  }
  return chain;
}

function baseFailureLines(work: readonly Work[], state: StallReadings['state']): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  const add = (reason: string) => {
    const parsed = parseBaseFailureReason(reason);
    if (!parsed) return;
    const line = `base failure on ${parsed.tip.slice(0, 12)} (${parsed.files.join(', ')}${parsed.tests.length ? `: ${parsed.tests[0]}` : ''})`;
    if (!seen.has(line)) { seen.add(line); lines.push(line); }
  };
  for (const item of work) {
    if (isOpenUnmerged(item) && item.mergeLedger?.state === 'refused' && item.mergeLedger.refusal?.kind === 'merge') add(item.mergeLedger.refusal.reason);
  }
  for (const refusal of state.mergeWriter?.refusals ?? []) add(refusal.reason);
  return lines;
}

function repairStateNote(item: WorkWithRounds): string {
  if (isHeldWithReason(item)) return `held: ${item.holdReason!.trim()}`;
  if (item.hold) return 'held';
  if (reworkCapHeld(item)) return 'held at rework cap';
  if (item.blocker) return `blocked: ${item.blocker}`;
  const attempts = attemptCountOf(item);
  if (attempts >= p0LoopMinAttempts) return `attempt ${attempts}${item.lastRework?.reason ? `, ${item.lastRework.reason}` : ''}`;
  if (item.lastRework?.reason) return item.lastRework.reason;
  return `in ${item.stage}`;
}

function blockingChainSummary(allWork: readonly Work[], queuedItems: readonly Work[], state: StallReadings['state']): string {
  const parts: string[] = [];
  const baseFailures = baseFailureLines(allWork, state);
  if (baseFailures.length) parts.push(baseFailures.slice(0, 2).join('; '));
  const repairs = allWork.filter(item => isOpenUnmerged(item) && isRepairItem(item))
    .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key));
  if (repairs.length) {
    const anyHeld = repairs.some(item => !!item.hold || reworkCapHeld(item) || !!item.blocker);
    const itemsText = repairs.slice(0, 3).map(item => `${dependencyChainKeys(item, allWork).join(' -> ')} (${repairStateNote(item)})`).join('; ');
    parts.push(`${anyHeld ? 'held repair chain' : 'repair chain'}: ${itemsText}`);
  }
  if (!parts.length) {
    if (state.mergeWriter?.pushHold?.reason) parts.push(`push hold: ${state.mergeWriter.pushHold.reason}`);
    const waiting = (state.mergeWriter?.queue ?? []).find(entry => entry.waiting);
    if (waiting?.waiting) parts.push(`${waiting.key}: ${waiting.waiting}`);
    const refused = queuedItems.find(item => item.mergeLedger?.refusal?.reason);
    if (refused?.mergeLedger?.refusal?.reason) parts.push(`${refused.key}: ${refused.mergeLedger.refusal.reason}`);
    else if (state.mergeWriter?.refusals?.[0]?.reason) parts.push(`${state.mergeWriter.refusals[0].key}: ${state.mergeWriter.refusals[0].reason}`);
  }
  return parts.length ? parts.join('; ') : 'no base failure or repair chain recorded';
}

function p0ChainSummary(lead: WorkWithRounds, allWork: readonly Work[], state: StallReadings['state']): string {
  const parts: string[] = [];
  const chain = dependencyChainKeys(lead, allWork);
  // GY-5019: an attempt the watch supervisor ended names why, ahead of an older rework.
  const ended = (lead as WorkWithRounds & CoordinationRounds).attemptEnd?.cause;
  const cause = lead.blocker
    ? `blocked: ${lead.blocker}`
    : isHeldWithReason(lead)
      ? `held: ${lead.holdReason!.trim()}`
      : (ended ? `last attempt ended: ${supervisorCause(ended)}` : null)
        ?? lead.lastRework?.reason
        ?? lead.mergeLedger?.refusal?.reason
        ?? `in ${lead.stage}`;
  parts.push(`${chain.join(' -> ')} (${cause})`);
  const baseFailures = baseFailureLines(allWork, state);
  if (baseFailures.length) parts.push(baseFailures[0]!);
  return parts.join('; ');
}

const staleHoldMs = 24 * 3_600_000;
/** GY-4917: held items with no release condition, held for over 24 hours (an older hold without `heldAt` counts from its stage entry). */
export const staleHolds = (open: readonly Work[], now: number) =>
  open.filter(item => item.hold && !item.holdUntil && item.stage !== 'done' && now - Date.parse(item.heldAt ?? item.stageEnteredAt) > staleHoldMs);

function idleHostAlarm(readings: StallReadings): string | null {
  const idle = readings.state.idleTrialHosts ??= {}, alarms: string[] = [], seen = new Set<string>();
  for (const host of readings.hosts ?? []) {
    const name = machineName(host.host);
    const waiting = (readings.waitingTrials ?? []).filter(trial => !trial.host || machineName(trial.host) === name);
    if (host.local || host.away || !host.cores || host.busy == null || host.busy >= host.cores / 4 || host.runs !== 0 || waiting.length < 2) continue;
    seen.add(name);
    const holders = (readings.holders ?? []).filter(holder => machineName(holder.host) === name).map(({ label, step }) => ({ label, step }));
    const entry = idle[name] ??= { since: readings.now, holders };
    if (holders.length) entry.holders = holders;
    if (readings.now - entry.since >= 5 * 60_000) alarms.push(`${name}: 0 shards, ${Math.round(host.busy)} of ${host.cores} cores busy; waiting: ${waiting.map(trial => trial.key).join(', ')}; holders: ${entry.holders.map(holder => `${holder.label} (${holder.step})`).join('; ') || 'none'}`);
  }
  for (const name of Object.keys(idle)) if (!seen.has(name)) delete idle[name];
  return alarms.length ? `Stall: ${alarms.join(' | ')}. Idle host slots are reclaimed after 5 minutes; holders retake a slot for their next host step.` : null;
}

/** GY-3778, GY-4783, GY-4917: raises a structured stallAlarm on zero-merge throughput stalls, looping P0 repairs (attempt >= 3), an empty board, or stale manual holds. */
export function stallAlarm(readings: StallReadings): string | null {
  const hostAlarm = idleHostAlarm(readings);
  if (hostAlarm) return hostAlarm;
  const { now, open, ready, freeSlots, state } = readings;
  const allWork = readings.work ?? open;

  // GY-4783 AC-1: >=1 item waiting in the merge/test queue and 0 merges landed in the last 2 hours.
  const queued = queuedForMergeOrTest(allWork, state, now);
  const mergedAt = lastMergeAt(allWork, state);
  const lockStart = state.lock?.startedAt ? Date.parse(state.lock.startedAt) : Number.NaN;
  const since = mergedAt ?? (queued.oldestQueuedAt !== null && Number.isFinite(lockStart)
    ? Math.min(queued.oldestQueuedAt, lockStart)
    : queued.oldestQueuedAt ?? (Number.isFinite(lockStart) ? lockStart : null));
  if (queued.keys.length > 0 && since !== null && now - since >= throughputStallMs) {
    const chain = blockingChainSummary(allWork, queued.items, state);
    const listed = queued.keys.slice(0, 5).join(', ') + (queued.keys.length > 5 ? ` +${queued.keys.length - 5}` : '');
    return `Stall: ${queued.keys.length} item(s) waiting in the merge/test queue (${listed}) and 0 merges landed in the last 2 hours (since ${iso(since)}). Cause: ${throughputStallCauseMarker} — ${chain}.`;
  }

  // GY-4783 AC-2: any open P0 item reaches >=3 attempts without merging, even while a worker session is actively running.
  const loopingP0 = allWork
    .filter(item => isOpenUnmerged(item) && item.priority === 0 && !submittedInReview(item) && ownWorkAttempts(item) >= p0LoopMinAttempts)
    .sort((a, b) => attemptCountOf(b) - attemptCountOf(a) || a.key.localeCompare(b.key));
  if (loopingP0.length > 0) {
    const lead = loopingP0[0]!;
    const attempts = attemptCountOf(lead);
    const activeSession = (lead.sessions ?? []).some(s => s.state === 'running');
    const chain = p0ChainSummary(lead, allWork, state);
    const extra = loopingP0.length > 1 ? ` (+${loopingP0.length - 1} more P0)` : '';
    return `Stall: open P0 item ${lead.key} reached attempt ${attempts} without merging${activeSession ? ' (worker session active)' : ''}${extra}. Cause: ${p0LoopCauseMarker} — ${chain}.`;
  }

  // GY-3778: empty-board alarm — free builder slots sitting idle with nothing ready, released or releasable for 15 minutes.
  const hasWork = ready.length > 0 || (readings.released ?? open.filter(item => item.ready && item.stage !== 'done').length) > 0 || (readings.releasable?.length ?? 0) > 0;
  const lastStart = lastBuilderStartAt(state, open);
  if (!hasWork && freeSlots >= emptyBoardMinFreeSlots && lastStart !== null && now - lastStart >= emptyBoardIdleMs)
    return `Stall: ${freeSlots} free builder slot(s) and no ready, released or releasable work since ${iso(lastStart)}. Cause: ${emptyBoardCauseMarker} (${freeSlots} free builder slot(s)).`;
  const stale = staleHolds(open, now);
  if (stale.length) return `Stall: ${stale.length} held item(s) with no release condition for over 24h: ${stale.slice(0, 5).map(item => item.key).join(', ')}${stale.length > 5 ? ` +${stale.length - 5} more` : ''}. Cause: a manual hold; release it, or hold it with --until-item, --until-deployed or --until so the loop releases it.`;
  return null;
}

/** GY-3835: when the current empty-board alarm first fired, or null when no empty-board alarm stands. */
export function emptyBoardAlarmSince(state: Pick<DaemonState, 'actions'>): number | null {
  const standing = state.actions[stallAlarmKey];
  if (!standing || !isEmptyBoardAlarm(standing.detail)) return null;
  const at = Date.parse(standing.since ?? standing.at);
  return Number.isFinite(at) ? at : null;
}

/** Raises, updates or clears the empty-board alarm's one cursor entry; the master is woken by masterCauses. */
export function recordStallAlarm(state: DaemonState, text: string | null, now: number) {
  const standing = state.actions[stallAlarmKey];
  if (!text) { if (standing) delete state.actions[stallAlarmKey]; return !!standing; }
  const detail = text.slice(0, actionDetailMax);
  if (standing?.detail === detail) return false;
  const at = iso(now);
  const since = isEmptyBoardAlarm(detail)
    ? (standing && isEmptyBoardAlarm(standing.detail) ? (standing.since ?? standing.at) : at)
    : undefined;
  storeAction(state, stallAlarmKey, { kind: 'attention', work: null, principal: null, state: 'failed', detail, attempts: 1, epoch: null, cycle: state.cycle, at, ...(since ? { since } : {}) });
  return true;
}

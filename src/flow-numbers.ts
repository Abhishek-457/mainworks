// Concern: GY-3624 flow numbers — attempts and merges an hour, first-pass yield with rework causes, wait per station, flaky rate and reverts, for a window, from item histories and trial ledgers. Nothing is stored.
import { plainDuration, spread } from './pipeline-speed.js';
import { mergeWriterTrialGround } from './model/rework-ground.js';

export const flowWindows = { '6h': 6, '24h': 24, '7d': 168 } as const;
export type FlowWindow = keyof typeof flowWindows;
export const flowStations = ['ready', 'build', 'review', 'test queue', 'merge trial', 'acceptance', 'waiting for sign-off', 'waiting for the merge writer', 'merge', 'live'] as const;
type FlowStation = typeof flowStations[number];
export const reworkCauses = ['review', 'product review', 'merge trial', 'acceptance', 'base moved', 'red base', 'lead'] as const;
type ReworkCause = typeof reworkCauses[number];
/** GY-5596: where a reactive merge came from, read from the prefix its filer puts on its title or fault key (src/server/flow.ts). */
export const reactiveSources = ['goal review', 'diagnostic failure', 'main red or hotfix', 'flaky check', 'fault', 'other'] as const;
export type ReactiveSource = typeof reactiveSources[number];

/**
 * One ledger row as the flow reads it: a row carrying the item's whole document names its `stage`;
 * a `rework` its reason and ground; a `merge.trial` its head, how long it ran (it is recorded when it
 * ends) and whether it flaked (its failing tests passed on the rerun, or failed the same way on the
 * base); a `merge.serve-revert` whether it reverted.
 */
export interface FlowEvent { kind: string; at: string; stage?: string | null; reason?: string | null; cause?: string | null; binding?: string | null; head?: string | null; base?: string | null; durationMs?: number | null; flaky?: boolean; unchangedBaseFailure?: boolean; flakes?: FlakeEvent[]; failures?: FlakeEvent[]; reverted?: boolean }
/** GY-5661: one release check on main that verified, reverted or held, as main-gate.json keeps it. */
export interface ReleaseCheckOutcome { tip: string; outcome: string; at: string; items?: string[] }
/** GY-5661: a span main was red: from the first release check that failed or held on a tip until a later tip passed (`to` null while it stands). */
interface RedSpell { from: string; to: string | null; minutes: number; tip: string; items: string[] }
/** GY-3849: one test file that failed a trial or release check then passed on its rerun, with its first failing assertion line when the run named one. */
export interface FlakeEvent { file: string; at: string; assertion: string | null }
export interface FlowItem {
  key: string; title: string; stage: string; stageEnteredAt: string; mergedAt: string | null;
  /** GY-5032: when the item was filed, used for creation-to-live spreads. */
  createdAt?: string | null;
  /** First serving deploy containing this merge (`null` when deploy records exist and none contains it yet; `undefined` when deploy tracking is unavailable). */
  deployedAt?: string | null;
  /** GY-3770: true when this open item in acceptance currently waits only on Lead-attestable manual proofs. */
  awaitingSignoff?: boolean;
  /** GY-5236: the goal the item serves; `reactive` marks a repair (fault, hotfix, base or gate repair, priority 0); `chainStartedAt` is when the first item of its dependency chain was filed. */
  goal?: string | null;
  reactive?: boolean;
  /** GY-5596: a reactive item's source; absent reads as 'other'. */
  source?: ReactiveSource;
  chainStartedAt?: string | null;
  /** GY-5019: `cause` is the reason the watch supervisor recorded when it ended the attempt; GY-5287: `ending` the attempt bound's, which the supervisor's signal precedes; GY-5869: `notStarted` marks an authoritative no-room release. */
  attempts: { claimedAt: string; endedAt: string | null; end: string | null; cause?: string; ending?: string; notStarted?: boolean }[];
  events: FlowEvent[];
}
/** GY-4069: `lastFailedAt` is kept for the planner prompt, which prints it as an age. */
type CheckCount = { newest?: { key: string; head: string | null; base: string | null }; check: string; count: number; assertion: string | null; lastFailedAt: string };
/** Test files by how often they failed, the most first, each with its latest assertion line and when it last failed. */
function topChecks(failures: readonly FlakeEvent[]): CheckCount[] {
  const checks = new Map<string, CheckCount>();
  for (const { file, assertion, at } of [...failures].sort((a, b) => ms(a.at) - ms(b.at))) checks.set(file, { check: file, count: (checks.get(file)?.count ?? 0) + 1, assertion, lastFailedAt: at });
  return [...checks.values()].sort((a, b) => b.count - a.count).slice(0, 5);
}
interface StationWait { median: number; p90: number; samples: number; oldest: { key: string; title: string; minutes: number; waiting: boolean } }
/** GY-5032: median and p90 minutes over items that went live in a window, with the slowest item named. */
export interface LiveSpread { median: number; p90: number; samples: number; slowest: { key: string; title: string; minutes: number } }
interface MergeCohort { items: number; attempts: number; attemptsPerMerge: number | null }
export interface FlowNumbers {
  /** GY-5236: goal velocity, first: merges of goal-linked, non-reactive items a day, and the median minutes from their chain's first filing to their merge. */
  goalMergesPerDay: number; goalChainLeadMinutes: number | null;
  hours: number; attempts: number; attemptsPerHour: number; merges: number; mergesPerHour: number;
  /** GY-5425: the merges in the window that are repairs or faults — the share of `merges` the Lead page shows beside goal velocity. */
  reactiveMerges?: number;
  /** GY-5596: `reactiveMerges` by source, each source with at least one merge, in `reactiveSources` order; absent when there are none. */
  reactiveBySource?: Partial<Record<ReactiveSource, number>>;
  /** Attempts merged with no rework request ÷ attempts ended; null when none ended. */
  firstPassYield: number | null;
  /** Merged-in-window cohorts; counts every attempt through each merge, including attempts before the window. */
  unchangedBaseFailures?: { affected: MergeCohort; unaffected: MergeCohort };
  rework: Record<ReworkCause, number>;
  /** GY-3839: the top three short reasons review and product review sent heads back for, read from each verdict's first BLOCKING line. */
  reviewReasons: { label: string; count: number }[];
  /** GY-4842: Lead rework grouped by its recorded reason with item keys and commit ids folded out, largest first, each with up to three item keys. */
  leadReasons?: { reason: string; count: number; keys: string[] }[];
  /** GY-5019: attempts that ended with neither a merge nor a rework, grouped by their recorded reason, largest first, each with up to three item keys. */
  endings?: { reason: string; count: number; keys: string[] }[];
  stations: Record<FlowStation, StationWait | null>;
  /** GY-5032: creation-to-live and merge-to-live spreads over items that went live in the window; items merged in the window and not yet live are excluded and counted in `notYetLive`. */
  filingToLive?: LiveSpread | null;
  mergeToLive?: LiveSpread | null;
  /** GY-5252: filing-to-live over the reactive items (fault or repair) among them: how long a small fix takes. */
  smallFixToLive?: LiveSpread | null;
  notYetLive?: number;
  /** GY-3849: the five test files that most often failed a trial or release check then passed on rerun, with the latest occurrence's first failing assertion line. */
  flakyChecks: CheckCount[];
  /** GY-3867: the five test files that most often failed a trial without passing on rerun or failing on the base, likewise. */
  trialFailures: CheckCount[];
  trials: number; flaky: number; flakyRate: number | null;
  reverts: number; revertRate: number | null;
  /** GY-4334: share (0..1) of readings in the window with fewer than 4 ready items and free builder slots; null when no reading falls in the window. */
  starvedShare?: number | null;
  /** GY-5574: the Lead machine's median and peak 1-minute load beside its core count, from the dispatcher's readings in the window; null when none fall in it. */
  leadLoad?: LeadLoad | null;
  /** GY-5661: minutes main was red inside the window, and its longest red spells there (at most three); GY-5727: 0 when the release checks on record hold no red spell, including none recorded yet. */
  redMainMinutes?: number | null;
  redSpells?: RedSpell[];
  /** GY-5661: p90 minutes from merge to live over the window's merges, a merge not yet live counting until now; null when nothing ever went live. */
  mergeToLiveP90?: number | null;
  /** GY-5661: the three slowest merges to go live (or still waiting), the reverted items and the reactive merges with the most attempts in the window. */
  worst?: { mergeToLive: string[]; reverts: string[]; reactive: string[] };
}

/** GY-5661: main's red spells over the release checks, oldest first; one still standing runs to `now`. */
function redSpells(outcomes: readonly ReleaseCheckOutcome[], now: number): { from: number; to: number; open: boolean; tip: string; items: string[] }[] {
  const spells: { from: number; to: number; open: boolean; tip: string; items: string[] }[] = [];
  let red: (typeof spells)[number] | null = null;
  for (const check of [...outcomes].sort((a, b) => ms(a.at) - ms(b.at))) {
    if (check.outcome === 'verified') { if (red) { red.to = ms(check.at); red.open = false; spells.push(red); red = null; } }
    else if (!red) red = { from: ms(check.at), to: now, open: true, tip: check.tip, items: [...check.items ?? []] };
    else { red.items.push(...(check.items ?? []).filter(item => !red!.items.includes(item))); }
  }
  if (red) spells.push(red);
  return spells;
}

/** GY-5574: one reading of the Lead machine's 1-minute load and core count, as the dispatcher takes it. */
export interface LeadLoadReading { at: string; load: number; cores: number }
export interface LeadLoad { median: number; peak: number; cores: number; samples: number }
/** The dispatcher keeps one reading a minute for 24 hours. */
export const leadLoadReadingsKept = 1500;
export function recordLeadLoad(readings: readonly LeadLoadReading[], reading: { load: number; cores: number }, now: number): LeadLoadReading[] {
  const kept = readings.filter(entry => now - Date.parse(entry.at) < 24 * 3_600_000);
  const last = kept.at(-1);
  if (last && now - Date.parse(last.at) < 60_000 && now >= Date.parse(last.at)) return kept;
  return [...kept, { at: new Date(now).toISOString(), load: Math.round(reading.load * 100) / 100, cores: reading.cores }].slice(-leadLoadReadingsKept);
}
/** The median and peak load over the readings in the `hours` before `now`, with the newest reading's core count. */
export function leadLoad(readings: readonly LeadLoadReading[], hours: number, now: number): LeadLoad | null {
  const from = now - hours * 3_600_000;
  const inWindow = readings.filter(entry => Date.parse(entry.at) > from && Date.parse(entry.at) <= now);
  if (!inWindow.length) return null;
  const loads = inWindow.map(entry => entry.load).sort((a, b) => a - b);
  return { median: loads[Math.ceil(loads.length / 2) - 1], peak: loads.at(-1)!, cores: inWindow.at(-1)!.cores, samples: loads.length };
}

/** Which station sent the head back, read from the rework's reason and the ground it binds. */
function reworkCause(reason: string, binding: string | null | undefined): ReworkCause {
  const ground = binding ?? '';
  if (/:conflict$|:sync:/.test(ground) || /merge conflicts in|The base moved/.test(reason)) return 'base moved';
  if (/base failure|on the base tip too/i.test(reason)) return 'red base';
  if (ground.endsWith(`:${mergeWriterTrialGround}`)) return 'merge trial';
  if (/:proof|:human:/.test(ground)) return 'acceptance';
  if (ground.includes(':product-verdict:') || /product review requested changes/i.test(reason) || (ground.includes(':verdict:') && /product review/i.test(reason))) return 'product review';
  if (ground.includes(':verdict:') || /requested changes on /i.test(reason)) return 'review';
  return 'lead';
}

/** GY-3839 / GY-4171: a short label for a review's first BLOCKING finding (past its `PATH:LINE — ` or `SCREEN — ` prefix; GY-5229: under a `BLOCKING findings` heading, its first item). */
function reviewReason(reason: string): string {
  const blocking = /BLOCKING(?: findings\s*\n\s*(?:\d+\.\s*)?|:?\s*)(.*)/.exec(reason)?.[1];
  const line = blocking ?? reason;
  const prefix = blocking ? /\s[-–—]\s/.exec(line) : null;
  const head = prefix ? line.slice(0, prefix.index) : '';
  const finding = prefix ? line.slice(prefix.index + prefix[0].length) : line;
  if (/\bplanner\b.*\bmaster\b/i.test(finding)) return 'old planner name';
  if (/weaken|assertion|\bcheck\b.*\b(?:deleted|removed|dropped)\b/i.test(finding)) return 'weakened assertion';
  if (/regress|no longer|used to/i.test(finding)) return 'regression';
  if (/allows only [`'"]?master|instead of [`'"]?mainworks lead|still says? [`'"]?(?:coordinator|master)|now-hidden command|appears twice|shown twice|backwards compatibility with .* callers|sibling|while the CLI|unlike the install's own/i.test(finding)) return 'missed sibling';
  if (/private(?:-root)?(?: merge-)?trial container|not installed in the private trial|passes on the base tip|move the pin to a new .*pinned\.test\.ts|outside each install's temporary directory/i.test(finding)) return 'flawed proof test';
  if (/\bsecurity\b|leaked secret|credentialMask|spoof|untrusted|outside confinement|allowedRoles/i.test(finding)) return 'security defect';
  if (/criteri|\bAC-\d|not met|unmet|requirement/i.test(finding)) return 'criterion unmet';
  if (/\b(?:type ?error|typecheck|tsc|compile|compilation|syntax error)\b|build fails?|module load time|cannot find module/i.test(finding)) return 'build or type error';
  if (/\b(?:wrong|incorrect)\s+(?:file|path|dir|directory|location)|--home\b.*paths?|not a Git repository|\b(?:reports|uses|reads|writes)\b[^\n]*(?:\/[^\s]+|\.(?:env|json|ts|mjs))\b[^\n]*(?:instead of|keeps [^\n]* in)/i.test(finding)) return 'wrong file or path';
  if (/\bscope\b|\bunconditionally\b|unanchored regex|clears [^\n]* on every|out of scope|unrelated/i.test(finding)) return 'scope';
  if (/\bUI\b|\bUX\b|page|screen|screenshot|layout|overflow|button|scroll|\d+ ?px|render|display|click|false state/i.test(finding) || /Settings\s*[›→]/i.test(head)) return 'UI defect';
  if (/\b(tests?|proofs?)\b/i.test(finding)) return 'missing test';
  if (/^(?:tests|browser-tests)\//i.test(head)) return 'flawed proof test';
  // GY-5229: the 'other' refusals of 2026-12-06/07, by the miss they name.
  if (/does not (?:read|handle)|instead of with|writes past|\bwhen (?:every|all|\d\+?)\b/i.test(finding)) return 'unhandled case';
  if (/classifies any|\bany [^.]* containing\b/i.test(finding)) return 'overbroad match';
  if (/reported as [^.]*, which is false/i.test(finding)) return 'false status text';
  if (/conflicts with main|merge main into the head/i.test(finding)) return 'merge conflict';
  return 'other';
}

/** GY-4842: a Lead rework's reason with item keys and commit ids folded out, so the same reason on other items or heads groups together. */
const leadReason = (reason: string) => reason.replace(/\b[A-Z][A-Z0-9]*-\d+\b/g, '<item>').replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, '<commit>').replace(/\s+/g, ' ').trim();

const ms = (iso: string | null | undefined) => iso ? Date.parse(iso) : Number.NaN;
const stationOf: Record<string, FlowStation> = { ready: 'ready', build: 'build', review: 'review', acceptance: 'acceptance', merge: 'merge' };
const isSignoffRefusal = (event: FlowEvent) => event.kind === 'merge.refused'
  && (!event.cause || event.cause === 'ahead-of-review')
  && /acceptance gate awaits .*manual:/.test(event.reason ?? '');
interface Visit { station: FlowStation; start: number; end: number; open: boolean }

/**
 * The item's stays at each station, from the stage each whole-document row records. A merge trial is
 * timed by its own run: the intent it records moves the item out of test in the instant it passes,
 * so the test stage is the queue until the item's first trial in it starts.
 */
function visits(item: FlowItem, now: number): Visit[] {
  // The item's current stage holds from its stageEnteredAt on, whatever the rows after it record.
  const entered = ms(item.stageEnteredAt);
  const marks = [...item.events.filter(event => event.stage && ms(event.at) < entered).map(event => ({ at: ms(event.at), stage: event.stage! })), { at: entered, stage: item.stage }]
    .filter(mark => Number.isFinite(mark.at)).sort((a, b) => a.at - b.at);
  const trials: Visit[] = item.events.filter(event => event.kind === 'merge.trial' && Number.isFinite(ms(event.at)))
    .map(event => ({ station: 'merge trial', start: ms(event.at) - (event.durationMs ?? 0), end: ms(event.at), open: false }));
  const out: Visit[] = [...trials];
  marks.forEach((mark, index) => {
    if (index > 0 && marks[index - 1].stage === mark.stage) return;
    const next = marks.slice(index + 1).find(later => later.stage !== mark.stage);
    const end = next ? next.at : now, open = !next;
    if (mark.stage === 'test') {
      const started = trials.filter(trial => trial.end >= mark.at && trial.start < end).map(trial => Math.max(trial.start, mark.at));
      out.push(started.length ? { station: 'test queue', start: mark.at, end: Math.min(...started), open: false } : { station: 'test queue', start: mark.at, end, open });
    } else if (mark.stage === 'acceptance') {
      out.push({ station: 'acceptance', start: mark.at, end, open });
      // GY-3770: split acceptance wait into waiting for sign-off vs waiting for the merge writer.
      const split = item.events.filter(event => isSignoffRefusal(event) && ms(event.at) >= mark.at && ms(event.at) < end).map(event => ms(event.at)).sort((a, b) => a - b)[0];
      if (split !== undefined) {
        if (split > mark.at) out.push({ station: 'waiting for the merge writer', start: mark.at, end: split, open: false });
        out.push({ station: 'waiting for sign-off', start: split, end, open });
      } else {
        const prior = item.events.filter(event => (event.kind === 'merge.refused' || event.kind === 'merge.intent') && ms(event.at) <= mark.at).sort((a, b) => ms(a.at) - ms(b.at)).at(-1);
        const signoff = (open && !!item.awaitingSignoff) || (!!prior && isSignoffRefusal(prior));
        out.push({ station: signoff ? 'waiting for sign-off' : 'waiting for the merge writer', start: mark.at, end, open });
      }
    } else if (stationOf[mark.stage]) out.push({ station: stationOf[mark.stage], start: mark.at, end, open });
  });
  const merged = ms(item.mergedAt);
  if (Number.isFinite(merged) && item.deployedAt !== undefined) {
    const deployed = ms(item.deployedAt);
    out.push(Number.isFinite(deployed)
      ? { station: 'live', start: merged, end: Math.max(merged, deployed), open: false }
      : { station: 'live', start: merged, end: now, open: true });
  }
  return out;
}

/** GY-5019: the cause the watch supervisor recorded on an attempt, without its attempt number, so the same cause on other attempts groups together. */
export const supervisorCause = (cause: string) => cause.replace(/^Watch supervisor ended attempt \d+: /, '');
/** GY-5869: only attempts that actually started count in flow numbers; authoritative notStarted releases are dropped in release.ts and skipped here, while raw exit text or code 76 never erases a started attempt. */
const startedAttempts = (item: FlowItem) => item.attempts.filter(attempt => !attempt.notStarted);
/** GY-5019: why an attempt was released or lapsed; GY-5287: the bound that stopped it ahead of the signal its supervisor received; GY-5869: null for a release marked notStarted. */
const endingReason = (attempt: FlowItem['attempts'][number]): string | null => attempt.notStarted ? null
  : attempt.ending ?? (attempt.cause ? supervisorCause(attempt.cause) : null)
    ?? (attempt.end === 'expired' ? 'the lease lapsed' : 'released with no recorded reason');

/** How each attempt ended, and when: reworked (with the cause), abandoned (with its reason), merged, or not yet. */
function attemptOutcomes(item: FlowItem) {
  const reworks = item.events.filter(event => event.kind === 'rework');
  const merged = ms(item.mergedAt);
  const attempts = startedAttempts(item);
  return attempts.flatMap((attempt, index): { at: number; merged: boolean; key: string; ending?: string }[] => {
    const from = ms(attempt.claimedAt), to = index + 1 < attempts.length ? ms(attempts[index + 1].claimedAt) : Infinity;
    const rework = reworks.find(event => ms(event.at) >= from && ms(event.at) < to);
    if (rework) return [{ at: ms(rework.at), merged: false, key: item.key }];
    if (attempt.end === 'released' || attempt.end === 'expired') {
      const ending = endingReason(attempt);
      return ending === null ? [] : [{ at: ms(attempt.endedAt), merged: false, key: item.key, ending }];
    }
    if (to === Infinity && merged >= from) return [{ at: merged, merged: true, key: item.key }];
    return [];
  });
}

/** The flow over the `hours` before `now`; `releaseFlakes` are the release checks' own flakes, which no item's history holds. */
export function flowNumbers(items: readonly FlowItem[], hours: number, now: number, releaseFlakes: readonly FlakeEvent[] = [], leadLoadReadings: readonly LeadLoadReading[] = [], releaseOutcomes?: readonly ReleaseCheckOutcome[]): FlowNumbers {
  const from = now - hours * 3_600_000, inWindow = (at: number) => at > from && at <= now;
  const ended = items.flatMap(attemptOutcomes).filter(outcome => inWindow(outcome.at));
  const merged = items.filter(item => inWindow(ms(item.mergedAt))), merges = merged.length;
  const goalMerged = merged.filter(item => item.goal && !item.reactive), reactiveMerged = merged.filter(item => item.reactive);
  const bySource = reactiveSources.flatMap(source => {
    const count = reactiveMerged.filter(item => (item.source ?? 'other') === source).length;
    return count ? [[source, count] as const] : [];
  });
  const goalChainLeadMinutes = spread(goalMerged.flatMap(item => Number.isFinite(ms(item.chainStartedAt)) ? [Math.max(0, ms(item.mergedAt) - ms(item.chainStartedAt))] : []))?.median ?? null;
  const cohort = (affected: boolean): MergeCohort => {
    const members = merged.filter(item => item.events.some(event => event.unchangedBaseFailure && ms(event.at) <= ms(item.mergedAt)) === affected);
    const attempts = members.reduce((sum, item) => sum + startedAttempts(item).filter(attempt => ms(attempt.claimedAt) <= ms(item.mergedAt)).length, 0);
    return { items: members.length, attempts, attemptsPerMerge: members.length ? attempts / members.length : null };
  };
  const unchangedBaseFailures = { affected: cohort(true), unaffected: cohort(false) };
  const events = items.flatMap(item => item.events.filter(event => inWindow(ms(event.at))));
  const leads = new Map<string, { reason: string; count: number; keys: string[] }>();
  for (const item of items) for (const event of item.events) if (event.kind === 'rework' && inWindow(ms(event.at)) && reworkCause(event.reason ?? '', event.binding) === 'lead') {
    const reason = leadReason(event.reason ?? ''), group = leads.get(reason) ?? { reason, count: 0, keys: [] };
    group.count += 1;
    if (group.keys.length < 3 && !group.keys.includes(item.key)) group.keys.push(item.key);
    leads.set(reason, group);
  }
  const leadReasons = [...leads.values()].sort((a, b) => b.count - a.count);
  const endingGroups = new Map<string, { reason: string; count: number; keys: string[] }>();
  for (const { ending, key } of ended) if (ending) {
    const group = endingGroups.get(ending) ?? { reason: ending, count: 0, keys: [] };
    group.count += 1;
    if (group.keys.length < 3 && !group.keys.includes(key)) group.keys.push(key);
    endingGroups.set(ending, group);
  }
  const endings = [...endingGroups.values()].sort((a, b) => b.count - a.count);
  const rework = Object.fromEntries(reworkCauses.map(cause => [cause, 0])) as Record<ReworkCause, number>;
  const reasons = new Map<string, number>();
  for (const event of events) if (event.kind === 'rework') {
    const cause = reworkCause(event.reason ?? '', event.binding);
    rework[cause] += 1;
    if (cause === 'review' || cause === 'product review') { const label = reviewReason(event.reason ?? ''); reasons.set(label, (reasons.get(label) ?? 0) + 1); }
  }
  const reviewReasons = [...reasons].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count).slice(0, 3);
  const flakyChecks = topChecks([...events.flatMap(event => event.flakes ?? []), ...releaseFlakes.filter(flake => inWindow(ms(flake.at)))]);
  const trialFailures = topChecks(events.flatMap(event => event.failures ?? []));
  for (const check of trialFailures) {
    const newest = items.flatMap(item => item.events
      .filter(event => event.failures?.some(failure => failure.file === check.check && failure.at === check.lastFailedAt))
      .map(event => ({ key: item.key, head: event.head ?? null, base: event.base ?? null }))).at(-1);
    if (newest) check.newest = newest;
  }
  // GY-3732: like merges an hour, the live station counts only merges made inside the window.
  const stays = items.flatMap(item => visits(item, now).filter(visit => visit.station === 'live' ? inWindow(visit.start) : visit.end > from).map(visit => ({ item, visit, ms: visit.end - visit.start })));
  const stations = Object.fromEntries(flowStations.map(station => {
    const here = stays.filter(stay => stay.visit.station === station);
    const wait = spread(here.map(stay => stay.ms));
    if (!wait) return [station, null];
    // The item waiting there longest now, else the longest stay the window saw.
    const longest = (list: typeof here) => list.reduce((a, b) => b.ms > a.ms ? b : a);
    const waiting = here.filter(stay => stay.visit.open);
    const oldest = longest(waiting.length ? waiting : here);
    return [station, { ...wait, oldest: { key: oldest.item.key, title: oldest.item.title, minutes: Math.round(oldest.ms / 60_000), waiting: oldest.visit.open } }];
  })) as Record<FlowStation, StationWait | null>;
  const liveSpread = (samples: { item: FlowItem; ms: number }[]): LiveSpread | null => {
    const stats = spread(samples.map(sample => sample.ms));
    if (!stats) return null;
    const slowest = samples.reduce((a, b) => b.ms > a.ms ? b : a);
    return { ...stats, slowest: { key: slowest.item.key, title: slowest.item.title, minutes: Math.round(slowest.ms / 6000) / 10 } };
  };
  const liveInWindow = items.flatMap(item => {
    const deployed = ms(item.deployedAt);
    return Number.isFinite(deployed) && inWindow(deployed) ? [{ item, deployed }] : [];
  });
  const filingSamples = liveInWindow.flatMap(({ item, deployed }) => {
    const created = ms(item.createdAt);
    return Number.isFinite(created) ? [{ item, ms: Math.max(0, deployed - created) }] : [];
  });
  const filingToLive = liveSpread(filingSamples), smallFixToLive = liveSpread(filingSamples.filter(sample => sample.item.reactive));
  const mergeToLive = liveSpread(liveInWindow.flatMap(({ item, deployed }) => {
    const merged = ms(item.mergedAt);
    return Number.isFinite(merged) ? [{ item, ms: Math.max(0, deployed - merged) }] : [];
  }));
  const notYetLive = items.filter(item => {
    const merged = ms(item.mergedAt), deployed = ms(item.deployedAt);
    return inWindow(merged) && (!Number.isFinite(deployed) || deployed > now);
  }).length;
  const trials = events.filter(event => event.kind === 'merge.trial'), flaky = trials.filter(event => event.flaky).length;
  const reverts = events.filter(event => event.kind === 'merge.serve-revert' && event.reverted).length;
  // GY-5727: red-main minutes is read from the release checks on record; with none recorded the window holds no red spell and reads 0, never a dash.
  const red = redSpells(releaseOutcomes ?? [], now).map(spell => ({ ...spell, inside: Math.max(0, Math.min(spell.to, now) - Math.max(spell.from, from)) })).filter(spell => spell.inside > 0);
  // GY-5661: each merge of the window until it went live, or until now while it waits; unmeasured where nothing ever went live.
  const deploysRecorded = items.some(item => Number.isFinite(ms(item.deployedAt)));
  const slowest = deploysRecorded ? merged.map(item => {
    const deployed = ms(item.deployedAt);
    return { key: item.key, ms: Math.max(0, (Number.isFinite(deployed) && deployed <= now ? deployed : now) - ms(item.mergedAt)) };
  }).sort((a, b) => b.ms - a.ms) : [];
  const worst = {
    mergeToLive: slowest.slice(0, 3).map(entry => entry.key),
    reverts: [...new Set(items.filter(item => item.events.some(event => event.kind === 'merge.serve-revert' && event.reverted && inWindow(ms(event.at)))).map(item => item.key))].slice(0, 3),
    reactive: [...reactiveMerged].sort((a, b) => startedAttempts(b).length - startedAttempts(a).length || ms(b.mergedAt) - ms(a.mergedAt)).slice(0, 3).map(item => item.key),
  };
  const ratio = (part: number, whole: number) => whole ? part / whole : null;
  return {
    goalMergesPerDay: goalMerged.length / (hours / 24), goalChainLeadMinutes,
    hours, unchangedBaseFailures, attempts: ended.length, attemptsPerHour: ended.length / hours, merges, mergesPerHour: merges / hours, reactiveMerges: reactiveMerged.length,
    ...(bySource.length ? { reactiveBySource: Object.fromEntries(bySource) } : {}),
    firstPassYield: ratio(ended.filter(outcome => outcome.merged).length, ended.length), rework, reviewReasons, leadReasons, endings, flakyChecks, trialFailures, stations,
    filingToLive, mergeToLive, smallFixToLive, notYetLive,
    trials: trials.length, flaky, flakyRate: ratio(flaky, trials.length), reverts, revertRate: ratio(reverts, merges),
    leadLoad: leadLoad(leadLoadReadings, hours, now),
    redMainMinutes: Math.round(red.reduce((sum, spell) => sum + spell.inside, 0) / 60_000),
    ...(red?.length ? { redSpells: [...red].sort((a, b) => b.inside - a.inside).slice(0, 3).map(spell => ({ from: new Date(spell.from).toISOString(), to: spell.open ? null : new Date(spell.to).toISOString(), minutes: Math.round(spell.inside / 60_000), tip: spell.tip, items: spell.items })) } : {}),
    mergeToLiveP90: spread(slowest.map(entry => entry.ms))?.p90 ?? null,
    worst,
  };
}

const capital = (text: string) => text[0].toUpperCase() + text.slice(1);
const windowWords = (hours: number) => hours === 168 ? '7 days' : `${hours} hours`;
/** One attention line when a station's slowest tenth waited over an hour: the slowest such station and its oldest item. */
export function flowAttention(flow: FlowNumbers): { subject: string; text: string; next: string } | null {
  const slow = flowStations.flatMap(station => flow.stations[station] && flow.stations[station]!.p90 > 60 ? [{ station, wait: flow.stations[station]! }] : [])
    .sort((a, b) => b.wait.p90 - a.wait.p90)[0];
  if (!slow) return null;
  const { oldest } = slow.wait;
  return { subject: slow.station,
    text: `${capital(slow.station)} is slow: the slowest tenth waited ${plainDuration(slow.wait.p90)} over the last ${windowWords(flow.hours)}. ${oldest.waiting ? 'Oldest' : 'Longest'}: ${oldest.key} ${oldest.title}, ${plainDuration(oldest.minutes)}.`,
    next: `mainworks status ${oldest.key}` };
}

/** "75%", or a dash when nothing ended. */
export const percent = (fraction: number | null) => fraction === null ? '—' : `${Math.round(fraction * 100)}%`;

/** GY-5574: "median 5.2, peak 14 on 16 cores", or null when no reading falls in the window. */
export const leadLoadText = (load: LeadLoad | null | undefined) => load ? `median ${load.median}, peak ${load.peak} on ${load.cores} cores` : null;

/** GY-5596: "3 in 6 hours (fault 2, other 1)", or null when no reactive merge falls in the window. */
export const reactiveSplitText = (flow: Pick<FlowNumbers, 'hours' | 'reactiveMerges' | 'reactiveBySource'> | null | undefined) => flow?.reactiveMerges && flow.reactiveBySource
  ? `${flow.reactiveMerges} in ${windowWords(flow.hours)} (${Object.entries(flow.reactiveBySource).map(([source, count]) => `${source} ${count}`).join(', ')})` : null;

/** GY-5078: the flow numbers an SRE action may name, by the name the owner reads; percentages as 0–100. */
const namedNumbers: Record<string, (flow: FlowNumbers) => number | null | undefined> = {
  'merges an hour': flow => flow.mergesPerHour,
  'attempts an hour': flow => flow.attemptsPerHour,
  'attempts per merge': flow => flow.merges ? flow.attempts / flow.merges : null,
  'first-pass yield': flow => flow.firstPassYield === null ? null : flow.firstPassYield * 100,
  'approval to live': flow => flow.mergeToLive?.median ?? null,
  'small fix to live': flow => flow.smallFixToLive?.median ?? null,
  'flaky rate': flow => flow.flakyRate === null ? null : flow.flakyRate * 100,
  reverts: flow => flow.reverts,
};
/** The reader of the number an SRE action's metric names, such as "Merges an hour" or "Approval to live (minutes)"; undefined when it names none. */
export const namedFlowNumber = (metric: string) => namedNumbers[metric.toLowerCase().replace(/\(.*?\)|%/g, '').trim()];

/** GY-5538: the unit a measure's figure carries as the owner reads it: a share is a percentage (0–100 above) and a spread is in minutes; the other measures name their own. */
const metricUnits: Record<string, string> = { 'first-pass yield': '%', 'flaky rate': '%', 'approval to live': ' min', 'small fix to live': ' min' };

/**
 * GY-5177: the flow measure a goal's target names and its bound, such as "Attempts per merge under 1.5"
 * or "First-pass yield 70% or more"; null when the target names no measure with a number after it.
 * GY-5538: with the measure's name and unit, so a page names what it reads.
 */
export function flowTarget(target: string): { name: string; unit: string; read: (flow: FlowNumbers) => number | null | undefined; below: boolean; value: number } | null {
  const text = target.toLowerCase();
  const name = Object.keys(namedNumbers).find(measure => text.includes(measure));
  const bound = name && /(under|below|less than|at most|over|above|more than|at least)?\s*(\d+(?:\.\d+)?)\s*(%)?(\s+or (?:more|less|fewer))?/.exec(text.slice(text.indexOf(name) + name.length));
  if (!name || !bound) return null;
  const below = /under|below|less|most|fewer/.test(`${bound[1] ?? ''}${bound[4] ?? ''}`);
  return { name, unit: metricUnits[name] ?? '', read: namedNumbers[name], below, value: Number(bound[2]) };
}

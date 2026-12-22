// Compact 24-hour per-minute history of released work in flight and its starved share.
import type { Work } from '../model/work.js';
import type { DaemonState, SupplyReading } from './state.js';

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
export const maxSupplyReadings = 1500;
export const supplyLowWater = 4;

const isRunningBuild = (session: NonNullable<Work['sessions']>[number]) =>
  session.kind === 'implementation' && session.state === 'running';

export const isOpenUnheld = (item: Work) =>
  item.stage !== 'done' && (item.owner ?? null) === null && !item.blocker && !item.hold;

/** Open, unheld item that is ready or released and not currently claimed, submitted, or running a build. */
export const isReadyOrReleasedUnclaimed = (item: Work, now: number) =>
  isOpenUnheld(item) && (item.stage === 'ready' || item.ready)
  && !(item.submission && !item.reworkRequested)
  && !(item.lease && Date.parse(item.lease.expiresAt) > now)
  && !(item.sessions ?? []).some(isRunningBuild);

/** Released supply includes claimed builds and submitted work through acceptance. */
export const isReleasedInFlight = (item: Work) =>
  isOpenUnheld(item) && item.ready
  && ['ready', 'build', 'review', 'test', 'acceptance'].includes(item.stage);

const isUtcIso = (at: string) => at.length === 24 && at.charCodeAt(23) === 90;

/** Drop any supply reading older than 24 hours relative to `now`. */
export function pruneSupplyHistory(history: readonly SupplyReading[], now: number): SupplyReading[] {
  const cutoff = now - dayMs, cutoffIso = new Date(cutoff).toISOString();
  return history.filter(entry => {
    if (isUtcIso(entry.at)) return entry.at > cutoffIso;
    const at = Date.parse(entry.at);
    return Number.isFinite(at) && at > cutoff;
  });
}

/**
 * Record one board-supply reading (released in-flight count plus dispatch diagnostics) at
 * most once a minute, always dropping entries older than 24 h. Returns true when a new reading was appended.
 */
export function recordSupplyReading(
  state: Pick<DaemonState, 'supplyHistory'>,
  reading: { ready: number; freeSlots: number; inFlight: number },
  now: number,
): boolean {
  const kept = pruneSupplyHistory(state.supplyHistory, now);
  const last = kept.at(-1);
  const lastAt = last ? Date.parse(last.at) : Number.NaN;
  if (Number.isFinite(lastAt) && now - lastAt < minuteMs && now >= lastAt) {
    state.supplyHistory = kept;
    return false;
  }
  kept.push({
    at: new Date(now).toISOString(),
    inFlight: Math.max(0, Math.floor(reading.inFlight)),
    ready: Math.max(0, Math.floor(reading.ready)),
    freeSlots: Math.max(0, Math.floor(reading.freeSlots)),
  });
  state.supplyHistory = kept.slice(-maxSupplyReadings);
  return true;
}

/**
 * Share (0..1) of minutes with fewer than 4 released items in flight. Older readings
 * lack that count and cannot measure it; null when no measured reading falls in the window.
 */
export function starvedShare(history: readonly SupplyReading[], hours: number, now: number): number | null {
  const from = now - hours * 3_600_000, fromIso = new Date(from).toISOString(), nowIso = new Date(now).toISOString();
  let total = 0, starved = 0;
  for (const entry of history) {
    if (entry.inFlight === undefined) continue;
    const inRange = isUtcIso(entry.at) ? entry.at > fromIso && entry.at <= nowIso : (() => { const at = Date.parse(entry.at); return Number.isFinite(at) && at > from && at <= now; })();
    if (!inRange) continue;
    total += 1;
    if (entry.inFlight < supplyLowWater) starved += 1;
  }
  return total ? starved / total : null;
}

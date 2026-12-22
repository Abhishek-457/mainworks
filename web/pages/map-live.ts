import type { Work } from '../../src/model';
import type { Knowledge } from '../../src/architecture/knowledge';
import { buildingOf } from '../../src/architecture/overlays';
import { formatDuration } from '../../src/model/duration';
import { FACTORY_ID, type Town } from './map-town';

/**
 * GY-5119: the base reacts to the line, from reads the dashboard already polls. A stuck tag on each
 * item the stall detector names (GET /api/not-moving); the train and a banner when a merge is recorded
 * while the Map is open (the Work snapshot's deliveries); the storm and the gate alarm while the batch
 * gate reports main red (status.deliveryStatus.check.red); night from the viewer's clock; and Trace,
 * a real merged item's recorded stations on the buildings that did each one.
 */

/** "stuck 42m" for each item the stall detector names, by key. */
export function stuckTags(notMoving: readonly { key: string; ageMs: number }[]): Record<string, string> {
  return Object.fromEntries(notMoving.map(row => [row.key, `stuck ${formatDuration(row.ageMs / 60_000)}`]));
}

/** A merge the Map shows arriving: the item it carries. */
export interface MergeTrain { key: string; title: string; mergedAt: string }

const mergedOf = (item: Work) => item.delivery?.mergedAt ?? null;

/**
 * One refresh of the Work snapshot against the merges seen before it. The first refresh only learns
 * what had merged already; on each later one, the newest merge not seen before plays the train.
 */
export function mergeArrival(seen: ReadonlySet<string> | null, work: readonly Work[]): { seen: Set<string>; train: MergeTrain | null } {
  const merged = work.filter(item => item.stage === 'done' && mergedOf(item));
  const next = new Set(merged.map(item => item.key));
  if (!seen) return { seen: next, train: null };
  const newest = merged.filter(item => !seen.has(item.key)).sort((a, b) => Date.parse(mergedOf(b)!) - Date.parse(mergedOf(a)!))[0];
  return { seen: next, train: newest ? { key: newest.key, title: newest.title, mergedAt: mergedOf(newest)! } : null };
}

/** What the batch gate says of main, as GET /api/status carries it. */
export interface GateCheck { state?: string; red?: boolean; reason?: string | null }

/** The gate alarm while main is red, else null: it clears when the gate verifies main again. */
export function gateAlarm(check: GateCheck | null | undefined): string | null {
  if (!check?.red) return null;
  return `Main is red: ${check.reason?.trim() || 'the release check did not pass'}. Merges wait until main is verified.`;
}

/** Night on the base follows the viewer's clock: from 19:00 to 06:00. */
export const isNight = (at: Date) => at.getHours() < 6 || at.getHours() >= 19;

export const TRACE_STATIONS = ['released', 'dispatched', 'built', 'reviewed', 'merged', 'verified', 'live'] as const;
export type TraceStation = typeof TRACE_STATIONS[number];

/** The code that does a station on Mainworks's own line; a repository without it shows the station at the factory. */
const STATION_FILES: Partial<Record<TraceStation, string>> = {
  dispatched: 'src/daemon/cycle-dispatch.ts', reviewed: 'src/reviewer.ts', merged: 'src/merge-writer/executor.ts', verified: 'src/batch-gate.ts', live: 'src/deploy-watch.ts',
};

export interface TraceStep {
  station: TraceStation;
  /** Whether the item has reached it, and when, where the line records a time. */
  reached: boolean;
  at: string | null;
  /** Where the Map flies for it: a building, a district's block, the yard or the factory. */
  place: string;
  placeName: string;
}

/** What else the line records about the item: when it was released, the batch gate's merges and what is live. */
export interface TraceRecords {
  releasedAt: string | null;
  gateMerges: readonly { sha: string; item: string; reverted: boolean }[];
  live: { commit?: unknown; waiting?: unknown } | null | undefined;
}

/** The newest merged item on the line: the one Trace follows. */
export function traceItem(work: readonly Work[]): Work | null {
  return work.filter(item => item.stage === 'done' && mergedOf(item)).sort((a, b) => Date.parse(mergedOf(b)!) - Date.parse(mergedOf(a)!))[0] ?? null;
}

/**
 * The item's stations in the line's order, each with the time the line recorded and the building that
 * did it: the yard releases it, dispatch hands it to a Builder, the Builder builds at the building its
 * files belong to, the reviewer, the merge writer, the batch gate and the deploy watch do the rest.
 */
export function traceSteps(item: Work, records: TraceRecords, knowledge: Pick<Knowledge, 'components'>, town: Pick<Town, 'buildings' | 'blocks'>): TraceStep[] {
  const internals = knowledge.components.filter(component => component.kind !== 'external');
  const placeOf = (id: string | null): { place: string; placeName: string } => {
    if (id && town.buildings.some(entry => entry.id === id)) return { place: id, placeName: internals.find(component => component.id === id)!.name };
    const block = id ? town.blocks.find(entry => entry.ids.includes(id)) : undefined;
    if (block) return { place: `block:${block.district}`, placeName: internals.find(component => component.id === id)!.name };
    return { place: FACTORY_ID, placeName: 'the Mainworks line' };
  };
  const files = item.observation?.files?.length ? item.observation.files : item.plannedFiles ?? [];
  const counts = new Map<string, number>();
  for (const file of files) { const id = buildingOf(internals, file); if (id) counts.set(id, (counts.get(id) ?? 0) + 1); }
  const builtAt = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
  const head = item.candidate?.sha;
  const approval = item.observation?.reviews?.findLast(review => review.state === 'APPROVED' && (!head || review.sha === head));
  const mergeSha = item.delivery?.mergeSha;
  const gate = records.gateMerges.find(merge => merge.sha === mergeSha && merge.item === item.key);
  const waiting = typeof records.live?.commit === 'string' && Array.isArray(records.live.waiting) ? records.live.waiting as string[] : null;
  const times: Record<TraceStation, { reached: boolean; at: string | null }> = {
    released: { reached: true, at: records.releasedAt },
    dispatched: { reached: !!item.pipeline?.attempts[0], at: item.pipeline?.attempts[0]?.claimedAt ?? null },
    built: { reached: !!item.pipeline?.submittedAt, at: item.pipeline?.resubmittedAt ?? item.pipeline?.submittedAt ?? null },
    reviewed: { reached: !!approval || !item.policy.review, at: approval?.submittedAt ?? null },
    merged: { reached: !!mergedOf(item), at: mergedOf(item) },
    verified: { reached: !!gate && !gate.reverted, at: null },
    live: { reached: !!waiting && !waiting.includes(item.key), at: null },
  };
  return TRACE_STATIONS.map(station => {
    const where = station === 'released' ? { place: 'yard', placeName: 'the waiting yard' }
      : station === 'built' ? placeOf(builtAt)
      : placeOf(buildingOf(internals, STATION_FILES[station]!));
    return { station, ...times[station], ...where };
  });
}

/** One plain line for a trace step: "Step 3 of 7: GY-12 built at web/pages · 14:02". */
export function traceLine(item: Pick<Work, 'key'>, steps: readonly TraceStep[], index: number): string {
  const step = steps[index]!;
  const time = step.at ? ` · ${new Date(step.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : '';
  return `Step ${index + 1} of ${steps.length}: ${item.key} ${step.reached ? step.station : `not ${step.station} yet`} at ${step.placeName}${time}`;
}

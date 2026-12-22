import type { Knowledge } from '../../src/architecture/knowledge';
import type { Work } from '../../src/model';
import { shippedCounts } from '../../src/model/board';
import type { LineStation, MapSelection, MapZoom } from './map-town';
import type { ArchitectureProgress, ArchitectureReply } from './map';

/** Map destination hash: `#map`, `#map/lobby`, `#map/building/<id>`, `#map/district/<id>`. */
export function mapFocus(hash = typeof location !== 'undefined' ? location.hash : '#map'): { zoom: MapZoom; selection: MapSelection } {
  const rest = hash.replace(/^#map\/?/, '');
  if (!rest) return { zoom: { kind: 'campus' }, selection: null };
  if (rest === 'lobby') return { zoom: { kind: 'campus' }, selection: { kind: 'factory' } };
  const cut = rest.indexOf('/');
  const kind = cut < 0 ? rest : rest.slice(0, cut);
  const id = cut < 0 ? '' : decodeURIComponent(rest.slice(cut + 1));
  if (kind === 'building' && id) return { zoom: { kind: 'campus' }, selection: { kind: 'building', id } };
  if (kind === 'district' && id) return { zoom: { kind: 'district', id }, selection: null };
  return { zoom: { kind: 'campus' }, selection: null };
}

export function mapHash(zoom: MapZoom, selection: MapSelection): string {
  if (selection?.kind === 'factory') return '#map/lobby';
  if (selection?.kind === 'building') return `#map/building/${encodeURIComponent(selection.id)}`;
  if (zoom.kind === 'district') return `#map/district/${encodeURIComponent(zoom.id)}`;
  return '#map';
}

/** Which knowledge base building a work item lands on, else the lobby (factory). */
export function buildingForItem(item: Work, knowledge: Knowledge | null): string | null {
  if (!knowledge) return null;
  const paths = [...(item.observation?.files ?? []), ...(item.plannedFiles ?? [])];
  if (!paths.length) return null;
  const internals = knowledge.components.filter(component => component.kind !== 'external');
  let best: { id: string; score: number } | null = null;
  for (const component of internals) {
    const score = paths.filter(path => component.modules.includes(path) || (component.rule !== 'root-modules' && component.paths.some(root => path.startsWith(`${root}/`)))).length;
    if (score && (!best || score > best.score)) best = { id: component.id, score };
  }
  return best?.id ?? null;
}

/** The line's stations, and GY-5459 the items held behind a reverted dependency: off the line at no station until that merge lands again. */
export type LineCounts = Record<LineStation, Work[]> & { held: Work[] };
export const noHolds: ReadonlyMap<string, string> = new Map();

/**
 * Items at each factory station, from the Work page's snapshot: open stages by stage; merged items
 * waiting to go live sit at Gate, and the week's merges the live commit carries are Live. GY-5459:
 * an item the board holds behind a reverted dependency (`held`, by item id) counts as held, at no station.
 */
export function lineCounts(work: Work[], live: { commit?: unknown; waiting?: unknown } | null | undefined, now: number, held: ReadonlyMap<string, string> = noHolds): LineCounts {
  const { shipped, waiting } = shippedCounts(work, live, now);
  const at = (...stages: Work['stage'][]) => work.filter(item => stages.includes(item.stage) && !held.has(item.id));
  return { Ready: at('ready'), Build: at('build'), Review: at('review'), Merge: at('test', 'acceptance', 'merge'), Gate: waiting, Live: shipped, held: work.filter(item => held.has(item.id)) };
}

export function shortRev(sha: string) {
  return sha.slice(0, 12);
}

/** Plain-word header line for what the map shows and whether an update is pending; revision ids live under Details. */
export function mapHeaderLabel(reply: Pick<ArchitectureReply, 'shown' | 'pending' | 'rolledBackFrom'> & { served?: string | null; knowledge?: Knowledge | null; progress?: ArchitectureProgress | null }): string {
  if (!reply.shown) return reply.progress ? mapProgressLabel(reply.progress) : '';
  const state = reply.progress
    ? mapProgressLabel(reply.progress)
    : reply.pending
      ? 'Update pending · showing previous revision'
      : reply.rolledBackFrom
        ? 'Rolled back · showing earlier revision'
        : reply.served
          ? 'Live revision'
          : 'Main branch';
  if (!reply.knowledge) return state;
  const internals = reply.knowledge.components.filter(component => component.kind !== 'external');
  const districts = new Set(internals.map(component => component.district)).size;
  return `${state} · ${districts} district${districts === 1 ? '' : 's'} · ${internals.length} building${internals.length === 1 ? '' : 's'}`;
}

const MAX_READ_ERROR_DETAIL = 240;
/** Plain build-progress line while the loop is reading the repository across passes. */
export function mapProgressLabel(progress: ArchitectureProgress): string {
  if (progress.blobs <= 0) return 'Building map…';
  const pct = Math.min(100, Math.round((progress.read / progress.blobs) * 100));
  return `Building map · ${progress.read} of ${progress.blobs} files (${pct}%)`;
}

/** Plain next-retry line for a failed knowledge build. */
export function mapRetryLabel(nextRetryAt: string | null | undefined, now = Date.now()): string {
  if (!nextRetryAt) return 'Retries on the next loop pass.';
  const target = Date.parse(nextRetryAt);
  if (!Number.isFinite(target)) return 'Retries on the next loop pass.';
  const utc = new Date(target).toISOString().slice(11, 19);
  const seconds = Math.max(0, Math.round((target - now) / 1000));
  if (seconds > 0 && seconds < 3600) return `Next retry in ${seconds}s (${utc} UTC).`;
  return `Next retry at ${utc} UTC.`;
}

/** Plain empty-state explanation when no knowledge base exists for the repository yet. */
export function mapEmptyMessage(reply: Pick<ArchitectureReply, 'emptyReason' | 'readError'>): string {
  if (reply.readError) return 'Could not read the main branch — check that main exists and the loop can fetch it.';
  if (reply.emptyReason) return reply.emptyReason;
  return 'The map appears here once the main branch has been read.';
}

/** Shortened raw read error for the collapsed Details disclosure, or null when none. */
export function mapReadErrorDetail(reply: Pick<ArchitectureReply, 'readError'>): string | null {
  const raw = reply.readError?.trim();
  if (!raw) return null;
  return raw.length > MAX_READ_ERROR_DETAIL ? `${raw.slice(0, MAX_READ_ERROR_DETAIL - 1)}…` : raw;
}

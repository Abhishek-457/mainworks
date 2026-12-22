import type { Work } from '../model.js';
import { inFlight } from '../model/coordination.js';
import { sessionView } from '../model/session-state.js';
import type { ArchitectureDocument, Component } from './extract.js';

/**
 * Who is changing which component (GY-4979): the agents working on in-flight items, each drawn at the
 * buildings its item's files fall in. Read from what the control plane already holds: the lease and
 * its assignment (the Builder), the live review and proof sessions (Reviewer, Producer), and the files
 * — the observed head's, else the paths the loop read from its worktree (GY-4976), else the planned
 * ones — mapped to components by longest root. Figures sit on
 * top of the map; they never move a building.
 */
export interface Building { id: string; name: string; paths: string[]; modules: number }
export type Role = 'Builder' | 'Reviewer' | 'Producer';
export interface Figure {
  key: string; title: string; role: Role; name: string;
  /** The account that held the item before this one, after a hand-off. */
  previous: string | null;
  /** The largest building the item touches, where the figure stands. */
  at: string;
  /** Every building it touches, the figure's first, with how many of its files each holds. */
  counts: { building: string; files: number }[];
  /** Its files another figure's item also touches. */
  contested: string[];
  source: 'observed' | 'worktree' | 'planned';
}
export interface LobbyEntry { key: string; title: string; role: Role; name: string; reason: string }
export interface Changed { key: string; title: string; buildings: string[] }
export interface Overlays { revision: string; buildings: Building[]; figures: Figure[]; lobby: LobbyEntry[]; changed: Changed[] }

/** The roots a component holds files under; a root-modules component holds only the files directly in its directory. */
function rootLength(component: Pick<Component, 'paths' | 'rule'>, file: string) {
  let best = -1;
  for (const root of component.paths) {
    const holds = component.rule === 'root-modules'
      ? (root === '.' ? !file.includes('/') : file.startsWith(`${root}/`) && !file.slice(root.length + 1).includes('/'))
      : file === root || file.startsWith(`${root}/`);
    if (holds) best = Math.max(best, root === '.' ? 0 : root.length);
  }
  return best;
}

/** The building a file lies in: the component with the longest root holding it, or null. */
export function buildingOf(buildings: readonly Pick<Component, 'id' | 'paths' | 'rule'>[], file: string): string | null {
  let best: { id: string; length: number } | null = null;
  for (const component of buildings) {
    const length = rootLength(component, file);
    if (length >= 0 && (!best || length > best.length)) best = { id: component.id, length };
  }
  return best?.id ?? null;
}

const itemFiles = (work: Pick<Work, 'observation' | 'plannedFiles'>, worktree?: readonly string[]) =>
  work.observation?.files?.length ? { files: work.observation.files, source: 'observed' as const }
    : worktree?.length ? { files: worktree, source: 'worktree' as const }
    : work.plannedFiles?.length ? { files: work.plannedFiles, source: 'planned' as const } : null;

export function architectureOverlays(input: {
  document: Pick<ArchitectureDocument, 'revision' | 'components'>;
  work: readonly Work[];
  /** Merged items the served revision does not contain yet, with their files. */
  merged: readonly Pick<Work, 'key' | 'title' | 'observation' | 'plannedFiles'>[];
  /** An account's display name, by principal id. */
  nameOf: (principal: string) => string;
  /** The paths the loop last read from the item's worktree, and why it has none (GY-4976), by item id. */
  worktree?: (id: string) => { paths: readonly string[]; lobby: string | null } | undefined;
  now: Date;
}): Overlays {
  const { document, nameOf, now } = input;
  const components = document.components.filter(component => component.kind !== 'external');
  const buildings = components.map(component => ({ id: component.id, name: component.name, paths: component.paths, modules: component.size.modules }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const size = new Map(buildings.map(building => [building.id, building.modules]));
  const touched = (files: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const file of files) { const id = buildingOf(components, file); if (id) counts.set(id, (counts.get(id) ?? 0) + 1); }
    return [...counts].map(([building, count]) => ({ building, files: count }))
      .sort((a, b) => size.get(b.building)! - size.get(a.building)! || b.files - a.files || a.building.localeCompare(b.building));
  };

  const working = input.work.filter(work => inFlight(work, now.getTime())).map(work => {
    const people: { role: Role; name: string; previous: string | null }[] = [];
    if (work.lease && Date.parse(work.lease.expiresAt) > now.getTime()) {
      const identity = work.lastAssignment?.owner === work.lease.owner && work.lastAssignment.epoch === work.lease.epoch ? work.lastAssignment : null;
      const before = work.previousAssignment;
      people.push({ role: 'Builder', name: identity?.displayName ?? nameOf(work.lease.owner), previous: before && before.owner !== work.lease.owner ? before.displayName ?? nameOf(before.owner) : null });
    }
    for (const handle of work.sessions ?? [])
      if ((handle.kind === 'review' || handle.kind === 'proof') && sessionView(handle, now).live)
        people.push({ role: handle.kind === 'review' ? 'Reviewer' : 'Producer', name: nameOf(handle.principal), previous: null });
    return { work, people, files: itemFiles(work, input.worktree?.(work.id)?.paths) };
  }).filter(entry => entry.people.length);

  const holders = new Map<string, Set<string>>();
  for (const { work, files } of working) for (const file of files?.files ?? []) holders.set(file, (holders.get(file) ?? new Set()).add(work.key));

  const figures: Figure[] = [], lobby: LobbyEntry[] = [];
  for (const { work, people, files } of working) {
    const counts = files ? touched(files.files) : [];
    const reason = !files ? input.worktree?.(work.id)?.lobby ?? 'No observed or planned files yet' : !counts.length ? `Its ${files.files.length === 1 ? 'file lies' : `${files.files.length} files lie`} outside every component` : null;
    for (const person of people) {
      if (reason) { lobby.push({ key: work.key, title: work.title, role: person.role, name: person.name, reason }); continue; }
      figures.push({ key: work.key, title: work.title, ...person, at: counts[0].building, counts,
        contested: files!.files.filter(file => holders.get(file)!.size > 1), source: files!.source });
    }
  }
  const changed = input.merged.map(work => ({ key: work.key, title: work.title, buildings: touched(itemFiles(work)?.files ?? []).map(entry => entry.building) }))
    .filter(entry => entry.buildings.length);
  return { revision: document.revision, buildings, figures, lobby, changed };
}

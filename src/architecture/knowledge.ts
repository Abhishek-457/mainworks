import type { ArchitectureDocument, Component, Edge, Evidence } from './extract.js';
import { districtOf } from './layout.js';
import { buildingOf } from './overlays.js';
import { evidenceFingerprint, isOpen, sameKey, type AskView, type Ruling } from './rulings.js';
import { staleBriefLabel, type BriefStatus, type ComponentBrief } from './briefs.js';

/**
 * GY-5109, GY-5111: the knowledge base at one revision — the one read the Map and the agents share.
 * It is the revision's architecture document (its components and their links with file:line evidence)
 * joined with investigator-written component briefs and rulings on inferred links. Nothing is stored
 * here: `knowledgeAt` joins what the control plane already holds. Server-side only (rulings hash
 * evidence with node:crypto): the dashboard imports this file's types alone.
 */

/** A link as the knowledge base states it: observed, inferred, or confirmed by a ruling. A link a ruling denied sits under `ruled_out`. */
export interface RuledEdge extends Omit<Edge, 'confidence'> {
  confidence: Edge['confidence'] | 'confirmed';
  /** The standing ruling on a confirmed link. */
  ruling?: Ruling;
  /** The open ask on a link that is still inferred. */
  ask?: AskView;
}

export interface KnowledgeComponent extends Component {
  /** The district the building stands in, as the layout groups it: its top-level directory, `root`, or `external` for a third-party package. */
  district: string;
  /** What the building does, in one line: the brief's purpose when present, else the document's responsibility. */
  purpose: string;
  /** Responsibilities from the investigator brief, when present. */
  responsibilities?: string[];
  /** Gotchas from the investigator brief, when present. */
  gotchas?: string[];
  /** Metadata for the attached investigator brief, including staleness when the component's fingerprint moved. */
  brief?: BriefStatus;
}

export interface Knowledge extends Omit<ArchitectureDocument, 'schema' | 'components' | 'edges'> {
  schema: 'mainworks.knowledge/1';
  components: KnowledgeComponent[];
  edges: RuledEdge[];
  /** The inferred links an investigation denied, each with the ruling that denied it. */
  ruled_out: (Edge & { ruling: Ruling })[];
}

function selectBrief(component: Component, briefs: readonly ComponentBrief[]): { brief: ComponentBrief; stale: boolean } | null {
  const exact = component.fingerprint
    ? briefs.find(entry => entry.component_id === component.id && entry.fingerprint === component.fingerprint)
    : undefined;
  if (exact) return { brief: exact, stale: false };
  const candidates = briefs
    .filter(entry => entry.component_id === component.id)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return candidates[0] ? { brief: candidates[0], stale: true } : null;
}

/** The knowledge base of a revision: the document's components in their districts with briefs attached, and its links with the standing rulings applied. */
export function knowledgeAt(
  document: ArchitectureDocument,
  rulings: readonly Ruling[],
  asks: readonly AskView[],
  briefs: readonly ComponentBrief[] = [],
  mergesBehind?: ReadonlyMap<string, number>,
): Knowledge {
  const ruled_out: Knowledge['ruled_out'] = [];
  const edges = document.edges.flatMap((edge): RuledEdge[] => {
    const key = { from: edge.from, to: edge.to, kind: edge.kind, fingerprint: evidenceFingerprint(edge.evidence) };
    const ruling = edge.confidence === 'inferred' ? rulings.find(entry => sameKey(entry, key)) : undefined;
    if (ruling?.ruling === 'denied') { ruled_out.push({ ...edge, ruling }); return []; }
    if (ruling?.ruling === 'confirmed') return [{ ...edge, confidence: 'confirmed', ruling }];
    const ask = edge.confidence === 'inferred' ? asks.find(entry => entry.subject !== 'component' && isOpen(entry) && sameKey(entry, key)) : undefined;
    return [ask ? { ...edge, ask } : { ...edge }];
  });
  return {
    ...document, schema: 'mainworks.knowledge/1', edges, ruled_out,
    components: document.components.map(component => {
      const base: KnowledgeComponent = {
        ...component,
        district: component.district ?? districtOf(component),
        keyFiles: component.keyFiles ?? [],
        fingerprint: component.fingerprint ?? '',
        recent: component.recent ?? [],
        purpose: component.responsibility.text,
      };
      const matched = selectBrief(component, briefs);
      if (!matched) return base;
      const { brief, stale } = matched;
      const behind = stale
        ? (brief.revision === document.revision ? 0 : (mergesBehind?.get(brief.revision) ?? null))
        : 0;
      return {
        ...base,
        name: brief.name,
        purpose: brief.purpose,
        responsibilities: brief.responsibilities,
        gotchas: brief.gotchas,
        brief: {
          revision: brief.revision,
          fingerprint: brief.fingerprint,
          stale,
          merges_behind: behind,
          label: stale ? staleBriefLabel(brief.revision, behind) : null,
          evidence: brief.evidence,
          at: brief.at,
        },
      };
    }),
  };
}

// ---- Slices of the knowledge base for agents (GY-5113) --------------------------------------------------
// `mainworks map PATH|NAME` and the Lead's worker prompt read the same knowledge base the Map shows.

/** A link as a component's card states it: the other component, the link's kind, and where it is observed. */
export interface KnowledgeCardEdge {
  componentId: string;
  componentName: string;
  kind: RuledEdge['kind'];
  confidence: RuledEdge['confidence'];
  table?: string;
  evidence: Evidence[];
}

/** One component's slice of `knowledgeAt`: the component as the Map draws it, with its links either way round. */
export interface KnowledgeCard {
  revision: string;
  component: KnowledgeComponent;
  /** The links leaving the component. */
  dependsOn: KnowledgeCardEdge[];
  /** The links reaching it: what uses it. */
  usedBy: KnowledgeCardEdge[];
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const normalizePath = (value: string) => value.trim().replace(/^\.\//, '').replace(/\/+$/, '');
const internalComponents = (knowledge: Pick<Knowledge, 'components'>) => knowledge.components.filter(component => component.kind !== 'external');

/** The component a `map` argument names: its id, its name, one of its roots, or a path under one of them; null when none does. */
export function findKnowledgeComponent(knowledge: Pick<Knowledge, 'components'>, query: string): KnowledgeComponent | null {
  const raw = query.trim();
  if (!raw) return null;
  const byId = knowledge.components.find(component => component.id === raw);
  if (byId) return byId;
  const byName = knowledge.components.find(component => component.name.toLowerCase() === raw.toLowerCase());
  if (byName) return byName;
  const path = normalizePath(raw);
  const internal = internalComponents(knowledge);
  const byRoot = internal.find(component => component.paths.some(root => normalizePath(root) === path));
  if (byRoot) return byRoot;
  const building = buildingOf(internal, path);
  return internal.find(component => component.id === building) ?? null;
}

/** One component's card: the component with every link leaving it and every link reaching it. */
export function knowledgeCard(knowledge: Knowledge, component: KnowledgeComponent): KnowledgeCard {
  const nameOf = (id: string) => knowledge.components.find(entry => entry.id === id)?.name ?? id;
  const entry = (edge: RuledEdge, componentId: string): KnowledgeCardEdge => ({
    componentId, componentName: nameOf(componentId), kind: edge.kind, confidence: edge.confidence,
    ...(edge.table ? { table: edge.table } : {}), evidence: edge.evidence,
  });
  return {
    revision: knowledge.revision, component,
    dependsOn: knowledge.edges.filter(edge => edge.from === component.id).map(edge => entry(edge, edge.to)),
    usedBy: knowledge.edges.filter(edge => edge.to === component.id).map(edge => entry(edge, edge.from)),
  };
}

/** `mainworks map PATH|NAME` output: what the Map's building panel shows, as plain text. */
export function formatKnowledgeCard({ revision, component, dependsOn, usedBy }: KnowledgeCard): string {
  const lines = [
    `${component.name} (${[component.kind, component.district, `${component.size.modules} modules`, `${component.size.lines} lines`].join(', ')}) at ${revision.slice(0, 12)}`,
    `Purpose: ${oneLine(component.purpose)}`,
  ];
  const list = (heading: string, items: readonly string[]) => {
    if (!items.length) return;
    lines.push(`${heading}:`);
    for (const item of items.slice(0, 5)) lines.push(`  - ${oneLine(item)}`);
  };
  list('Responsibilities', component.responsibilities ?? []);
  list('Gotchas', component.gotchas ?? []);
  list('Source', component.modules.length ? component.modules : component.paths);
  // The Map shows each link's first evidence line; the count names how many more sites the link has.
  const link = (arrow: '->' | '<-', { componentName, kind, table, evidence }: KnowledgeCardEdge) =>
    `  ${arrow} ${componentName} · ${kind}${table ? ` (${table})` : ''} — ${evidence[0] ? `${evidence[0].path}:${evidence[0].line}` : 'no evidence'}${evidence.length > 1 ? ` (+${evidence.length - 1} more)` : ''}`;
  lines.push(`Depends on (${dependsOn.length}):`, ...dependsOn.map(edge => link('->', edge)));
  lines.push(`Used by (${usedBy.length}):`, ...usedBy.map(edge => link('<-', edge)));
  return `${lines.join('\n')}\n`;
}

/** One line per internal component, in district then name order: the digest `mainworks map` prints and `ask` prepends. */
export function knowledgeDigest(knowledge: Pick<Knowledge, 'components'>): string {
  return internalComponents(knowledge)
    .slice()
    .sort((a, b) => a.district.localeCompare(b.district) || a.name.localeCompare(b.name))
    .map(component => {
      const root = component.paths[0];
      const where = root && root !== component.name ? ` (${root})` : '';
      return `${component.name}${where}: ${oneLine(component.purpose)}`;
    })
    .join('\n');
}

/** The purpose line of each component the planned files lie in, once each; empty when none is known. */
export function plannedComponentsDigest(
  knowledge: { components: readonly Pick<KnowledgeComponent, 'id' | 'name' | 'kind' | 'paths' | 'rule' | 'purpose'>[] } | null | undefined,
  plannedFiles: readonly string[] | null | undefined,
): string {
  const internal = knowledge ? knowledge.components.filter(component => component.kind !== 'external') : [];
  const planned = new Set<string>();
  for (const file of plannedFiles ?? []) {
    const id = buildingOf(internal, normalizePath(file));
    if (id) planned.add(id);
  }
  const lines = internal.filter(component => planned.has(component.id)).map(component => `${component.name}: ${oneLine(component.purpose)}`);
  if (!lines.length) return '';
  const list = lines.join('; ');
  return `Planned components: ${list}${/[.!?]$/.test(list) ? '' : '.'} `;
}

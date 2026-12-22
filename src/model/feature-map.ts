/**
 * GY-5392: the living Feature Map — product pillars, their features, each feature's capabilities and
 * recent changes — derived deterministically from goals, delivered work, onboarding features and E2E
 * proofs (feature-map/extract.ts). Every list and every text has a budget so the map stays one glance.
 */
export const featureMapSchema = 'mainworks.feature-map/1';
export const featureMapLimits = { pillars: 8, features: 60, capabilities: 5, recentChanges: 3, summary: 90, label: 50 } as const;

/** `live`: delivered with nothing open; `building`: an item is released or in flight; `planned`: only backlog. */
export type FeatureStatus = 'live' | 'building' | 'planned';
/** One delivered (or, for an application feature, declared) thing the feature does; `e2e` names the case that proves it. */
export interface FeatureCapability { label: string; key: string | null; e2e: string | null }
export interface FeatureChange { key: string; title: string; at: string }
export interface Feature {
  /** The goal's name, or a declared application feature's own name, within the label budget. */
  name: string;
  /** Where work filed for this feature goes — the `goal` a new item is created with: the goal's whole name, or a declared application feature's own name. */
  goal: string;
  summary: string; status: FeatureStatus; updatedAt: string | null; capabilities: FeatureCapability[]; recentChanges: FeatureChange[]
}
export interface Pillar { name: string; features: Feature[] }
export interface FeatureMapDocument {
  schema: typeof featureMapSchema; generatedAt: string; pillars: Pillar[];
  /** Features the budget left out, so the map never claims to be whole when it is not. */
  omittedFeatures: number;
}

/** `text` on one line within `max` characters, cut at a word where one is near, ending in `…` when cut. */
export function concise(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1), space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/, '')}…`;
}

import type { Work } from '../model/work.js';
import { goalName } from '../model/project-memory.js';
import { concise, featureMapLimits as limit, featureMapSchema, type Feature, type FeatureMapDocument } from '../model/feature-map.js';

/** The fields of a work item (whole, or the settled summary `store.fleet()` serves) the map reads. */
export type MapWork = Pick<Work, 'key' | 'title' | 'stage' | 'createdAt' | 'updatedAt' | 'criteria'>
  & Partial<Pick<Work, 'goal' | 'why' | 'summary' | 'slice' | 'ready' | 'closure' | 'delivery'>>;
/** A feature the repository declares in its configuration's `featureMap` (app-feature-check.ts). */
export interface AppFeature { name: string; url?: string; command?: string }

const pillarNames = { product: 'Product', infrastructure: 'Infrastructure', 'docs-experience': 'Docs and experience' } as const;
/** The case that reaches every declared application feature (app-feature-check.ts `featureMapCaseId`). */
const appCase = 'mainworks-feature-map';
const number = (key: string) => Number(/\d+$/.exec(key)?.[0] ?? 0);
/** `Feature Map 2/3: Draw the map` is a capability called `Draw the map`. */
const capabilityName = (title: string) => title.replace(/^[^:]*\b\d+\s*\/\s*\d+\s*:\s*/, '');
const deliveredAt = (work: MapWork) => work.delivery?.mergedAt ?? work.updatedAt;

/**
 * The bounded pillar → feature → capability tree. A goal is a feature, its pillar the slice most of
 * its items belong to; its capabilities and recent changes are its delivered items, newest first.
 * Closed items count for nothing. Declared application features form the Application pillar and
 * stay within the feature budget; the newest goal features fill the rest, and the largest pillars
 * the pillar budget.
 */
export function extractFeatureMap(input: { work: readonly MapWork[]; appFeatures: readonly AppFeature[]; now: Date }): FeatureMapDocument {
  const goals = new Map<string, MapWork[]>();
  for (const work of input.work) {
    if (!work.goal?.trim() || work.closure) continue;
    const name = goalName(work.goal);
    goals.set(name, [...goals.get(name) ?? [], work]);
  }
  const features: { pillar: string; feature: Feature }[] = [];
  for (const [name, items] of goals) {
    const delivered = items.filter(work => work.stage === 'done').sort((a, b) => deliveredAt(b).localeCompare(deliveredAt(a)) || number(b.key) - number(a.key));
    const open = items.filter(work => work.stage !== 'done');
    const first = [...items].sort((a, b) => number(a.key) - number(b.key))[0]!;
    const slices = new Map<string, number>();
    for (const work of items) slices.set(work.slice ?? 'product', (slices.get(work.slice ?? 'product') ?? 0) + 1);
    const slice = [...slices].sort((a, b) => b[1] - a[1])[0]![0] as keyof typeof pillarNames;
    features.push({ pillar: pillarNames[slice], feature: {
      name: concise(name, limit.label), goal: name,
      summary: concise(first.why ?? first.summary ?? first.title, limit.summary),
      status: open.some(work => work.ready || work.stage !== 'backlog') ? 'building' : delivered.length ? 'live' : 'planned',
      updatedAt: [...delivered.map(deliveredAt), ...open.map(work => work.updatedAt)].sort().at(-1) ?? null,
      capabilities: delivered.slice(0, limit.capabilities).map(work => ({
        label: concise(capabilityName(work.title), limit.label), key: work.key,
        e2e: work.criteria.flatMap(criterion => criterion.proofs).find(proof => proof.startsWith('e2e:'))?.slice(4) ?? null,
      })),
      recentChanges: delivered.slice(0, limit.recentChanges).map(work => ({ key: work.key, title: concise(work.title, limit.summary), at: deliveredAt(work) })),
    } });
  }
  features.sort((a, b) => (b.feature.updatedAt ?? '').localeCompare(a.feature.updatedAt ?? '') || a.feature.name.localeCompare(b.feature.name));
  const appEntries: { pillar: string; feature: Feature }[] = input.appFeatures.map(app => {
    const reach = app.url ?? app.command ?? '';
    return { pillar: 'Application', feature: {
      name: concise(app.name, limit.label), goal: app.name, summary: concise(reach, limit.summary), status: 'live', updatedAt: null,
      capabilities: [{ label: concise(reach, limit.label), key: null, e2e: appCase }], recentChanges: [],
    } };
  });
  const ordered = [...appEntries, ...features];
  const pillars = new Map<string, Feature[]>();
  for (const { pillar, feature } of ordered.slice(0, limit.features)) pillars.set(pillar, [...pillars.get(pillar) ?? [], feature]);
  const kept = [...pillars].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).slice(0, limit.pillars);
  const shown = kept.reduce((sum, [, list]) => sum + list.length, 0);
  return {
    schema: featureMapSchema, generatedAt: input.now.toISOString(),
    pillars: kept.map(([name, list]) => ({ name, features: list })),
    omittedFeatures: ordered.length - shown,
  };
}

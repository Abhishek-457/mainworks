import type { ReactNode } from 'react';
import type { Work } from '../../src/model';
import type { Dashboard } from './dashboard';
import HomePage from './home';
import WorkPage, { workFilters, type WorkFilter } from './work';
import WorkDetails from './work-details';
import HumanRequestsPage from './human-requests';
import MasterPage from './master';
import DeliveryPage from './delivery';
import GoalsPage from './goals';
import SettingsPage, { settingRows } from './settings';
import MapPage from './map';
import FeatureMapPage from './feature-map';
import { requestedView } from '../../src/model/setup-checklist';
import { PageHeader } from '../components/page-layout';

/**
 * The seven destinations (GY-4953 + GY-4978 Map): Overview, Work, Goals, Delivery, Map, Lead,
 * Settings. Every existing page lives under one of them; old hash routes redirect to their new place.
 */
export const sections = [
  { id: 'overview', label: 'Overview' },
  { id: 'work', label: 'Work' },
  { id: 'milestones', label: 'Milestones' },
  { id: 'delivery', label: 'Delivery' },
  { id: 'map', label: 'Map' },
  { id: 'lead', label: 'Lead' },
  { id: 'settings', label: 'Settings' },
] as const;
export type Section = typeof sections[number]['id'];

/** Old hash routes that redirect to a canonical view id. */
export const oldRouteRedirects: Record<string, string> = {
  master: 'lead',
  start: 'home',
  overview: 'home',
  delivery: 'releases',
  goals: 'milestones',
};

/**
 * One page. The top bar, the section sub-tabs and the main pane are generated from this list.
 */
export interface View {
  id: string; icon: string; label: string;
  /** The destination it lives under. */
  section?: Section;
  adminOnly?: boolean;
  /** Reached from an inline strip rather than the section's tab bar. */
  inlineOnly?: boolean;
  /** Hides the page for some sessions, or while nothing is configured for it. */
  visible?(dashboard: Dashboard): boolean;
  render(dashboard: Dashboard): ReactNode;
}

const role = (dashboard: Dashboard) => dashboard.status?.actor?.role;
// A feature is hidden only once a read has shown it has nothing configured; an unknown or
// failed read keeps it visible so an outage never hides a page.
const configured = (value: boolean | null | undefined) => value !== false;

export const views: readonly View[] = [
  { id: 'home', icon: '⌂', label: 'Overview', section: 'overview', render: dashboard => <HomePage {...dashboard}/> },
  { id: 'work', icon: '▥', label: 'Work', section: 'work', render: dashboard => <WorkPage {...dashboard}/> },
  { id: 'needs-you', icon: '☝', label: 'Needs you', section: 'work', inlineOnly: true, render: dashboard => <HumanRequestsPage {...dashboard}/> },
  { id: 'milestones', icon: '◎', label: 'Milestones', section: 'milestones', render: dashboard => <GoalsPage {...dashboard}/> },
  { id: 'releases', icon: '⇈', label: 'Releases', section: 'delivery', render: dashboard => <DeliveryPage {...dashboard}/> },
  { id: 'tests', icon: '⚗', label: 'Tests', section: 'delivery', visible: dashboard => role(dashboard) !== 'operator-agent', render: dashboard => <DeliveryPage {...dashboard}/> },
  { id: 'scenarios', icon: '✓', label: 'Test cases', section: 'delivery', visible: dashboard => role(dashboard) === 'admin' || configured(dashboard.features.scenarios), render: dashboard => <DeliveryPage {...dashboard}/> },
  // GY-4978: Map — seventh destination, same role reach as Delivery (always in the shell nav).
  { id: 'map', icon: '▣', label: 'Map', section: 'map', render: dashboard => <MapPage {...dashboard}/> },
  // GY-5393: the Feature Map — what the product does, by pillar — is the Map destination's second tab.
  { id: 'features', icon: '▤', label: 'Features', section: 'map', render: dashboard => <FeatureMapPage {...dashboard}/> },
  { id: 'lead', icon: '▶', label: 'Lead', section: 'lead', render: dashboard => <MasterPage {...dashboard}/> },
  // GY-4958: the old Product page is the Lead's Product tab; #product opens it there.
  { id: 'product', icon: '◎', label: 'Product', section: 'lead', inlineOnly: true, render: dashboard => <MasterPage {...dashboard}/> },
  // GY-4959: Settings is one page with five tabs; each old Settings page's route opens its row there.
  { id: 'settings', icon: '⛭', label: 'Settings', section: 'settings', render: dashboard => <SettingsPage {...dashboard}/> },
  ...settingRows.map(row => ({ id: row.id, icon: '⛭', label: row.label, section: 'settings' as const, inlineOnly: true, render: (dashboard: Dashboard) => <SettingsPage {...dashboard}/> })),
];

/** Every valid route id, including old hash aliases that redirect to their new place. */
export const allRouteIds: readonly string[] = [...views.map(page => page.id), ...Object.keys(oldRouteRedirects)];

/** Resolve an old or place route id to a concrete view id. */
export function resolveViewId(id: string): string {
  const mapped = oldRouteRedirects[id] ?? id;
  return views.some(view => view.id === mapped) ? mapped : 'work';
}

/** The pages this session may open, in registry order. */
export const visibleViews = (dashboard: Dashboard) => views.filter(view => (!view.adminOnly || role(dashboard) === 'admin') && (!view.visible || view.visible(dashboard)));

/** The first visible view of a destination. */
export function firstViewOfSection(dashboard: Dashboard, section: Section): View {
  return visibleViews(dashboard).find(page => page.section === section && !page.inlineOnly)
    ?? views.find(page => page.section === section)
    ?? views[1];
}


/** The page for a view id; old aliases resolve to their new place, unknown ids fall back to work. */
export const viewFor = (id: string) => views.find(view => view.id === (oldRouteRedirects[id] ?? id)) ?? views.find(view => view.id === 'work')!;

/**
 * The active page inside `<main>`: an open item replaces the page it was opened from at once,
 * including while its full document is still loading (GY-5158), so the old page's forms never
 * absorb input and lose it when the item arrives.
 */
/**
 * GY-5423: the page opens on the first snapshot, before the first status answers. Overview, Work and Milestones read
 * true without it; every other page (and an opened item) states facts only the status knows, such as who is
 * signed in, what is live or which settings apply, so until it answers it shows its heading and 'Loading…'.
 * GY-5631: the Map reads without it too: its base is the knowledge base's, and /api/status is the slow read on a
 * loaded plane, so waiting for it held the 3D scene back past a test's own wait.
 * GY-5706: an opened item reads without it unless it is done, whose shipped and live facts are the status's; an
 * open item's page draws as soon as its document answers, and its request cards wait for the signed-in actor.
 */
const readsWithoutStatus = new Set(['home', 'work', 'milestones', 'map']);

export function MainPage({ dashboard, item }: { dashboard: Dashboard; item: Work | undefined }) {
  if (!dashboard.status && (dashboard.selected ? item?.stage === 'done' : !readsWithoutStatus.has(viewFor(dashboard.view).id))) {
    return <div aria-busy="true"><PageHeader title={dashboard.selected ? item?.title ?? 'Item' : viewFor(dashboard.view).label} fact="Loading…"/></div>;
  }
  if (dashboard.selected) {
    return item
      ? <WorkDetails key={item.id} {...dashboard} item={item}/>
      : <article className="item-page" aria-busy="true"><button type="button" className="text-button back" onClick={() => dashboard.setSelected(null)}>← Back</button><p className="muted">Loading…</p></article>;
  }
  return viewFor(dashboard.view).render(dashboard);
}

/** GY-3600: the removed Now and Shipped pages' routes open Work with the matching filter. */
export const redirects: Readonly<Record<string, WorkFilter>> = { now: 'in-flight', shipped: 'shipped-today' };
const hashParams = (hash: string) => {
  const index = hash.indexOf('?');
  return new URLSearchParams(index >= 0 ? hash.slice(index + 1) : '');
};
/** The page and Work filter an address asks for: `#page`, with the filter in the hash (`#work?filter=`) or query (`?filter=`); old aliases resolve to their new place. */
export function route(hash: string, search: string): { view: string | null; filter: WorkFilter | null } {
  const asked = requestedView(hash, [...allRouteIds, ...Object.keys(redirects)]).view;
  if (asked && redirects[asked]) return { view: 'work', filter: redirects[asked] };
  const page = asked ? oldRouteRedirects[asked] ?? asked : null;
  const filter = hashParams(hash).get('filter') ?? new URLSearchParams(search).get('filter');
  return { view: page, filter: page === 'work' && workFilters.includes(filter as WorkFilter) ? filter as WorkFilter : null };
}
/** GY-5361: active Work milestone/goal filter encoded in the URL hash (`#work?goal=`) or query. */
export function workGoalFromUrl(hash: string, search: string): string | null {
  if (route(hash, search).view !== 'work') return null;
  const goal = (hashParams(hash).get('goal') ?? new URLSearchParams(search).get('goal') ?? '').trim();
  return goal || null;
}
/** GY-5361: build the Work URL carrying status filter and milestone/goal filter in the hash (and `?filter=` in search). */
export function workUrl(pathname: string, search: string, filter: WorkFilter | null, goal: string | null): string {
  const query = new URLSearchParams(search);
  if (filter) query.set('filter', filter); else query.delete('filter');
  const params = new URLSearchParams();
  if (filter) params.set('filter', filter);
  if (goal) params.set('goal', goal);
  return `${pathname}${query.size ? `?${query}` : ''}#work${params.size ? `?${params}` : ''}`;
}

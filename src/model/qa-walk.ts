// Concern: GY-5267 — the QA walk. After deploys that changed web/, the goal review's browser walk
// (scripts/goal-review-pages.mjs --explore) opens the changed pages of the live dashboard read-only, at
// most once an hour. GY-5483: a defect whose cause is shared across pages (a slow read behind several
// loading lines, a session the dashboard will not verify) is filed once under its symptom, listing
// every page and screenshot; a defect whose cause is the page's own code is filed per page under
// (route, symptom). A finding whose key matches an open item adds its page to that item instead.
import type { Work } from './work.js';
import { isDelivered } from './closure.js';
import { isReviewFinding } from './goal-review.js';

/** The symptom classes the walk files under. */
export const qaSymptoms = ['stuck_loading', 'auth_splash', 'error_text', 'overlap', 'sideways_scroll', 'feature_broken'] as const;
export type QaSymptom = typeof qaSymptoms[number];
export interface QaDefect { route: string; symptom: QaSymptom; detail: string; screenshot: string }

/** The widths every walked page opens at, 1140 px among them (the width the owner's laptop shows). */
export const qaViewports = [{ width: 390, height: 844 }, { width: 1140, height: 800 }, { width: 1280, height: 800 }] as const;
/** At most one walk an hour: deploys inside the hour after a walk wait for the next one. */
export const qaWalkIntervalMs = 60 * 60_000;
/** The pages the walk rotates through beside the changed ones, two a walk. */
export const qaRotation = ['home', 'work', 'goals', 'releases', 'tests', 'lead', 'settings', 'needs-you'] as const;

/** The dashboard route each page file under web/pages/ renders. */
const pageRoutes: Record<string, string> = { home: 'home', work: 'work', 'work-details': 'work', 'create-work': 'work', goals: 'goals', 'delegate-goal': 'goals', delivery: 'releases', release: 'releases', tests: 'tests', map: 'map', master: 'lead', product: 'product', settings: 'settings', slack: 'settings', fleet: 'settings', workers: 'settings', costs: 'settings', 'human-requests': 'needs-you' };
/** The routes a deploy's changed files touch: each web/pages/ file's page (a map-* file is the Map). */
export function changedRoutes(files: readonly string[]): string[] {
  return [...new Set(files.flatMap(file => {
    const page = /^web\/pages\/([a-z0-9-]+)\.(?:tsx?|css)$/.exec(file)?.[1];
    const route = page && (pageRoutes[page] ?? (page.startsWith('map') ? 'map' : undefined));
    return route ? [route] : [];
  }))];
}
/**
 * GY-5787: the pages a repository other than Mainworks has walked after each deploy: each featureMap entry with a
 * url, as `route=path` (the route a lowercase slug of its name, under which its defects are filed).
 */
export function featurePages(config: { featureMap?: unknown } | null | undefined): string[] {
  const features = Array.isArray(config?.featureMap) ? config.featureMap : [];
  const usedRoutes = new Set<string>(), usedPaths = new Set<string>(), out: string[] = [];
  for (const feature of features) {
    const path = typeof (feature as any)?.url === 'string' ? (feature as any).url.trim() : '';
    const name = typeof (feature as any)?.name === 'string' ? (feature as any).name : '';
    if (!path.startsWith('/') || path.startsWith('//') || /[\s,]/.test(path) || !name.trim() || usedPaths.has(path)) continue;
    const base = (name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'page').slice(0, 60);
    let route = base, suffix = 2;
    while (usedRoutes.has(route)) route = `${base}-${suffix++}`;
    const entry = `${route}=${path}`;
    if (entry.length > 300) continue;
    usedRoutes.add(route);
    usedPaths.add(path);
    out.push(entry);
    if (out.length >= 50) break;
  }
  return out;
}
/** Why lead status says a repository's app is not walked. */
export const qaPagesMissing = (file: string) => `no featureMap entry in ${file} has a url`;
/** GY-5787: the daemon action key recording why a repository's app is not walked, read by lead status. */
export const qaWalkMissingKey = 'qa-walk:missing-urls';
/** `route` → path of the `route=path` pages a walk opens on a project's app. */
export const pagePaths = (pages: readonly string[]) => Object.fromEntries(pages.flatMap(page => page.includes('=') ? [page.split(/=(.*)/s).slice(0, 2)] : []));
/** The changed routes plus the next two rotating pages not among them. */
export function walkPages(changed: readonly string[], walk: number): string[] {
  const rest = qaRotation.filter(page => !changed.includes(page));
  return [...changed, ...[0, 1].map(offset => rest[(walk * 2 + offset) % rest.length]!)].filter((page, index, all) => all.indexOf(page) === index);
}

/** The symptoms whose cause is the page's own code: the walk files one item per page. Every other symptom has one cause across pages, and is filed once for every page that shows it. */
const pageSymptoms: readonly QaSymptom[] = ['overlap', 'feature_broken'];
export const qaFaultKey = (defect: Pick<QaDefect, 'route' | 'symptom'>) => pageSymptoms.includes(defect.symptom) ? `qa:${defect.route}:${defect.symptom}` : `qa:${defect.symptom}`;
/** What a page showing each symptom does: alone, and as the several pages one shared cause leaves the same way. */
const symptomText: Record<QaSymptom, [page: string, pages: string]> = {
  stuck_loading: ['stays on a loading line', 'stay on a loading line'], auth_splash: ['shows the sign-in screen to a signed-in owner', 'show the sign-in screen to a signed-in owner'],
  error_text: ['shows an error', 'show an error'], overlap: ['has overlapping controls or text', 'have overlapping controls or text'], sideways_scroll: ['scrolls sideways', 'scroll sideways'],
  feature_broken: ['does not do what its deployed item promised', 'do not do what their deployed item promised'],
};
/** The shared page guard every defect item extends, so its kind is caught before merge, and the case that runs it: one spec file per item under browser-tests/seeded/ (GY-5471), which the case runs whole. */
export const pageGuard = 'browser-tests/seeded/GY-N.spec.ts';
export const pageGuardProof = 'e2e:pages-seeded-review';
/** The criterion every defect item (and every item filed from an owner report) carries. */
export const guardCriterion = (symptom: string) =>
  `Extend the shared page guard (add ${pageGuard}, named for this item) or its realistic seed so a page that ${symptomText[symptom as QaSymptom]?.[0] ?? `shows ${symptom}`} fails before merge, or say in one line why it cannot be`;

/** home, work and goals: the pages one item names. */
const listed = (routes: readonly string[]) => routes.length > 1 ? `${routes.slice(0, -1).join(', ')} and ${routes.at(-1)}` : routes[0]!;

/**
 * The item one fault key files: a bug fixing every page that showed the symptom, and extending the guard
 * that catches its kind. `defects` share a key (defectGroups); the first stands for them.
 */
export function qaDefectItem(defects: readonly QaDefect[], sha: string, url: string, paths: Record<string, string> = {}) {
  const [lead] = defects;
  const routes = defects.map(defect => defect.route), several = routes.length > 1, shared = !pageSymptoms.includes(lead.symptom);
  const [page, pages] = symptomText[lead.symptom], subject = several ? `The ${listed(routes)} pages` : `The ${lead.route} page`;
  return {
    faultKey: qaFaultKey(lead),
    title: `${subject} ${several ? pages : page} on the live dashboard`,
    type: 'bug' as const, priority: 1, dependencies: [],
    description: `The QA walk after the deploy of ${sha} saw this on the live dashboard:\n\n${defects.map(defect => `- ${url}${paths[defect.route] ?? `/#${defect.route}`}: ${defect.detail} (screenshot ${defect.screenshot})`).join('\n')}\n\nKey: ${shared ? '' : `route ${lead.route}, `}symptom ${lead.symptom}.`,
    why: 'A defect only real data shows reaches the owner unless a walk of the live dashboard catches it.',
    simplest: shared ? `Fix the one cause behind ${several ? 'these pages' : 'this page'}, and extend the shared page guard so its kind is caught before merge.` : `Fix only what the walk saw on the ${lead.route} page, and extend the shared page guard so its kind is caught before merge.`,
    criteria: [
      { id: 'AC-1', text: `${subject} ${several ? 'are' : 'is'} fixed on the live dashboard: ${defects.map(defect => defect.detail).join('; ')}`.slice(0, 2000), proofs: [pageGuardProof] },
      { id: 'AC-2', text: guardCriterion(lead.symptom), proofs: [pageGuardProof] },
    ],
    reason: `The QA walk after the deploy of ${sha.slice(0, 12)} saw this defect on the live dashboard`,
  };
}
/** The note a repeat adds to the open item of its key: the sha, and each page and screenshot that showed it again. */
export const qaRepeatNote = (defects: readonly QaDefect[], sha: string, paths: Record<string, string> = {}) =>
  `The QA walk after the deploy of ${sha} saw this again on ${defects.map(defect => `${paths[defect.route] ?? `#${defect.route}`}: ${defect.detail} (screenshot ${defect.screenshot})`).join('; ')}`.slice(0, 1000);

/**
 * The walk's defects as it files them: one group per fault key, in first-seen order, each page of that key
 * once (the browser walk's finding stands for the model's of the same page and symptom).
 */
export const defectGroups = (defects: readonly QaDefect[]): QaDefect[][] => {
  const groups = new Map<string, QaDefect[]>();
  for (const defect of defects) {
    const key = qaFaultKey(defect), group = groups.get(key) ?? [];
    if (!group.some(seen => seen.route === defect.route)) { group.push(defect); groups.set(key, group); }
  }
  return [...groups.values()];
};

/** The judge's request: the deployed items' criteria and the walk's screenshots; one JSON answer naming each feature that does not work. */
export function qaJudgePrompt(input: { url: string; sha: string; items: readonly Pick<Work, 'key' | 'title' | 'criteria'>[]; shots: readonly { name: string; path: string }[]; defects: readonly QaDefect[] }): string {
  return [
    `You are the QA walker of the live dashboard at ${input.url}, after the deploy of ${input.sha}. You see it read-only: every request but a read was refused.`,
    'The deployed items and their criteria:',
    ...input.items.map(item => `- ${item.key} ${item.title}: ${item.criteria.map(ac => ac.text).join(' | ')}`),
    'Check each deployed feature works on these screenshots (each beside a .txt of the page text):',
    ...input.shots.map(shot => `- ${shot.name}: ${shot.path}`),
    ...input.defects.length ? [`The walk already found: ${input.defects.map(defect => `${defect.route} ${defect.symptom}`).join('; ')}.`] : [],
    `Answer with one JSON object, the last thing you print: {"defects": [{"route": "the page, such as home", "symptom": "one of ${qaSymptoms.join(', ')}", "detail": "one plain sentence: what is wrong and where", "screenshot": "the screenshot name"}]}. Leave defects empty when every deployed feature works.`,
  ].join('\n');
}
export function parseQaJudgeAnswer(output: string, shots: readonly string[]): QaDefect[] {
  const from = [...output.matchAll(/\{\s*"defects"/g)].at(-1)?.index ?? -1, to = output.lastIndexOf('}');
  let parsed: { defects?: unknown };
  try { parsed = from < 0 ? {} : JSON.parse(output.slice(from, to + 1)); } catch { throw new Error('the QA walker answered no {"defects": [...]} JSON object'); }
  if (!Array.isArray(parsed.defects)) throw new Error('the QA walker\'s answer has no defects list');
  return parsed.defects.flatMap((entry: any) => typeof entry?.route === 'string' && /^[a-z0-9-]+$/.test(entry.route) && qaSymptoms.includes(entry.symptom) && typeof entry.detail === 'string' && entry.detail.trim()
    ? [{ route: entry.route, symptom: entry.symptom, detail: entry.detail.trim().slice(0, 600), screenshot: shots.includes(entry.screenshot) ? entry.screenshot : shots[0] ?? '' }] : []);
}

const weekMs = 7 * 24 * 3_600_000;
/**
 * A bug no check of Mainworks filed this week: not a loop filing (every one carries a fault key), the
 * planner's, a goal review's or a post-merge review's. What is left, a person found — an escape: it
 * reached the owner though every check passed it.
 */
const ownerFound = (item: Pick<Work, 'type' | 'faultKey' | 'origin' | 'title'>) =>
  item.type === 'bug' && !item.faultKey && item.origin !== 'planner' && !(item.origin && typeof item.origin === 'object' && 'reviewFollowUps' in item.origin) && !isReviewFinding(item.title);
/**
 * The two numbers lead status shows: owner-found bugs in the last week, and the walker's precision, the
 * share of its settled filings that merged as real fixes.
 */
export function qaFigures(work: readonly Pick<Work, 'type' | 'faultKey' | 'origin' | 'title' | 'createdAt' | 'stage' | 'closure'>[], now: number) {
  const ownerEscapesPerWeek = work.filter(item => now - Date.parse(item.createdAt) < weekMs && ownerFound(item)).length;
  const walker = work.filter(item => item.faultKey?.startsWith('qa:')), settled = walker.filter(item => item.stage === 'done'), merged = settled.filter(isDelivered).length;
  return {
    ownerEscapesPerWeek,
    walkerFilings: walker.length,
    walkerPrecision: settled.length ? Math.round(merged / settled.length * 100) : null,
    line: `${ownerEscapesPerWeek} owner-found bug${ownerEscapesPerWeek === 1 ? '' : 's'} this week · walker precision ${settled.length ? `${Math.round(merged / settled.length * 100)}% (${merged} of ${settled.length} settled filings merged as fixes)` : `not yet measured (${walker.length} filing${walker.length === 1 ? '' : 's'}, none settled)`}`,
  };
}

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configPath } from './model/repository-policy.js';
import type { MatrixColumn } from './test-matrix.js';
import { caseDirectory, contractSchema, parseCase, type E2eCase, type E2eStep } from './e2e/case.js';
import type { TrackedCase } from './scenarios.js';

export type ProofDepth = 'browser' | 'http' | 'command' | 'none';

export interface FeatureCoverage {
  name: string;
  url?: string;
  command?: string;
  cases: string[];
  caseCount: number;
  passing: number;
  failing: number;
  stale: number;
  unrun: number;
  proofDepth: ProofDepth;
  uncovered: boolean;
}

export interface OutcomeCoverage {
  id: string;
  title: string;
  cases: string[];
  status: 'pass' | 'fail' | 'unrun';
  passing: number;
  failing: number;
  unrun: number;
}

export interface FreshnessBuckets {
  fresh: number;
  recent: number;
  stale: number;
  failingOrNever: number;
}

export interface CoverageSummary {
  features: FeatureCoverage[];
  outcomes: OutcomeCoverage[];
  freshness: FreshnessBuckets;
  blindSpots: string[];
}

interface DeclaredFeature { name: string; url?: string; command?: string }

const depthRank: Record<ProofDepth, number> = { none: 0, command: 1, http: 2, browser: 3 };
const slugOf = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const dayMs = 24 * 3_600_000;

function stepDepth(steps: readonly E2eStep[]): ProofDepth {
  let best: ProofDepth = 'none';
  for (const step of steps) {
    const candidate: ProofDepth = step.kind === 'browser' || step.kind === 'agent'
      ? 'browser'
      : step.kind === 'command' && (/\b(test:browser|playwright)\b|browser-tests\//i.test(step.run))
        ? 'browser'
        : step.kind === 'http'
          ? 'http'
          : step.kind === 'command'
            ? 'command'
            : 'none';
    if (depthRank[candidate] > depthRank[best]) best = candidate;
  }
  return best;
}

function stepPaths(steps: readonly E2eStep[]): string[] {
  const paths: string[] = [];
  for (const step of steps) {
    if ((step.kind === 'http' || step.kind === 'browser' || step.kind === 'agent') && step.path) paths.push(step.path);
  }
  return paths;
}

function matchesFeatureUrl(featureUrl: string, path: string): boolean {
  const [fPathname] = featureUrl.split(/[?#]/);
  const [pPathname] = path.split(/[?#]/);
  if (featureUrl.includes('?')) {
    return path === featureUrl || pPathname === fPathname;
  }
  if (fPathname === '/') return pPathname === '/';
  return pPathname === fPathname || pPathname.startsWith(`${fPathname}/`);
}

function mapCaseToFeatures(
  id: string,
  tags: readonly string[],
  steps: readonly E2eStep[],
  explicitFeature: string | undefined,
  features: readonly DeclaredFeature[],
): string[] {
  if (explicitFeature) {
    const target = explicitFeature.trim().toLowerCase();
    const matched = features.find(f => f.name.trim().toLowerCase() === target);
    return matched ? [matched.name] : [];
  }
  const paths = stepPaths(steps);
  const lowerTags = new Set(tags.map(t => t.toLowerCase()));
  const lowerId = id.toLowerCase();
  const matched: string[] = [];
  for (const feature of features) {
    const slug = slugOf(feature.name);
    const lowerName = feature.name.trim().toLowerCase();
    const byUrl = feature.url ? paths.some(path => matchesFeatureUrl(feature.url!, path)) : false;
    const byHash = slug ? paths.some(path => {
      const hash = path.split('#')[1]?.toLowerCase();
      return hash === slug || !!hash?.startsWith(`${slug}/`) || !!hash?.startsWith(`${slug}?`);
    }) : false;
    const byTag = lowerTags.has(lowerName) || (!!slug && lowerTags.has(slug));
    const byId = !!slug && (lowerId === slug || lowerId.startsWith(`${slug}-`));
    if (byUrl || byHash || byTag || byId) matched.push(feature.name);
  }
  return matched;
}

async function readDeclaredFeatures(root: string): Promise<DeclaredFeature[]> {
  try {
    const raw = JSON.parse(await readFile(configPath({ existsSync }, { join }, root), 'utf8')) as { featureMap?: unknown };
    if (!Array.isArray(raw?.featureMap)) return [];
    return raw.featureMap
      .filter((entry): entry is DeclaredFeature => !!entry && typeof entry === 'object' && typeof (entry as any).name === 'string' && (entry as any).name.trim().length > 0)
      .map(entry => ({ name: entry.name.trim(), ...(typeof entry.url === 'string' ? { url: entry.url } : {}), ...(typeof entry.command === 'string' ? { command: entry.command } : {}) }));
  } catch {
    return [];
  }
}

async function readContractOutcomes(root: string) {
  try {
    const raw = JSON.parse(await readFile(join(root, 'e2e/contract.json'), 'utf8'));
    const parsed = contractSchema.safeParse(raw);
    return parsed.success ? parsed.data.outcomes : [];
  } catch {
    return [];
  }
}

async function readDiskCases(root: string): Promise<Map<string, E2eCase>> {
  const result = new Map<string, E2eCase>();
  let names: string[];
  try { names = (await readdir(join(root, caseDirectory))).filter(name => name.endsWith('.json')).sort(); }
  catch { return result; }
  for (const name of names) {
    const file = `${caseDirectory}/${name}`;
    try {
      const parsed = parseCase(file, await readFile(join(root, file), 'utf8'));
      result.set(parsed.id, parsed);
    } catch {
      // Ignore malformed case files so one broken file does not take down /api/tests.
    }
  }
  return result;
}

const mainPlaces: readonly MatrixColumn[] = ['main', 'served', 'nightly'];

/**
 * Latest judged result on main (batch gate on main, served release, or nightly catalog run),
 * never a candidate's merge trial. A failure at main's batch gate always wins so coverage never
 * reports a broken main case as passing.
 */
function mainRun(entry: TrackedCase | undefined): { result: 'pass' | 'fail'; at: string } | null {
  if (!entry?.matrix) return null;
  if (entry.matrix.main?.result === 'fail') {
    return { result: 'fail', at: entry.matrix.main.at };
  }
  const candidates: { result: 'pass' | 'fail'; at: string; ms: number }[] = [];
  for (const column of mainPlaces) {
    const cell = entry.matrix[column];
    if (cell && (cell.result === 'pass' || cell.result === 'fail')) {
      candidates.push({ result: cell.result, at: cell.at, ms: Date.parse(cell.at) || 0 });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.ms - a.ms);
  return { result: candidates[0].result, at: candidates[0].at };
}

/**
 * GY-4771: Compute product E2E coverage across mainworks.json featureMap, e2e/contract.json
 * customer outcomes, e2e/cases/*.json definitions, and run timestamps.
 */
export async function computeTestCoverage(root: string, cases: readonly TrackedCase[], now = Date.now()): Promise<CoverageSummary> {
  const [declaredFeatures, contractOutcomes, diskCases] = await Promise.all([
    readDeclaredFeatures(root),
    readContractOutcomes(root),
    readDiskCases(root),
  ]);

  const trackedById = new Map<string, TrackedCase>(cases.map(entry => [entry.id, entry]));
  const allIds = new Set<string>();
  for (const id of diskCases.keys()) allIds.add(id);
  for (const entry of cases) {
    if (entry.onMain !== false || entry.runs > 0) allIds.add(entry.id);
  }

  type CaseState = { status: 'pass' | 'fail' | 'unrun'; bucket: keyof FreshnessBuckets; depth: ProofDepth };
  const stateById = new Map<string, CaseState>();
  const freshness: FreshnessBuckets = { fresh: 0, recent: 0, stale: 0, failingOrNever: 0 };

  const featureCases = new Map<string, string[]>(declaredFeatures.map(f => [f.name, []]));

  for (const id of [...allIds].sort()) {
    const tracked = trackedById.get(id);
    const disk = diskCases.get(id);
    const run = mainRun(tracked);
    let status: 'pass' | 'fail' | 'unrun';
    let bucket: keyof FreshnessBuckets;
    if (!run) {
      status = 'unrun';
      bucket = 'failingOrNever';
    } else if (run.result === 'fail') {
      status = 'fail';
      bucket = 'failingOrNever';
    } else {
      status = 'pass';
      const ageMs = Math.max(0, now - (Date.parse(run.at) || 0));
      bucket = ageMs < dayMs ? 'fresh' : ageMs <= 7 * dayMs ? 'recent' : 'stale';
    }
    freshness[bucket]++;
    const steps = disk?.steps ?? [];
    const depth = stepDepth(steps);
    stateById.set(id, { status, bucket, depth });

    const tags = disk?.tags ?? tracked?.e2e?.tags ?? [];
    for (const featureName of mapCaseToFeatures(id, tags, steps, disk?.feature, declaredFeatures)) {
      featureCases.get(featureName)?.push(id);
    }
  }

  const features: FeatureCoverage[] = declaredFeatures.map(feature => {
    const mapped = featureCases.get(feature.name) ?? [];
    let passing = 0, failing = 0, stale = 0, unrun = 0;
    let proofDepth: ProofDepth = 'none';
    for (const id of mapped) {
      const state = stateById.get(id)!;
      if (depthRank[state.depth] > depthRank[proofDepth]) proofDepth = state.depth;
      if (state.status === 'fail') failing++;
      else if (state.status === 'unrun') unrun++;
      else if (state.bucket === 'stale') stale++;
      else passing++;
    }
    return {
      name: feature.name,
      ...(feature.url ? { url: feature.url } : {}),
      ...(feature.command ? { command: feature.command } : {}),
      cases: mapped,
      caseCount: mapped.length,
      passing,
      failing,
      stale,
      unrun,
      proofDepth,
      uncovered: mapped.length === 0,
    };
  });

  const outcomes: OutcomeCoverage[] = contractOutcomes.map(outcome => {
    let passing = 0, failing = 0, unrun = 0;
    for (const id of outcome.cases) {
      const state = stateById.get(id);
      if (!state || state.status === 'unrun') unrun++;
      else if (state.status === 'fail') failing++;
      else passing++;
    }
    const status: OutcomeCoverage['status'] = failing > 0 ? 'fail' : unrun === 0 && passing > 0 ? 'pass' : 'unrun';
    return { id: outcome.id, title: outcome.title, cases: outcome.cases, status, passing, failing, unrun };
  });

  const blindSpots = features.filter(feature => feature.uncovered).map(feature => feature.name);
  return { features, outcomes, freshness, blindSpots };
}

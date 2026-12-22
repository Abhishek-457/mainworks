import type { Work } from './work.js';
import { isClosed } from './closure.js';

const defaultProductionEnvironment = 'production';
const time = (value: string | null | undefined) => { const parsed = Date.parse(value ?? ''); return Number.isFinite(parsed) ? parsed : null; };

/** What the production watch observes about production: merged items not served yet, those with an open deployment incident, and when it last looked. */
interface ProductionHold {
  unserved: ReadonlySet<string>;
  failed: ReadonlySet<string>;
  observedAt: number | null;
}
const noProductionHold: ProductionHold = { unserved: new Set(), failed: new Set(), observedAt: null };

/** The hold from the production watch's report; only a pass that saw what production serves is an observation. */
function productionHold(report: any): ProductionHold {
  const observed = !!report?.observedAt && !!report?.serving && !report?.error;
  if (!observed || time(report.observedAt) === null) return noProductionHold;
  const keys = (list: unknown) => Array.isArray(list) ? list.filter((key): key is string => typeof key === 'string') : [];
  return {
    unserved: new Set(keys(report.pending)),
    failed: new Set(keys((Array.isArray(report.incidents) ? report.incidents : []).map((incident: any) => incident?.key))),
    observedAt: time(report.observedAt),
  };
}

/**
 * What the control plane knows about production, as every page reads it (GY-161): the
 * installation's configured production environment (`MAINWORKS_PRODUCTION_ENVIRONMENT`, on
 * status as `productionEnvironment`), and — only where the production watch has observed what
 * production serves (status `production`) — the merged items it does not serve yet and those
 * whose deployment failed, and when it last looked. With no production observation both sets are
 * empty. A merged item is Shipped either way (GY-1981: done = merged), reading "Merged" until a
 * release is observed serving it, and "shipped this week" counts only observed releases.
 */
/** The serving release and the merged item keys it does not contain yet (from `liveRelease`). */
export interface LiveReleaseView {
  commit: string;
  waiting: ReadonlySet<string>;
  observedAt?: string | null;
}

export interface ReleaseView extends ProductionHold {
  environment: string;
  live?: LiveReleaseView | null;
}

export const noRelease: ReleaseView = { environment: defaultProductionEnvironment, ...noProductionHold };

/** The release view from the status read every page already has. */
export function releaseView(status: any): ReleaseView {
  const configured = status?.productionEnvironment;
  const environment = typeof configured === 'string' && configured.trim() ? configured.trim() : defaultProductionEnvironment;
  const rawLive = status?.live;
  const live: LiveReleaseView | null = typeof rawLive?.commit === 'string' && rawLive.commit && Array.isArray(rawLive.waiting)
    ? {
      commit: rawLive.commit,
      waiting: new Set(rawLive.waiting.filter((key: unknown): key is string => typeof key === 'string')),
      observedAt: typeof status?.serving?.deployedAt === 'string' ? status.serving.deployedAt
        : typeof status?.production?.observedAt === 'string' ? status.production.observedAt : null,
    }
    : null;
  return {
    environment,
    // Merged items production is observed not to serve yet (still moving, at Deploy), those with an
    // open deployment incident (blocked at Deploy), and when the watch last looked.
    ...productionHold(status?.production),
    ...(live ? { live } : {}),
  };
}

/** Whether the serving release is known to contain this merged item's merge commit. */
export function liveInRelease(work: Work, release: ReleaseView = noRelease): boolean {
  if (work.stage !== 'done' || work.closure || !work.delivery?.mergeSha || !release.live) return false;
  return !release.live.waiting.has(work.key);
}

/**
 * A merged item counts verified live once the serving release contains its merge commit; GY-5428: where a served commit
 * is known, that alone decides, since a goal's Verified live and Delivery count from the same commit. Only where none is
 * known does an environment release's verification of it stand.
 */
export const verifiedLive = (work: Work, environment: string, release?: ReleaseView) =>
  work.stage === 'done' && !isClosed(work) && (release?.live
    ? liveInRelease(work, release)
    : Boolean(work.releaseDeliveries?.some(entry => entry.environment === environment && Number.isFinite(Date.parse(entry.verifiedAt)))));

/** When the release was observed serving a merged item, under the configured environment; null until then. */
export function servedFor(work: Work, release: ReleaseView = noRelease): string | null {
  if (work.stage !== 'done' || work.closure || !work.delivery) return null;
  const verified = (work.releaseDeliveries ?? []).filter(entry => entry.environment === release.environment)
    .map(entry => entry.verifiedAt).filter(at => time(at) !== null).sort((a, b) => time(a)! - time(b)!)[0];
  if (verified) return verified;
  if (work.delivery.deployment?.observedAt) return work.delivery.deployment.observedAt;
  if (liveInRelease(work, release)) return release.live?.observedAt ?? work.delivery.mergedAt ?? work.stageEnteredAt;
  return null;
}

/** When a merged item left the flow as the board reads it: its merge (GY-1981). Null for work closed without delivery. */
export function leftFlowAt(work: Work, _release?: ReleaseView): string | null {
  if (work.stage !== 'done' || work.closure || !work.delivery) return null;
  return work.delivery.mergedAt ?? work.observation?.mergedAt ?? work.stageEnteredAt;
}


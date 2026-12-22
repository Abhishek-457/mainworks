import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Services } from './routes.js';
import { stateDirectory } from '../install/layout.js';
import { mainworksRepository } from '../scenarios.js';
import { servingReport } from '../deploy-watch.js';
import type { ArchitectureDocument } from '../architecture/extract.js';
import { knowledgeAt } from '../architecture/knowledge.js';
import { readBriefs, readRulings } from './architecture-rulings.js';
import { servingCheckout } from './serving-checkout.js';

/**
 * GY-5113: what the Map shows and the knowledge base for it, read wherever the Map's knowledge is read —
 * the Map's own routes, and an ask that starts its investigator with the digest `mainworks map` prints.
 * A leaf beside the routes (it imports none), so a route inside the status routes' import cycle reads it too.
 */

/** How far back from the served revision the map looks for a stored graph. */
const ancestorWindow = 1000;
export const sameRepository = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const defaultEmptyReason = 'The map appears here once the main branch has been read.';
const readFailedEmptyReason = 'Could not read the main branch — check that main exists and the loop can fetch it.';

/** What serves the repository now and main's tip: the cheap part of every Map read, and the first part of its cache key. */
async function servingNow(services: Services, repository: string) {
  const { engine } = services;
  const own = sameRepository(repository, services.repository);
  const isMainworks = sameRepository(repository, mainworksRepository);
  const { servingRoot, read } = servingCheckout(engine);
  const serving = own ? await servingReport(servingRoot, repository, engine.baseBranch, read && (async args => (await read(args)).trim())) : null;
  // ProductionWatch observes the Mainworks control plane's own release, never another connected repository's.
  const watched = own && isMainworks ? services.production?.status() : null;
  const served = serving?.commit ?? (watched?.observedAt && !watched.error ? watched.serving ?? null : null);
  const target = served ?? serving?.main ?? null;
  return { own, servingRoot, read, serving, served, target };
}

/** What serves and the graph stored for it: the served revision's, else its nearest stored ancestor's. GY-4979's overlays draw on the same graph. */
export async function shownArchitecture(services: Services, repository: string, now?: Awaited<ReturnType<typeof servingNow>>) {
  const { own, servingRoot, read, serving, served, target } = now ?? await servingNow(services, repository);
  const pool = services.engine.store.pool;
  // GY-5166: pick the graph by revision alone and load only its document; reading every stored document in the window
  // to pick one made each Map read take seconds per few hundred merges, so on the live install it never answered.
  let row: { revision: string; same_as: string | null } | undefined;
  let ancestors: string[] = [];
  if (target && read) {
    ancestors = (await read(['rev-list', `--max-count=${ancestorWindow}`, target]).catch(() => '')).split('\n').map(line => line.trim()).filter(Boolean);
    if (ancestors.length) {
      const rows = (await pool.query('SELECT revision, same_as FROM architecture_graphs WHERE repository = $1 AND revision = ANY($2)', [repository, ancestors])).rows;
      const byRevision = new Map(rows.map(entry => [entry.revision, entry]));
      row = ancestors.map(revision => byRevision.get(revision)).find(Boolean);
    }
  }
  if (!row && (!served || !ancestors.length)) {
    row = (await pool.query('SELECT revision, same_as FROM architecture_graphs WHERE repository = $1 ORDER BY created_at DESC LIMIT 1', [repository])).rows[0];
  }
  const graph: ArchitectureDocument | null = row ? (await pool.query('SELECT document FROM architecture_graphs WHERE repository = $1 AND revision = $2', [repository, row.same_as ?? row.revision])).rows[0]?.document ?? null : null;
  return { own, servingRoot, read, serving, served, target, ancestors, row, graph };
}

/** What serves, the knowledge base for it, and how the loop's last pass went: the whole of the Map's reply that comes from storage. */
export async function shownKnowledge(services: Services, repository: string, now?: Awaited<ReturnType<typeof servingNow>>) {
  const shown = await shownArchitecture(services, repository, now);
  const { read, graph } = shown;
  const stateRows = (await services.engine.store.pool.query(
    "SELECT kind, data FROM loop_state WHERE scope = 'architecture' AND kind IN ('error', 'progress') AND id = $1",
    [repository.toLowerCase()],
  )).rows as { kind: string; data: Record<string, unknown> }[];
  const errorData = stateRows.find(entry => entry.kind === 'error')?.data;
  const progressData = stateRows.find(entry => entry.kind === 'progress')?.data;
  const readError = typeof errorData?.error === 'string' && errorData.error ? errorData.error : null;
  const nextRetryAt = readError && typeof errorData?.nextRetryAt === 'string' ? errorData.nextRetryAt : null;
  const progress = progressData && typeof progressData.blobs === 'number' && typeof progressData.read === 'number' && typeof progressData.remaining === 'number'
    ? {
        revision: typeof progressData.revision === 'string' ? progressData.revision : null,
        blobs: progressData.blobs,
        read: progressData.read,
        remaining: progressData.remaining,
        at: typeof progressData.at === 'string' ? progressData.at : null,
      }
    : null;
  const [{ rulings, asks }, briefs] = await Promise.all([readRulings(services, repository), readBriefs(services, repository)]);
  const mergesBehind = new Map<string, number>();
  if (graph && read && briefs.length) {
    const staleRevisions = new Set<string>();
    for (const component of graph.components) {
      if (component.fingerprint && briefs.some(entry => entry.component_id === component.id && entry.fingerprint === component.fingerprint)) continue;
      const latest = briefs.find(entry => entry.component_id === component.id);
      if (latest && latest.revision !== graph.revision) staleRevisions.add(latest.revision);
    }
    for (const revision of staleRevisions) {
      const isAncestor = await read(['merge-base', '--is-ancestor', revision, graph.revision]).then(() => true, () => false);
      if (!isAncestor) continue;
      const count = await read(['rev-list', '--first-parent', '--count', `${revision}..${graph.revision}`]).then(out => Number.parseInt(out.trim(), 10), () => Number.NaN);
      if (Number.isFinite(count) && count >= 0) mergesBehind.set(revision, count);
    }
  }
  const knowledge = graph ? knowledgeAt(graph, rulings, asks, briefs, mergesBehind) : null;
  return { ...shown, knowledge, progress, readError, nextRetryAt, emptyReason: graph ? null : (readError ? readFailedEmptyReason : defaultEmptyReason) };
}

/** The serve history's last commit other than `served` — a rollback when `served` is its ancestor. */
function previousServed(root: string, served: string): string | null {
  let lines: string[];
  try { lines = readFileSync(join(stateDirectory(root), 'serve-history.jsonl'), 'utf8').split('\n'); } catch { return null; }
  for (const line of lines.reverse()) {
    try { const commit = (JSON.parse(line) as { commit?: unknown }).commit; if (typeof commit === 'string' && commit !== served) return commit; } catch { /* blank or malformed */ }
  }
  return null;
}

/** One digest of everything stored that the Map's reply is built from: the graphs, asks, rulings, briefs and the loop's last pass. */
const storedStamp = `SELECT
  (SELECT count(*) || '/' || coalesce(max(created_at)::text, '') FROM architecture_graphs WHERE repository = $1) AS graphs,
  (SELECT md5(coalesce(string_agg(t::text, '' ORDER BY t::text), '')) FROM architecture_asks t WHERE repository = $1) AS asks,
  (SELECT md5(coalesce(string_agg(t::text, '' ORDER BY t::text), '')) FROM architecture_rulings t WHERE repository = $1) AS rulings,
  (SELECT md5(coalesce(string_agg(t::text, '' ORDER BY t::text), '')) FROM architecture_briefs t WHERE repository = $1) AS briefs,
  (SELECT md5(coalesce(string_agg(t.data::text, '' ORDER BY t.kind), '')) FROM loop_state t WHERE scope = 'architecture' AND kind IN ('error', 'progress') AND id = $2) AS state`;

type MapEntry = { key: string; shown: Awaited<ReturnType<typeof shownKnowledge>>; body: string; etag: string };
const cached = new WeakMap<Services, Map<string, MapEntry>>();

/**
 * GY-5659: the Map's reply (GET /api/architecture), its ETag and the knowledge behind it, built once per revision tuple —
 * what serves, main, the serve before it, and what is stored — and served from memory until one of them moves.
 */
export async function architectureMap(services: Services, repository: string): Promise<MapEntry> {
  const now = await servingNow(services, repository);
  const previous = now.served && now.servingRoot ? previousServed(now.servingRoot, now.served) : null;
  const stamp = (await services.engine.store.pool.query(storedStamp, [repository, repository.toLowerCase()])).rows[0];
  const key = JSON.stringify([now.serving?.commit, now.serving?.main, now.served, previous, stamp]);
  const entries = cached.get(services) ?? new Map<string, MapEntry>();
  cached.set(services, entries);
  const hit = entries.get(repository);
  if (hit?.key === key) return hit;
  const shown = await shownKnowledge(services, repository, now);
  const { read, serving, served, target, ancestors, row, knowledge, progress, readError, nextRetryAt, emptyReason } = shown;
  const rolledBackFrom = previous && read && await read(['merge-base', '--is-ancestor', served!, previous]).then(() => true, () => false) ? previous : null;
  const inAncestors = !!row && ancestors.includes(row.revision);
  const body = JSON.stringify({
    repository, main: serving?.main ?? null, served, shown: row?.revision ?? null,
    pending: row && target && row.revision !== target && (served || inAncestors) ? target : null, rolledBackFrom,
    sameAs: row?.same_as ?? null,
    knowledge,
    progress,
    readError,
    nextRetryAt,
    emptyReason,
  });
  const entry = { key, shown, body, etag: `"${createHash('sha1').update(body).digest('base64url')}"` };
  entries.set(repository, entry);
  return entry;
}

// Concern: GY-5267 — after deploys that changed web/, the loop launches the QA walk of the live
// dashboard (src/qa-walk.ts), at most once an hour: deploys inside the hour after a walk are coalesced
// into the next one, which opens every page they changed. The served commit is read as the goal review reads it.
// GY-5787: any other repository has every deploy walked on its served app, over the featureMap urls its
// configuration declares at the served commit; one that declares none is not walked, and says why.
import type { Cycle } from './cycle.js';
import { storeAction } from './state.js';
import { changedRoutes, featurePages, qaPagesMissing, qaWalkIntervalMs, qaWalkMissingKey, walkPages } from '../model/qa-walk.js';
import '../model-boundary/repository-policy.js';
import { configFile, readConfigWithName } from '../model/repository-policy.js';
import { isReleaseRepository } from '../release.js';

let running = false;

async function readFeaturePages(git: NonNullable<NonNullable<Cycle['effects']['mergeWriter']>['git']>, sha: string) {
  const declared = await readConfigWithName(file => git(['show', `${sha}:${file}`])).catch(() => ({ file: configFile, value: 'null' }));
  let pages: string[] = [];
  try { pages = featurePages(JSON.parse(declared.value)); } catch { /* an unparseable declaration declares no url */ }
  return { file: declared.file, pages };
}

/** Launches the QA walk this cycle owes, beside the cycle; answers the launched run. */
export async function qaWalkStep(cycle: Pick<Cycle, 'config' | 'state' | 'effects' | 'snapshot' | 'clock' | 'log'>): Promise<Promise<unknown>[]> {
  const { config, state, effects, snapshot, clock, log } = cycle;
  const reads = effects.mergeWriter, launch = effects.qaWalk;
  if (config.forPerson || !launch || !reads?.git) return [];
  const cursor = state.qaWalk, before = JSON.stringify([cursor, state.actions[qaWalkMissingKey] ?? null]), git = reads.git;
  const record = await reads.serveRecord?.().catch(() => null) as { commit: string; url?: string | null } | null | undefined;
  const served = record?.commit ?? (await Promise.resolve(effects.servingCommit?.()).catch(() => null)) ?? null;
  const slug = config.repository.toLowerCase();
  const dashboard = isReleaseRepository(slug);
  // A checkout that has not fetched the deploy reads it again next cycle; a commit with no declaration declares no url.
  const fetched = !dashboard && served && served !== cursor.served && await git(['rev-parse', '--verify', '--quiet', `${served}^{commit}`]).then(() => true, () => false);
  let currentPages: string[] | null = null;
  if (fetched && served) {
    const { file, pages } = await readFeaturePages(git, served);
    currentPages = pages;
    if (pages.length) {
      delete state.actions[qaWalkMissingKey];
      if (cursor.served) { cursor.since ??= cursor.served; cursor.pages = []; cursor.owed = true; }
    } else {
      storeAction(state, qaWalkMissingKey, { kind: 'attention', work: null, principal: null, state: 'waiting', detail: qaPagesMissing(file), attempts: 1, epoch: null, cycle: state.cycle, at: new Date(clock).toISOString() });
      cursor.owed = false; cursor.pages = []; cursor.since = null;
    }
    cursor.served = served;
  }
  if (dashboard && served && served !== cursor.served) {
    delete state.actions[qaWalkMissingKey];
    // The first served commit the loop reads is where it starts; a checkout that has not fetched a deploy reads it again next cycle.
    const changed = cursor.served ? await git(['diff', '--name-only', `${cursor.served}..${served}`, '--', 'web/']).catch(() => null) : '';
    if (changed !== null) {
      const files = changed.split('\n').map(line => line.trim()).filter(Boolean);
      if (files.length) { cursor.since ??= cursor.served; cursor.pages = [...new Set([...cursor.pages, ...changedRoutes(files)])]; cursor.owed = true; }
      cursor.served = served;
    }
  }
  if (JSON.stringify([cursor, state.actions[qaWalkMissingKey] ?? null]) !== before) await effects.persist(state);
  if (!cursor.owed || running || (cursor.lastAt && clock - Date.parse(cursor.lastAt) < qaWalkIntervalMs) || !cursor.served) return [];
  if (!dashboard && !record?.url) return [];
  const sha = cursor.served;
  const pages = dashboard ? walkPages(cursor.pages, cursor.walks) : (currentPages ?? (await readFeaturePages(git, sha)).pages);
  if (!dashboard && !pages.length) return [];
  const deployed = new Set((await reads.git(['rev-list', `${cursor.since}..${sha}`]).catch(() => '')).split('\n').map(line => line.trim()).filter(Boolean));
  const items = snapshot.work.filter(item => item.delivery?.mergeSha && deployed.has(item.delivery.mergeSha));
  Object.assign(cursor, { owed: false, pages: [], since: null, lastAt: new Date(clock).toISOString(), walks: cursor.walks + 1 });
  await effects.persist(state);
  running = true;
  log(`[mainworks-master] cycle ${state.cycle}: QA walk of ${sha.slice(0, 12)} launched on ${pages.join(', ')}`);
  return [Promise.resolve().then(() => launch({ sha, pages, items, work: snapshot.work, url: dashboard ? null : record?.url ?? null }))
    .then(result => log(`[mainworks-master] QA walk of ${sha.slice(0, 12)}: ${result.defects.length} defect(s), filed ${result.filed.join(', ') || 'none'}, noted on ${result.noted.join(', ') || 'none'}, refused ${result.refused.length} write(s)`))
    .catch(error => log(`[mainworks-master] QA walk of ${sha.slice(0, 12)} failed: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => { running = false; })];
}

// Concern: the serving and health readers — what the deploy record, the base branch's tip and the app's health endpoint say is live. Read-only, for status, the header and Delivery's counts.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { GitRunner } from './merge-writer/local-observation.js';
import { serveRecordPath, readServeRecord, type ServeCheck } from './serve-app.js';
import { servedCommit } from './production-watch.js';
import type { Work } from './model/work.js';
import { appOnboarding, type AppOnboarding } from './model/onboarding-work.js';
import { configPath, readConfig } from './model/repository-policy.js';
import { deployRecordPath, readDeployRecord, readJsonRecord, sameRepo, shaRe } from './deploy-watch.js';

export interface ManagedDeploy { repository: string; configured: boolean; tip: string | null; at: string | null; main: string | null; pending: number | null }

function configuredDeploy(root: string | null | undefined, repository: string) {
  const record = root ? readDeployRecord(deployRecordPath(root)) : null;
  return { record, configured: !!record && sameRepo(record.repository, repository) };
}

export async function readMainAndPending(root: string | null | undefined, baseBranch: string, commit: string | null, read: ((args: readonly string[]) => Promise<string | null>) | null, quiet = false) {
  if (!root || !read) return { main: null, pending: null };
  let main: string | null = null, pending: number | null = null;
  const safeRead = async (args: readonly string[]) => { try { return (await read(args))?.trim() ?? null; } catch { return null; } };
  for (const ref of [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`]) {
    const sha = await safeRead(quiet ? ['rev-parse', '--verify', '--quiet', ref] : ['rev-parse', '--verify', ref]);
    if (sha && shaRe.test(sha)) { main = sha; break; }
  }
  // GY-5708: a checkout serving main has nothing pending; on a loaded host each git spawn took seconds.
  if (commit && main && commit === main) pending = 0;
  else if (commit && main) {
    const count = await safeRead(['rev-list', '--count', `${commit}..${main}`]);
    pending = count && /^\d+$/.test(count) ? Number(count) : null;
  }
  return { main, pending };
}

export async function managedDeploy(repository: string, baseBranch: string, root: string | null | undefined, git?: GitRunner | null): Promise<ManagedDeploy> {
  const { record, configured } = configuredDeploy(root, repository);
  const { main, pending } = await readMainAndPending(root, baseBranch, configured ? record!.tip : null, git ? async args => { const out = await git(args); return out.status === 0 ? out.stdout : null; } : null, true);
  return { repository, configured, tip: configured ? record!.tip : null, at: configured && record!.tip ? record!.at : null, main, pending };
}

// Every /api/status read asks this of the same directory: it is read once, not on each poll's event loop turn.
const toplevels = new Map<string, string | null>();
export const repositoryToplevel = (directory: string): string | null => {
  if (!toplevels.has(directory)) {
    try { toplevels.set(directory, execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); } catch { return null; }
  }
  return toplevels.get(directory)!;
};

// A commit's declaration file, or its absence, never changes: main's is read once, not twice on every status poll.
const configs = new Map<string, Promise<string>>();
export const configJsonAt = (git: GitRead, commit: string): Promise<string> => {
  if (configs.size >= 64) configs.clear();
  if (!configs.has(commit)) configs.set(commit, readConfig(file => git(['show', `${commit}:${file}`])));
  return configs.get(commit)!;
};

export type GitRead = (args: readonly string[]) => Promise<string>;

export interface ServingReport {
  onboarding: AppOnboarding;
  unconfigured: boolean;
  commit: string | null;
  main: string | null;
  deployedAt: string | null;
  atMain: boolean | null;
  failedDeploy: { tip: string | null; reason: string | null; restoring: string | null } | null;
  pending: number | null;
  serve: { url: string | null; failure: { commit: string; reason: string | null } | null; check: ServeCheck | null } | null;
}

/**
 * GY-5685: the commit a detached checkout holds. A trial or e2e shard works in a fresh clone whose
 * HEAD is the commit under test and which carries no branch or remote ref (scripts/e2e-shard.mjs), so
 * the base branch cannot be resolved there while the declaration file is still in the tree.
 */
const checkedOutCommit = async (git: GitRead | null | undefined): Promise<string | null> => {
  if (!git) return null;
  try { const sha = (await git(['rev-parse', '--verify', 'HEAD']))?.trim(); return sha && shaRe.test(sha) ? sha : null; } catch { return null; }
};

export async function servingReport(root: string | null | undefined, repository: string, baseBranch: string, git?: GitRead | null): Promise<ServingReport> {
  const { record, configured } = configuredDeploy(root, repository);
  const serve = root ? readServeRecord(serveRecordPath(root)) : null;
  const commit = serve?.commit ?? (configured ? record!.tip : null);
  const serveFailure = serve?.failed ? { commit: serve.failed, reason: serve.reason } : null;
  const failed = serveFailure ? { tip: serveFailure.commit, reason: serveFailure.reason }
    : !serve && configured && record!.failed ? { tip: record!.failed, reason: record!.reason } : null;
  const { main, pending } = await readMainAndPending(root, baseBranch, commit, git ?? null);
  // GY-5685: with no base ref to name main, the declaration is read at the commit the checkout holds: the
  // project is never called un-onboarded while the file declaring its serve and feature map is right there.
  const declarationAt = main ?? await checkedOutCommit(git);
  let onboarding = appOnboarding(null);
  if (declarationAt && git) { try { onboarding = appOnboarding(JSON.parse(await configJsonAt(git, declarationAt))); } catch { /* missing or invalid */ } }
  return {
    onboarding, unconfigured: !commit && !configured, commit, main, pending,
    deployedAt: serve?.commit ? serve.started ?? serve.at : configured && record!.tip ? record!.at : null,
    atMain: commit && main ? commit === main : null,
    failedDeploy: failed ? { ...failed, restoring: !serve && configured ? record!.restore ?? null : null } : null,
    serve: serve ? { url: serve.url ?? null, failure: serveFailure, check: serve.check ?? null } : null,
  };
}

let health: { url: string; at: number; commit: string | null; observed: { commit: string; at: string } | null } | null = null;
async function healthCommit(url: string, now: number, fetcher: typeof fetch): Promise<string | null> {
  const ask = async (entry: NonNullable<typeof health>) => {
    entry.commit = await servedCommit(url, fetcher).catch(() => null);
    if (entry.commit) entry.observed = { commit: entry.commit, at: new Date(now).toISOString() };
    return entry.commit;
  };
  if (health?.url !== url) { const entry = health = { url, at: now, commit: null, observed: null }; return ask(entry); }
  if (now - health.at >= 60_000) { health.at = now; void ask(health); }
  return health.commit;
}

export function healthUrlIn(root: string | null | undefined): string | null {
  const url = root ? readJsonRecord<{ app?: { healthUrl?: unknown } }>(configPath({ existsSync }, { join }, root))?.app?.healthUrl : null;
  return typeof url === 'string' && /^https?:\/\//.test(url) ? url : null;
}

/** The health endpoint's own observation, without the deploy/build fallbacks used by liveRelease. */
export async function observedServing(root: string | null | undefined, now = Date.now()) {
  const url = healthUrlIn(root);
  if (!url) return null;
  await healthCommit(url, now, fetch);
  const observed = health?.url === url ? health.observed : null;
  return observed ? { ...observed, stale: !health?.commit || now - Date.parse(observed.at) > 120_000 } : null;
}

/**
 * GY-5428: the commit every count reads a merge live from — the one Delivery counts 'awaiting release' from. Where
 * the repository declares app.healthUrl it is that endpoint's last observation, stale or not: a deploy record never
 * stands in for an endpoint that did not answer, or a merge the record holds but users lack would count as live.
 */
export async function countedServing(root: string | null | undefined, served: string | null, now = Date.now()): Promise<string | null> {
  return (await observedServing(root, now))?.commit ?? served;
}

export interface LiveRelease { commit: string; waiting: string[] }

export async function liveRelease(root: string | null | undefined, served: string | null, main: string | null, work: readonly Pick<Work, 'key' | 'stage' | 'delivery'>[], git: GitRead | null | undefined, options: { now?: number; fetcher?: typeof fetch } = {}): Promise<LiveRelease | null> {
  const url = healthUrlIn(root);
  const answered = url ? await healthCommit(url, options.now ?? Date.now(), options.fetcher ?? fetch) : null;
  if (!git || !main || !(answered ?? served)) return null;
  // GY-5708: serving main, nothing waits, and main's tip is already a commit: no git spawn.
  if ((answered ?? served) === main) return { commit: main, waiting: [] };
  try {
    const commit = (await git(['rev-parse', '--verify', `${answered ?? served}^{commit}`])).trim();
    const notLive = new Set((await git(['rev-list', `${commit}..${main}`])).split('\n').map(line => line.trim()).filter(Boolean));
    return { commit, waiting: work.filter(item => item.stage === 'done' && item.delivery?.mergeSha && notLive.has(item.delivery.mergeSha)).map(item => item.key) };
  } catch { return null; }
}

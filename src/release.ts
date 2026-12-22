import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { legacyName } from '../bin/legacy-names.mjs';
import { setting } from './setting.js';
import { stateDirectory } from './install/layout.js';

/** A date version: YYYY.M.D for a day's first promotion, YYYY.M.D.N for the next ones. */
export const datedVersionPattern = /^(\d{4})\.([1-9]\d?)\.([1-9]\d?)(?:\.([1-9]\d*))?$/;
/**
 * The tags git is asked for when a commit's dated tag is read: the dated-version shape's prefix, four digits and a dot
 * (an fnmatch glob, where a dot is a dot). Git peels only the tags a listing pattern matches, so the rc/, rc-uat/ and v
 * tags beside the dated ones are never opened: listing every tag cost 2.4 CPU-s, these cost 0.04. The JS filter stays.
 */
export const datedTagGlob = '[0-9][0-9][0-9][0-9].*';
/** Mainworks's own base branch: every install follows its tip, whatever base branch the managed repository uses. Kept under mainworksBaseBranch for the archived predecessor deploy watcher (tests/fixtures/deploy-predecessor/upgrade.ts.txt). */
export const mainworksBaseBranch = 'main';
export const imageRepository = 'ghcr.io/cryptob1/mainworks';
/** The Mainworks installation this code runs from. */
export const installationRoot = fileURLToPath(new URL('..', import.meta.url));
/** The GitHub repository this code ships from: the image repository's owner/name (GY-5582). */
export const mainworksRepository = imageRepository.slice(imageRepository.indexOf('/') + 1);
/**
 * GY-3199: Mainworks's canonical upstream — the URL every install's deploy watch fetches the
 * latest batch-gate-verified commit from: the repository this code ships from, never an install's
 * own origin (which may be a fork or a mirror), over the host's existing git access.
 */
export const mainworksUpstreamUrl = `https://github.com/${mainworksRepository}`;
/** GY-3199: the ref Mainworks's own batch gate moves to its latest verified commit, which every install's watch reads. */
export const mainworksVerifiedRef = 'refs/mainworks/verified';
/**
 * Whether `repository` is Mainworks's own: the official repository under its current or its original
 * name (GY-5888). Existing self-installs can retain the original GitHub slug in either record, so
 * each publication — the verified ref and the release tag — accepts both, and a fork neither.
 */
export const isReleaseRepository = (repository?: string | null) => {
  const slug = repository?.toLowerCase();
  return slug === mainworksRepository || slug === `cryptob1/${legacyName}`;
};
/**
 * GY-3214: the images Mainworks's batch gate publishes for each commit it verifies, which an
 * install pulls instead of building. MAINWORKS_IMAGE_REGISTRY names another registry (a mirror).
 */
export const publishedImages = (commit: string, env: NodeJS.ProcessEnv = process.env) => {
  const registry = setting('IMAGE_REGISTRY', env)?.trim() || imageRepository.slice(0, imageRepository.lastIndexOf('/'));
  return { server: `${registry}/mainworks:${commit}`, trial: `${registry}/mainworks-trial:${commit}` };
};

/** Orders date versions; the latest sorts last. */
export function compareDateVersions(a: string, b: string) {
  const parts = (v: string) => (datedVersionPattern.exec(v) ?? []).slice(1).map(p => Number(p ?? 0));
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 4; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export interface Release { version: string; revision: string; released: boolean }

/**
 * The release a checkout is: the latest dated tag on its HEAD, else `unreleased <short sha>`.
 * Without a Git checkout (an image) it reads the revision the build stamped.
 */
export function checkoutRelease(cwd: string, fallbackRevision = 'unknown'): Release {
  const git = (...args: string[]) => {
    const run = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
    return run.status === 0 ? run.stdout.trim() : null;
  };
  return releaseOf(git('rev-parse', 'HEAD') ?? fallbackRevision, git('tag', '-l', datedTagGlob, '--points-at', 'HEAD'));
}
/** GY-5706: the same release, read off the event loop, for the control plane: its spawnSync froze every request behind the tag listing. */
async function checkoutReleaseRead(cwd: string, fallbackRevision: string): Promise<Release> {
  const git = (...args: string[]) => new Promise<string | null>(resolve =>
    execFile('git', args, { cwd, encoding: 'utf8', timeout: 5_000 }, (error, stdout) => resolve(error ? null : String(stdout).trim())));
  return releaseOf(await git('rev-parse', 'HEAD') ?? fallbackRevision, await git('tag', '-l', datedTagGlob, '--points-at', 'HEAD'));
}
function releaseOf(revision: string, tagListing: string | null): Release {
  const version = (tagListing ?? '').split('\n').filter(tag => datedVersionPattern.test(tag)).sort(compareDateVersions).at(-1);
  return version ? { version, revision, released: true } : { version: `unreleased ${revision.slice(0, 12)}`, revision, released: false };
}

/**
 * The release a build stamped through `MAINWORKS_VERSION` (with the revision `MAINWORKS_BUILD_REVISION`
 * names), or null when it stamped none it recognises. An image has no `.git`, so its stamp is its
 * release: a promoted image's date version, a candidate image's `unreleased <sha>`, or the X.Y.Z a
 * `vX.Y.Z` tag carried. The Dockerfile's `0.0.0-dev` default is no release.
 */
export function stampedRelease(env: NodeJS.ProcessEnv, revisionOf: () => string): Release | null {
  const version = setting('VERSION', env)?.trim();
  if (!version) return null;
  const released = datedVersionPattern.test(version) || /^\d+\.\d+\.\d+$/.test(version);
  if (!released && !/^unreleased [0-9a-f]{7,40}$/.test(version)) return null;
  const stamped = setting('BUILD_REVISION', env);
  return { version, revision: stamped && stamped !== 'unknown' ? stamped : revisionOf(), released };
}

/**
 * GY-3317: the commit a CLI release tree recorded when it was created (bin/cli-release.mjs). A
 * release is a Git worktree whose `.git` names the source checkout of the host that made it, so a
 * tree copied to another host cannot be read by Git; this file still names the code it holds.
 */
export const releaseIdentityPath = (root: string) => join(stateDirectory(root), 'cli-ready');
export const recordedCommit = (root: string) => {
  try { const value = readFileSync(releaseIdentityPath(root), 'utf8').trim(); return /^[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : null; } catch { return null; }
};
/** GY-3569: record the commit a release tree now holds; every checkout move writes it, so a caller that cannot run git reads the code it runs. */
export const recordCommit = (root: string, commit: string) => {
  const file = releaseIdentityPath(root);
  mkdirSync(stateDirectory(root), { recursive: true });
  writeFileSync(file, commit.toLowerCase());
  return file;
};
let ownCheckout: Release | undefined, ownCheckoutRead: Promise<Release> | undefined;
const ownFallback = () => recordedCommit(installationRoot) || setting('BUILD_REVISION') || 'unknown';
const checkout = () => ownCheckout ??= checkoutRelease(installationRoot, ownFallback());
/**
 * This process's release, which `mainworks version`, `/healthz` and the install defaults all report:
 * the build's stamp when it has one, else the checkout's dated tag or `unreleased <sha>` (read once).
 */
export const cliRelease = (): Release => stampedRelease(process.env, () => checkout().revision) ?? checkout();

/**
 * The version and revision this process is running, as `/healthz` and `/api/status` report it: the
 * release `mainworks version` names, with only a build-stamped revision, since a checkout's HEAD may
 * not be the code it serves (its served commit is `/healthz` `commit`).
 */
export const releaseInfo = () => {
  const stamped = stampedRelease(process.env, () => 'unknown');
  return { version: (stamped ?? cliRelease()).version, revision: stamped?.revision ?? (setting('BUILD_REVISION') || 'unknown') };
};
/** `releaseInfo` for a request the control plane answers (GY-5706): the checkout's release is read once, without blocking other requests. */
export const releaseInfoRead = async () => {
  if (!ownCheckout && !stampedRelease(process.env, () => 'unknown')) ownCheckout = await (ownCheckoutRead ??= checkoutReleaseRead(installationRoot, ownFallback()));
  return releaseInfo();
};

export {  schemaVersion } from './store/schema-lineage.js';

/** One commit, one npm version, using the commit's own UTC date. SemVer 2.0.0 forbids leading zeros on all-digit prerelease identifiers, so strip them to match npm's canonical version. */
export function publishedVersion(commit: string, committedAt: Date) {
  const short = commit.slice(0, 12);
  const prerelease = /^0\d+$/.test(short) ? short.replace(/^0+(?=\d)/, '') : short;
  return `${committedAt.getUTCFullYear()}.${committedAt.getUTCMonth() + 1}.${committedAt.getUTCDate()}-${prerelease}`;
}

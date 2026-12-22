import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { affectsArchitecture, defaultGit, extractArchitecture, type ArchitectureDocument, type Git } from '../architecture/extract.js';
import type { Cycle } from './cycle.js';
import type { DaemonState } from './state.js';

/** GY-4976: the most blobs one cycle's extraction reads; a larger first extraction completes over the following cycles. */
export const architecturePassReads = 4_000;

/** What the loop's architecture step reads and writes: the base checkout, its cache, and the control plane. */
export interface ArchitectureEffects {
  /** The checkout whose base ref the step maps; the attempt worktrees share its objects. */
  repo: string;
  /** The base tip's ref, the one the merge writer fetches (`refs/remotes/origin/main`). */
  ref: string;
  repository: string;
  /** The blob-fact cache and the step's own record of what it last posted. */
  cacheDir: string;
  /** Optional: the currently served commit (from the deploy/serve record), built first on a fresh install or upgrade when it differs from the base tip. */
  served?: () => string | null;
  maxReads?: number;
  git?: (repo: string) => Git;
  /** POST a graph: the document, a same_as revision, or a partial pass's counts. */
  postGraph: (body: GraphPost) => Promise<unknown>;
  /** POST the changed paths of this host's live attempt worktrees. */
  postOverlays: (body: OverlayPost) => Promise<unknown>;
  /** GY-4980: file at most five investigator asks per pass for inferred links without a standing ruling. */
  investigate?: (body: { repository: string; revision: string }) => Promise<unknown>;
  /** GY-5111: file at most three investigator asks per pass for internal components whose shape fingerprint has no brief and no brief in 24 h. */
  brief?: (body: { repository: string; revision: string }) => Promise<unknown>;
}

export type GraphPost = { repository: string; revision?: string }
  & (
    | { revision: string; document: ArchitectureDocument }
    | { revision: string; sameAs: string }
    | { revision: string; partial: true; counts: { blobs: number; read: number; remaining: number } }
    | { error: string; nextRetryAt?: string }
  );
export interface Overlay { work: string; key: string; host: string; paths: string[]; components: { id: string; name: string }[] }
export interface OverlayPost { repository: string; host: string; overlays: Overlay[] }

/** The step's record: the last revision posted, and the document it maps to. */
interface Saved { posted: string | null; document: ArchitectureDocument | null }
const lastOverlays = new WeakMap<ArchitectureEffects, string>();
const investigatedRevision = new WeakMap<ArchitectureEffects, string>();
const briefedRevision = new WeakMap<ArchitectureEffects, string>();

async function readSaved(file: string): Promise<Saved> {
  try { return JSON.parse(await readFile(file, 'utf8')) as Saved; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return { posted: null, document: null }; throw error; }
}
async function writeSaved(dir: string, file: string, saved: Saved) {
  await mkdir(dir, { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(saved));
  await rename(`${file}.tmp`, file);
}

/** The base tip's graph to post: same_as when the merge touched nothing the document reads, else re-extracted on cached blob facts within the pass bound. */
async function planGraph(effects: ArchitectureEffects, saved: Saved, git: Git): Promise<{ post: GraphPost; next: Saved } | null> {
  // A checkout that has not fetched its base yet has nothing to map.
  const tip = (await git(['rev-parse', '--verify', '-q', `${effects.ref}^{commit}`]).catch(() => '')).trim();
  if (!tip || tip === saved.posted) return null;
  // On a fresh build after upgrade or connect, build the served revision first if it differs from the base tip so the Map appears immediately.
  let target = tip;
  if (!saved.posted) {
    const servedSha = effects.served?.()?.trim();
    if (servedSha && servedSha !== tip) {
      const resolved = (await git(['rev-parse', '--verify', '-q', `${servedSha}^{commit}`]).catch(() => '')).trim();
      if (resolved) target = resolved;
    }
  }
  const base = { repository: effects.repository, revision: target };
  if (saved.document) {
    const changed = (await git(['diff', '--name-only', '-z', saved.document.revision, target])).split('\0').filter(Boolean);
    if (!changed.some(affectsArchitecture)) {
      return { post: { ...base, sameAs: saved.document.revision }, next: { ...saved, posted: target } };
    }
  }
  const result = await extractArchitecture({ repo: effects.repo, revision: target, previous: saved.document, cacheDir: effects.cacheDir, maxReads: effects.maxReads ?? architecturePassReads, git });
  if ('partial' in result) {
    return { post: { ...base, partial: true, counts: { blobs: result.stats.blobs, read: result.stats.blobs - result.stats.blobs_remaining, remaining: result.stats.blobs_remaining } }, next: saved };
  }
  return { post: { ...base, document: result }, next: { posted: target, document: result } };
}

/** Where a path lands: the component whose modules hold it, else the one whose directory holds it most closely. */
const componentsOf = (document: ArchitectureDocument, paths: string[]) => {
  const found = new Map<string, { id: string; name: string }>();
  for (const path of paths) {
    const owner = document.components.find(component => component.modules.includes(path))
      ?? document.components.filter(component => component.kind !== 'external' && component.paths.some(dir => dir !== '.' && path.startsWith(`${dir}/`)))
        .sort((a, b) => Math.max(...b.paths.map(dir => dir.length)) - Math.max(...a.paths.map(dir => dir.length)))[0];
    if (owner) found.set(owner.id, { id: owner.id, name: owner.name });
  }
  return [...found.values()];
};

/** The paths an attempt worktree changed against the base: committed on its branch, uncommitted and untracked. */
async function changedPaths(git: Git, ref: string) {
  const fork = (await git(['merge-base', 'HEAD', ref])).trim();
  const [tracked, untracked] = await Promise.all([git(['diff', '--name-only', '-z', fork]), git(['ls-files', '--others', '--exclude-standard', '-z'])]);
  return [...new Set([...tracked.split('\0'), ...untracked.split('\0')].filter(Boolean))].sort();
}

/** The live-leased items whose current attempt's worktree is on this host, with the paths each changed. */
async function overlayPass(cycle: Cycle, effects: ArchitectureEffects, document: ArchitectureDocument | null, gitFor: (repo: string) => Git) {
  const host = cycle.config.hostId;
  const overlays: Overlay[] = [];
  for (const item of cycle.snapshot.work) {
    if (!item.lease || Date.parse(item.lease.expiresAt) <= cycle.clock) continue;
    const space = item.workspaces?.find(entry => entry.epoch === item.lease!.epoch && entry.host === host);
    if (!space) continue;
    const paths = await changedPaths(gitFor(space.path), effects.ref).catch(() => null);
    if (paths) overlays.push({ work: item.id, key: item.key, host, paths: paths.slice(0, 500), components: document ? componentsOf(document, paths) : [] });
  }
  const body: OverlayPost = { repository: effects.repository, host, overlays };
  const text = JSON.stringify(body);
  // Nothing in flight here and nothing posted before: there is nothing to replace.
  if ((lastOverlays.get(effects) ?? JSON.stringify({ ...body, overlays: [] })) === text) return;
  await effects.postOverlays(body);
  lastOverlays.set(effects, text);
}

/** GY-4976: one bounded pass beside the merge writer: the base tip's graph, then the changed paths of this host's live worktrees. */
async function architecturePass(cycle: Cycle) {
  const effects = cycle.effects.architecture;
  if (!effects) return;
  const gitFor = effects.git ?? defaultGit, file = join(effects.cacheDir, 'posted.json');
  const saved = await readSaved(file);
  let next = saved, failure: unknown = null;
  let plan: { post: GraphPost; next: Saved } | null = null;
  try { plan = await planGraph(effects, saved, gitFor(effects.repo)); }
  catch (error) {
    failure = error;
    const message = error instanceof Error ? error.message : String(error);
    const nextRetryAt = new Date(cycle.clock + Math.max(1, cycle.config.run.intervalSeconds) * 1000).toISOString();
    await effects.postGraph({ repository: effects.repository, error: message.slice(0, 2000), nextRetryAt }).catch(() => {});
  }
  if (plan) {
    try {
      await effects.postGraph(plan.post);
      next = plan.next;
    } catch (error) {
      failure = error;
    }
  }
  if (next !== saved) await writeSaved(effects.cacheDir, file, next);
  if (effects.investigate && next.document && investigatedRevision.get(effects) !== next.document.revision && next.document.edges.some(edge => edge.confidence === 'inferred')) {
    try {
      const result = await effects.investigate({ repository: effects.repository, revision: next.document.revision }) as { asks?: unknown[] } | undefined;
      if (!result?.asks?.length) investigatedRevision.set(effects, next.document.revision);
    } catch (error) { failure ??= error; }
  }
  if (effects.brief && next.document && briefedRevision.get(effects) !== next.document.revision && next.document.components.some(component => component.kind !== 'external')) {
    try {
      const result = await effects.brief({ repository: effects.repository, revision: next.document.revision }) as { asks?: unknown[] } | undefined;
      if (!result?.asks?.length) briefedRevision.set(effects, next.document.revision);
    } catch (error) { failure ??= error; }
  }
  await overlayPass(cycle, effects, next.document, gitFor);
  if (failure) throw failure;
}

/** The graph upload and all live-worktree scans can together outlast the cycle. Finish one pass
 * beside it, retaining its outcome for the next cycle's normal failure reporting and retry. */
export const architectureWaitMs = 10_000;
interface Pass { done: Promise<void>; settled: boolean; error?: unknown }
const passes = new WeakMap<DaemonState, Pass>();

export async function architectureStep(cycle: Cycle) {
  if (!cycle.effects.architecture) return;
  let pass = passes.get(cycle.state);
  if (pass?.settled) {
    passes.delete(cycle.state);
    if (pass.error !== undefined) throw pass.error;
    pass = undefined;
  }
  if (!pass) {
    pass = { done: Promise.resolve(), settled: false };
    const started = pass;
    started.done = architecturePass(cycle).catch(error => { started.error = error; }).finally(() => { started.settled = true; });
    passes.set(cycle.state, started);
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([started.done, new Promise<void>(resolve => { timer = setTimeout(resolve, architectureWaitMs); })]); }
    finally { clearTimeout(timer); }
  }
  if (pass.settled) {
    passes.delete(cycle.state);
    if (pass.error !== undefined) throw pass.error;
  }
}

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import { posix } from 'node:path';
import { resolveRelativeImport } from '../cli/relative-imports.js';
import { configFile, configFiles } from '../model/repository-policy.js';
import { commandEntries } from './command-entries.js';
import { assignComponentIdentities, createResponsibilityInferrer, type DraftComponent as Draft } from './extract-identity.js';
import { extractors as defaultExtractors } from './extractors/index.js';
import { districtOf } from './layout.js';
import { populateRecent } from './recent.js';
import { lineOf, pythonPattern, readFacts, resolvePythonImport, sourcePattern, utf8, type SourceFacts } from './source-facts.js';
import { type Evidence, type Extractor, type Unit } from './units.js';

export type { Evidence };

/**
 * The architecture document of one revision of a TypeScript/Node repository (GY-4973): its components
 * (workspace packages, source directories, external packages), what each is for, how big it is, and
 * the links between them with file:line evidence. Everything is read from committed blobs, never the
 * worktree, and each blob's facts are cached by its object id.
 */
export interface ArchitectureDocument {
  schema: 'mainworks.architecture/1';
  revision: string;
  previous_revision: string | null;
  components: Component[];
  edges: Edge[];
  /** Ids no longer in the map, with the component a merge folded each into. */
  retired: { id: string; name: string; merged_into: string | null }[];
  /** What the extractors could not tell statically (a catch-all route, an app nothing starts), with the reason. */
  unknown: { subject: string; reason: string; evidence: Evidence[] }[];
  warnings: string[];
  stats: { blobs: number; blobs_read: number; blobs_cached: number };
}

export interface KeyFile {
  path: string;
  inDegree: number;
  exports: string[];
}

export interface RecentItem {
  key: string;
  title: string;
  sha: string;
  at: string;
}

export interface Component {
  id: string;
  name: string;
  kind: 'module' | 'library' | 'external' | 'service' | 'job' | 'storage';
  /** The district the building stands in: `external` for third-party packages, else its first path's top-level directory (`root` for root modules and root-level deploy files). */
  district: string;
  /** The partition rule that made this a component: workspace-package, source-directory, root-modules, override or external-package; for a service, job or storage the extractor that found it. */
  rule: string;
  paths: string[];
  manifest: string | null;
  responsibility: { text: string; rule: string };
  size: { modules: number; lines: number; bytes: number; excluded: number };
  /** For a service or job: the modules reachable from its entries and from no other service or job. */
  modules: string[];
  /** Up to five modules most imported by other components, each with its exported names. */
  keyFiles: KeyFile[];
  /** SHA-256 of the component's public shape (modules, exports, out-edges, routes, tables); unchanged by body-only edits. */
  fingerprint: string;
  /** Up to ten recent first-parent merged items (`Merge KEY-N: title`) whose commits touched this component's paths. */
  recent: RecentItem[];
  /** Services, jobs and storage (GY-4974): what starts it, from which entry modules, and the deploy-file lines that say so. */
  deploy?: {
    command: string | null;
    entries: string[];
    evidence: Evidence[];
    /** Components holding modules it reaches that another service or job reaches too. */
    libraries: string[];
    /** A job's loops: one per loop its entry starts. */
    wings: { name: string; evidence: Evidence[] }[];
  };
  /** Storage: its tables, each with the line that defines it. */
  tables?: { name: string; evidence: Evidence[] }[];
}

export interface Edge {
  from: string;
  to: string;
  /** deploy: compose depends_on or a URL naming the store; data: a query or ORM call on a table; event: a table one service inserts into and another polls. */
  kind: 'import' | 'call' | 'dependency' | 'deploy' | 'data' | 'event';
  confidence: 'observed' | 'inferred';
  table?: string;
  evidence: Evidence[];
}

/** GY-4976: a pass that met its read bound first: the blobs it still has to read, cached for the next pass. */
export interface PartialExtraction { schema: 'mainworks.architecture/1'; revision: string; partial: true; stats: { blobs: number; blobs_read: number; blobs_cached: number; blobs_remaining: number } }

export type Git = (args: string[], input?: string) => Promise<string>;

const testPattern = /\.(test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/;
/** Directories that hold no product source: dependencies, build output, vendored code, fixtures and tests. */
const skippedSegment = /^(\..+|node_modules|dist|build|out|coverage|vendor|third_party|fixtures|__fixtures__|__mocks__|__tests__|tests?|specs?|[\w.-]+-tests|__pycache__|venv)$/;
const builtins = new Set(builtinModules);

export const defaultGit = (repo: string): Git => (args, input) => new Promise((resolve, reject) => {
  const child = execFile('git', ['-C', repo, ...args], { encoding: 'latin1', maxBuffer: 1 << 30 }, (error, stdout, stderr) => error ? reject(new Error(`git ${args[0]}: ${stderr.trim() || error.message}`)) : resolve(stdout));
  if (input !== undefined) child.stdin!.end(input);
});

const lineText = (source: string, line: number) => (source.split('\n')[line - 1] ?? '').trim();

interface Override { name: string; paths?: string[]; kind?: Component['kind']; responsibility?: string; service?: string }
/** The declaration's `architecture` block; each malformed part is a warning and is ignored. */
function readOverrides(text: string | undefined, warnings: string[], file: string = configFile): { components: Override[]; exclude: string[] } {
  const result = { components: [] as Override[], exclude: [] as string[] };
  if (text === undefined) return result;
  let config: unknown;
  try { config = JSON.parse(text); } catch { warnings.push(`${file} is not valid JSON; the architecture block is ignored`); return result; }
  const block = (config as { architecture?: unknown })?.architecture;
  if (block === undefined) return result;
  if (!block || typeof block !== 'object' || Array.isArray(block)) { warnings.push(`${file} architecture must be an object; it is ignored`); return result; }
  const { components = [], exclude = [] } = block as { components?: unknown; exclude?: unknown };
  if (!Array.isArray(exclude) || exclude.some(entry => typeof entry !== 'string')) warnings.push(`${file} architecture.exclude must be a list of paths; it is ignored`);
  else result.exclude = exclude.map(entry => entry.replace(/\/+$/, ''));
  if (!Array.isArray(components)) { warnings.push(`${file} architecture.components must be a list; it is ignored`); return result; }
  components.forEach((entry: any, index) => {
    const problem = !entry || typeof entry !== 'object' ? 'must be an object'
      : typeof entry.name !== 'string' || !entry.name.trim() ? 'name must be a non-empty string'
      : entry.paths !== undefined && (!Array.isArray(entry.paths) || entry.paths.some((path: unknown) => typeof path !== 'string')) ? 'paths must be a list of paths'
      : entry.kind !== undefined && !['module', 'library'].includes(entry.kind) ? 'kind must be module or library'
      : entry.responsibility !== undefined && typeof entry.responsibility !== 'string' ? 'responsibility must be a string'
      : entry.service !== undefined && typeof entry.service !== 'string' ? 'service must be a string' : null;
    if (problem) warnings.push(`${file} architecture.components[${index}]: ${problem}; it is ignored`);
    else result.components.push({ ...entry, paths: entry.paths?.map((path: string) => path.replace(/\/+$/, '')) });
  });
  return result;
}

/** Workspace package directories from pnpm-workspace.yaml or package.json `workspaces`: `dir/*`, `dir/**` and exact paths. */
function workspaceGlobs(rootManifest: any, pnpmWorkspace: string | undefined): string[] {
  if (pnpmWorkspace !== undefined) {
    const list = /^packages:\s*\n((?:[ \t]*(?:-.*|#.*)?\n?)*)/m.exec(pnpmWorkspace)?.[1] ?? '';
    return [...list.matchAll(/^[ \t]*-[ \t]*(['"]?)([^'"\n#]+?)\1[ \t]*$/gm)].map(match => match[2]!.trim()).filter(glob => !glob.startsWith('!'));
  }
  const workspaces = rootManifest?.workspaces;
  return (Array.isArray(workspaces) ? workspaces : Array.isArray(workspaces?.packages) ? workspaces.packages : []).filter((glob: unknown) => typeof glob === 'string' && !glob.startsWith('!'));
}
const globMatches = (glob: string, dir: string) => {
  const pattern = glob.replace(/\/+$/, '').split('/').map(part => part === '**' ? '.*' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('/');
  return new RegExp(`^${pattern}$`).test(dir);
};
const packageName = (specifier: string) => specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]!;

export interface ExtractOptions {
  repo: string;
  revision: string;
  /** The document of an earlier revision: ids carry over by manifest name, path, then Git rename following. */
  previous?: ArchitectureDocument | null;
  /** Where blob facts are cached by object id; a second extraction of the same revision reads no blob. */
  cacheDir?: string;
  git?: Git;
  /** GY-4976: the most blobs one call reads; past it the call caches what it read and answers a partial extraction. */
  maxReads?: number;
  /** Deploy and storage extractors; src/architecture/extractors/ by default. */
  extractors?: Extractor[];
}

/** Directories that never hold a module the document reads. */
const kept = (path: string) => !path.split('/').slice(0, -1).some(segment => skippedSegment.test(segment));
/** GY-4976: whether a change to this path can change the document; a merge touching none of them maps to the previous revision's. */
export const affectsArchitecture = (path: string) => kept(path) && (posix.basename(path) === 'package.json' || /(^|\/)readme\.md$/i.test(path)
  || (sourcePattern.test(path) && !testPattern.test(path)) || (configFiles as readonly string[]).includes(path) || path === 'pnpm-workspace.yaml'
  || defaultExtractors.some(extractor => extractor.files?.(path)));

export async function extractArchitecture(options: ExtractOptions & { maxReads: number }): Promise<ArchitectureDocument | PartialExtraction>;
export async function extractArchitecture(options: ExtractOptions): Promise<ArchitectureDocument>;
export async function extractArchitecture(options: ExtractOptions): Promise<ArchitectureDocument | PartialExtraction> {
  const git = options.git ?? defaultGit(options.repo);
  const revision = (await git(['rev-parse', '--verify', '-q', `${options.revision}^{commit}`]).catch(() => { throw new Error(`${options.revision} is not a commit in ${options.repo}`); })).trim();
  const tree = new Map<string, string>();
  for (const entry of (await git(['ls-tree', '-r', '-z', revision])).split('\0')) {
    const match = /^\d+ blob ([a-f0-9]+)\t(.*)$/s.exec(entry);
    if (match) tree.set(utf8(match[2]!), match[1]!);
  }
  const paths = new Set(tree.keys());
  const manifests = [...paths].filter(path => posix.basename(path) === 'package.json' && kept(path));
  const sources = [...paths].filter(path => sourcePattern.test(path) && !testPattern.test(path) && kept(path));
  const readmes = [...paths].filter(path => /(^|\/)readme\.md$/i.test(path) && kept(path));
  const extractors = options.extractors ?? defaultExtractors;
  const deployFiles = new Map(extractors.map(extractor => [extractor, [...paths].filter(path => extractor.files?.(path) && kept(path) && !sourcePattern.test(path))]));
  const declaration = configFiles.find(name => tree.has(name));
  const wanted = new Map([...manifests, ...sources, ...readmes, ...[...deployFiles.values()].flat(), ...(declaration ? [declaration] : []), 'pnpm-workspace.yaml'].filter(path => tree.has(path)).map(path => [path, tree.get(path)!]));
  const { facts, stats, remaining } = await readFacts(git, wanted, options.cacheDir, extractors, options.maxReads);
  if (remaining) return { schema: 'mainworks.architecture/1', revision, partial: true, stats: { ...stats, blobs_remaining: remaining } };
  const text = (path: string) => tree.has(path) ? (facts(path) as { text: string }).text : undefined;
  const source = (path: string) => facts(path) as SourceFacts;

  const warnings: string[] = [];
  const overrides = readOverrides(declaration ? text(declaration) : undefined, warnings, declaration);
  const json = (path: string) => { try { return JSON.parse(text(path) ?? 'null'); } catch { warnings.push(`${path} is not valid JSON; it is read as no manifest`); return null; } };
  const rootManifest = json('package.json');
  const globs = workspaceGlobs(rootManifest, text('pnpm-workspace.yaml'));
  const packages = manifests.map(path => posix.dirname(path)).filter(dir => dir !== '.' && globs.some(glob => globMatches(glob, dir)))
    .map(dir => ({ dir, manifest: json(`${dir}/package.json`) ?? {} })).sort((a, b) => b.dir.length - a.dir.length);
  const byManifest = new Map(packages.filter(entry => typeof entry.manifest.name === 'string').map(entry => [entry.manifest.name as string, entry]));
  const under = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

  // Partition: an override's paths, else the workspace package holding the module, else its source directory.
  const drafts = new Map<string, Draft>();
  const owner = new Map<string, Draft>();
  const nested = new Set(sources.filter(path => path.split('/').length >= 3).map(path => path.split('/')[0]!));
  for (const path of sources) {
    if (overrides.exclude.some(dir => under(path, dir))) continue;
    const override = overrides.components.find(entry => entry.paths?.some(dir => under(path, dir)));
    const pkg = packages.find(entry => under(path, entry.dir));
    const parts = path.split('/');
    const draft: Omit<Draft, 'modules' | 'paths'> & { path: string } = override?.paths
      ? { name: override.name, kind: override.kind ?? 'module', rule: 'override', path: override.paths.find(dir => under(path, dir))!, manifest: null, dir: null }
      : pkg ? { name: pkg.manifest.name ?? pkg.dir, kind: 'library', rule: 'workspace-package', path: pkg.dir, manifest: pkg.manifest.name ?? null, dir: pkg.dir }
      : parts.length === 1 ? { name: '(root modules)', kind: 'module', rule: 'root-modules', path: '.', manifest: null, dir: '.' }
      : parts.length === 2 && nested.has(parts[0]!) ? { name: `${parts[0]} (root modules)`, kind: 'module', rule: 'root-modules', path: parts[0]!, manifest: null, dir: parts[0]! }
      : parts.length === 2 ? { name: parts[0]!, kind: 'module', rule: 'source-directory', path: parts[0]!, manifest: null, dir: parts[0]! }
      : { name: `${parts[0]}/${parts[1]}`, kind: 'module', rule: 'source-directory', path: `${parts[0]}/${parts[1]}`, manifest: null, dir: `${parts[0]}/${parts[1]}` };
    let entry = drafts.get(draft.name);
    if (!entry) drafts.set(draft.name, entry = { ...draft, paths: new Set(), modules: [] });
    entry.paths.add(draft.path);
    entry.modules.push(path);
    owner.set(path, entry);
  }

  // Links: imports (relative through barrels, bare by manifest name, else an external package), HTTP calls to served routes, workspace: dependencies.
  const externals = new Map<string, Draft>();
  const edges = new Map<string, { from: Draft; to: Draft; kind: Edge['kind']; confidence: Edge['confidence']; table?: string; evidence: Evidence[] }>();
  const link = (from: Draft, to: Draft, kind: Edge['kind'], confidence: Edge['confidence'], evidence: Evidence[], table?: string) => {
    if (from === to) return;
    const key = `${from.kind}:${from.name}\0${to.kind}:${to.name}\0${kind}\0${confidence}\0${table ?? ''}`;
    const edge = edges.get(key) ?? edges.set(key, { from, to, kind, confidence, ...(table ? { table } : {}), evidence: [] }).get(key)!;
    edge.evidence.push(...evidence);
  };
  const targets = (file: string, seen = new Set<string>()): Draft[] => {
    if (seen.has(file)) return [];
    seen.add(file);
    const barrel = owner.has(file) ? source(file).reexports : null;
    if (!barrel) return owner.has(file) ? [owner.get(file)!] : [];
    return barrel.flatMap(specifier => { const next = resolveRelativeImport(file, specifier, paths); return next ? targets(next, seen) : []; });
  };
  const routes = [...owner].flatMap(([path, draft]) => source(path).routes.map(route => ({ ...route, file: path, draft })));
  const segments = (path: string) => path.split(/[?#]/)[0]!.replace(/\/+$/, '').split('/');
  const routeMatches = (route: string, call: string) => {
    const [a, b] = [segments(route), segments(call)];
    return a.length === b.length && a.every((part, index) => part === b[index] || part.startsWith(':') || part === '*' || b[index] === ':param');
  };
  for (const [path, from] of owner) {
    const facts = source(path);
    const isPython = pythonPattern.test(path);
    for (const imported of facts.imports) {
      const evidence = [{ path, line: imported.line, text: imported.text }];
      if (isPython) {
        const file = resolvePythonImport(path, imported.specifier, paths);
        if (file && owner.has(file)) link(from, owner.get(file)!, 'import', 'observed', evidence);
        continue;
      }
      if (/^\.{1,2}\//.test(imported.specifier)) {
        const file = resolveRelativeImport(path, imported.specifier, paths);
        for (const to of new Set(file ? targets(file) : [])) link(from, to, 'import', 'observed', evidence);
        continue;
      }
      const name = packageName(imported.specifier);
      if (!name || imported.specifier.startsWith('node:') || builtins.has(name) || /^[./#~]/.test(name)) continue;
      const pkg = byManifest.get(name);
      const to = pkg ? drafts.get(pkg.manifest.name) : externals.get(name) ?? externals.set(name, { name, kind: 'external', rule: 'external-package', paths: new Set(), manifest: name, modules: [], dir: null }).get(name)!;
      if (to) link(from, to, 'import', 'observed', evidence);
    }
    for (const call of facts.calls) {
      const route = routes.find(entry => routeMatches(entry.path, call.path));
      if (route) link(from, route.draft, 'call', call.inferred ? 'inferred' : 'observed', [{ path, line: call.line, text: call.text }, { path: route.file, line: route.line, text: route.text }]);
    }
  }
  for (const pkg of packages) {
    const from = drafts.get(pkg.manifest.name), manifestText = text(`${pkg.dir}/package.json`) ?? '';
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [name, range] of Object.entries(pkg.manifest[field] ?? {})) {
        const to = byManifest.has(name) ? drafts.get(name) : undefined;
        if (!from || !to || typeof range !== 'string' || !range.startsWith('workspace:')) continue;
        const offset = manifestText.indexOf(`"${name}"`);
        const line = offset < 0 ? 1 : lineOf(manifestText, offset);
        link(from, to, 'dependency', 'observed', [{ path: `${pkg.dir}/package.json`, line, text: lineText(manifestText, line) }]);
      }
    }
  }

  // Deploy and storage (GY-4974): units from deploy files become services, jobs and storage; each owns the modules only its entries reach.
  const unknown: ArchitectureDocument['unknown'] = [];
  const units = extractors.flatMap(extractor => extractor.units?.({ files: deployFiles.get(extractor)!.map(path => ({ path, text: text(path)! })), paths }) ?? []);
  const consumed = new Set<Unit>();
  const resolved = units.filter(unit => !unit.provides).map(unit => {
    const provider = unit.dockerfile && units.find(other => other.provides?.dockerfile === unit.dockerfile!.path && (unit.dockerfile!.target ? other.provides.stage === unit.dockerfile!.target : other.provides.final));
    if (!provider) return unit;
    consumed.add(provider);
    return { ...unit, command: unit.command ?? provider.command, cwd: posix.join(unit.dockerfile!.context, provider.cwd ?? '.'), serves: unit.serves || provider.serves, evidence: [...unit.evidence, ...provider.evidence] };
  });
  for (const unit of units) if (unit.provides?.final && !consumed.has(unit)) resolved.push({ ...unit, cwd: posix.join(/^Dockerfile$/.test(posix.basename(unit.provides.dockerfile)) ? posix.dirname(unit.provides.dockerfile) : '.', unit.cwd ?? '.') });
  const { entriesOf, packageEntry, state: commands } = commandEntries({ has: path => owner.has(path), paths, packages, byManifest, rootManifest, json, modulesOf: name => drafts.get(name)?.modules });
  // Reachability over imports: relative, and bare imports of workspace packages by manifest name.
  const reach = (entries: string[]) => {
    const seen = new Set<string>(), queue = [...entries];
    while (queue.length) {
      const path = queue.pop()!;
      if (seen.has(path) || !owner.has(path)) continue;
      seen.add(path);
      const isPython = pythonPattern.test(path);
      for (const imported of source(path).imports) {
        if (isPython) { const file = resolvePythonImport(path, imported.specifier, paths); if (file) queue.push(file); continue; }
        if (/^\.{1,2}\//.test(imported.specifier)) { const file = resolveRelativeImport(path, imported.specifier, paths); if (file) queue.push(file); continue; }
        const name = packageName(imported.specifier), pkg = byManifest.get(name);
        if (pkg) queue.push(...packageEntry(pkg, imported.specifier.slice(name.length + 1)));
      }
    }
    return seen;
  };
  const runtimes = new Map<string, Draft>();
  const unitDrafts = new Map<Unit, Draft>();
  for (const unit of resolved) {
    const rename = overrides.components.find(entry => entry.service === unit.name)?.name ?? unit.name;
    commands.ran = '';
    const entries = unit.entries ?? (unit.command ? entriesOf(unit.command, unit.cwd ?? '.') : []);
    const kind: Component['kind'] = unit.storage ? 'storage' : unit.kind ?? (unit.serves ? 'service' : 'job');
    if (!unit.storage && !entries.length) {
      unknown.push({ subject: rename, reason: unit.command ? `${unit.rule} runs \`${unit.command}\`${commands.ran && commands.ran !== unit.command ? ` (\`${commands.ran}\`)` : ''}, which names no module of this repository` : `${unit.rule} names no command and its image none`, evidence: unit.evidence });
      continue;
    }
    const name = unit.storage ?? rename;
    const key = `${kind}:${name}`;
    const draft = runtimes.get(key) ?? runtimes.set(key, { name, kind, rule: unit.rule, paths: new Set(), manifest: null, modules: [], dir: null, deploy: { command: unit.command ?? null, entries: [], evidence: [], libraries: [], wings: [] } }).get(key)!;
    draft.deploy!.entries = [...new Set([...draft.deploy!.entries, ...entries])].sort();
    draft.deploy!.evidence.push(...unit.evidence);
    for (const evidence of unit.evidence) draft.paths.add(evidence.path);
    unitDrafts.set(unit, draft);
  }
  for (const unit of resolved) for (const connection of unit.connects ?? []) {
    const peer = resolved.find(other => other.name === connection.name && other.evidence[0]?.path === unit.evidence[0]?.path);
    const from = unitDrafts.get(unit), to = peer && unitDrafts.get(peer);
    if (from && to) link(from, to, 'deploy', 'observed', [connection.evidence]);
  }
  const reached = new Map<Draft, Set<string>>();
  const reachedBy = new Map<string, Draft[]>();
  for (const draft of runtimes.values()) {
    if (draft.kind === 'storage') continue;
    const modules = reach(draft.deploy!.entries);
    reached.set(draft, modules);
    for (const path of modules) reachedBy.set(path, [...reachedBy.get(path) ?? [], draft]);
  }
  for (const [draft, modules] of reached) {
    draft.modules = [...modules].filter(path => reachedBy.get(path)!.length === 1);
    draft.deploy!.libraries = [...new Set([...modules].filter(path => reachedBy.get(path)!.length > 1).map(path => owner.get(path)!.name))];
    if (draft.kind === 'job') for (const entry of draft.deploy!.entries) for (const loop of source(entry).loops) {
      draft.deploy!.wings.push({ name: loop.name, evidence: [{ path: entry, line: loop.line, text: loop.text }] });
    }
    draft.responsibility = { text: `Runs ${draft.deploy!.command ? `\`${draft.deploy!.command}\`` : draft.deploy!.entries.join(', ')} (${[...draft.paths].join(', ')}).`, rule: 'deploy-command' };
  }
  // Tables: CREATE TABLE and pgTable definitions; data edges from each component's queries, event edges from inserts to SKIP LOCKED polls.
  const extracted = (path: string) => owner.has(path) ? Object.values(source(path).extracted) : extractors.filter(entry => entry.source && deployFiles.get(entry)!.includes(path)).map(entry => entry.source!(text(path)!));
  const tables = new Map<string, Evidence[]>(), variables = new Map<string, string>();
  for (const path of [...owner.keys(), ...new Set([...deployFiles.values()].flat())]) for (const facts of extracted(path)) for (const table of facts.tables ?? []) {
    tables.set(table.name, [...tables.get(table.name) ?? [], { path, line: table.line, text: table.text }]);
    if (table.variable) variables.set(table.variable, table.name);
  }
  let storage = [...runtimes.values()].find(draft => draft.kind === 'storage' && ['Postgres', 'MySQL'].includes(draft.name));
  if (!storage && tables.size) runtimes.set('storage:Postgres', storage = { name: 'Postgres', kind: 'storage', rule: 'tables', paths: new Set(), manifest: null, modules: [], dir: null, deploy: { command: null, entries: [], evidence: [], libraries: [], wings: [] } });
  if (storage) {
    storage.tables = [...tables].map(([name, evidence]) => ({ name, evidence })).sort((a, b) => a.name.localeCompare(b.name));
    for (const [path, draft] of owner) for (const facts of extracted(path)) for (const access of facts.access ?? []) {
      const table = access.table ?? variables.get(access.variable!);
      if (table && tables.has(table)) link(draft, storage, 'data', 'observed', [{ path, line: access.line, text: access.text }], table);
    }
    const uses = [...owner.keys()].flatMap(path => extracted(path).flatMap(facts => (facts.access ?? []).map(access => ({ ...access, path, table: access.table ?? variables.get(access.variable!) }))));
    for (const poll of uses.filter(access => access.op === 'poll')) for (const insert of uses.filter(access => access.op === 'insert' && access.table === poll.table)) {
      for (const consumer of reachedBy.get(poll.path) ?? []) for (const producer of reachedBy.get(insert.path) ?? []) {
        if (producer !== consumer) link(producer, consumer, 'event', 'inferred', [{ path: insert.path, line: insert.line, text: insert.text }, { path: poll.path, line: poll.line, text: poll.text }], poll.table);
      }
    }
  }
  for (const draft of runtimes.values()) if (draft.kind === 'storage') draft.responsibility = { text: `${draft.name}${draft.tables ? ` with ${draft.tables.length} tables` : ''}.`, rule: 'tables' };
  // Unknown: catch-all routes, and apps no deploy file, start script or bin starts.
  const catchAlls = new Map<Draft, Evidence[]>();
  for (const [path, draft] of owner) for (const route of source(path).catchAll) catchAlls.set(draft, [...catchAlls.get(draft) ?? [], { path, line: route.line, text: route.text }]);
  for (const [draft, evidence] of catchAlls) {
    const routes = [...new Set([...owner].filter(([, entry]) => entry === draft).flatMap(([path]) => source(path).catchAll.map(route => `\`${route.path}\``)))];
    unknown.push({ subject: draft.name, reason: `serves a catch-all route ${routes.join(', ')}; the routes behind it cannot be listed statically`, evidence });
  }
  const entries = [...runtimes.values()].flatMap(draft => draft.deploy!.entries);
  for (const pkg of packages) {
    const name = pkg.manifest.name ?? pkg.dir;
    if (!/(^|\/)apps\//.test(pkg.dir) || commands.started.has(pkg.dir) || entries.some(entry => under(entry, pkg.dir)) || !drafts.get(name)?.modules.length) continue;
    unknown.push({ subject: name, reason: 'no deploy file, start script or bin starts a module of this app', evidence: [{ path: `${pkg.dir}/package.json`, line: 1, text: (text(`${pkg.dir}/package.json`) ?? '').split('\n')[0]!.trim() }] });
  }

  const { importedCount, responsibility } = createResponsibilityInferrer({
    owner, source, text, paths, packages, byManifest, rootManifest, readmes,
    overrides: overrides.components, packageName, packageEntry,
  });

  const all = [...drafts.values(), ...externals.values()].sort((a, b) => a.name.localeCompare(b.name));
  const previous = options.previous ?? null;
  const { ids, retired } = await assignComponentIdentities({ git, revision, previous, all, owner });

  for (const draft of runtimes.values()) ids.set(draft, `${draft.kind}:${draft.name}`);
  for (const draft of runtimes.values()) if (draft.deploy) draft.deploy.libraries = draft.deploy.libraries.map(name => ids.get(drafts.get(name)!)!).sort();
  const outEdgesByDraft = new Map<Draft, Set<string>>();
  for (const edge of edges.values()) {
    let set = outEdgesByDraft.get(edge.from);
    if (!set) outEdgesByDraft.set(edge.from, set = new Set());
    set.add(`${ids.get(edge.to)!}\0${edge.kind}\0${edge.table ?? ''}`);
  }
  const components: Component[] = [...all, ...runtimes.values()].map(draft => {
    const counted = draft.modules.filter(path => !/\.d\.[cm]?ts$/.test(path) && !/\.min\.[cm]?js$/.test(path) && !source(path).generated);
    const sortedPaths = [...draft.paths].sort();
    const sortedModules = [...draft.modules].sort();
    const keyFiles: KeyFile[] = [...draft.modules]
      .sort((a, b) => (importedCount.get(b) ?? 0) - (importedCount.get(a) ?? 0) || a.localeCompare(b))
      .slice(0, 5)
      .map(path => ({ path, inDegree: importedCount.get(path) ?? 0, exports: source(path).exports }));
    const fingerprint = createHash('sha256').update(JSON.stringify({
      modules: sortedModules,
      exports: sortedModules.map(path => [path, source(path).exports]),
      outEdges: [...(outEdgesByDraft.get(draft) ?? [])].sort(),
      routes: sortedModules.flatMap(path => source(path).routes.map(route => `${route.method} ${route.path}`)).sort(),
      tables: (draft.tables ?? []).map(table => table.name).sort(),
    })).digest('hex');
    return {
      id: ids.get(draft)!, name: draft.name, kind: draft.kind, district: districtOf({ kind: draft.kind, paths: sortedPaths }),
      rule: draft.rule, paths: sortedPaths, manifest: draft.manifest, responsibility: responsibility(draft),
      size: { modules: draft.modules.length, lines: counted.reduce((sum, path) => sum + source(path).lines, 0), bytes: counted.reduce((sum, path) => sum + source(path).bytes, 0), excluded: draft.modules.length - counted.length },
      modules: sortedModules, keyFiles, fingerprint, recent: [],
      ...(draft.deploy ? { deploy: draft.deploy } : {}), ...(draft.tables ? { tables: draft.tables } : {}),
    };
  });
  await populateRecent(git, revision, previous, components);
  return {
    schema: 'mainworks.architecture/1', revision, previous_revision: previous?.revision ?? null, components,
    edges: [...edges.values()].map(edge => ({ from: ids.get(edge.from)!, to: ids.get(edge.to)!, kind: edge.kind, confidence: edge.confidence, ...(edge.table ? { table: edge.table } : {}), evidence: edge.evidence }))
      .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind) || a.confidence.localeCompare(b.confidence) || (a.table ?? '').localeCompare(b.table ?? '')),
    retired, unknown: unknown.sort((a, b) => a.subject.localeCompare(b.subject)), warnings, stats,
  };
}

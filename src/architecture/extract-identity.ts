import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { resolveRelativeImport } from '../cli/relative-imports.js';
import type { ArchitectureDocument, Component, Git } from './extract.js';
import { firstSentence, pythonPattern, resolvePythonImport, sourcePattern, utf8, type SourceFacts } from './source-facts.js';

/** Draft component built during extraction before ids, responsibilities and final stats are attached. */
export interface DraftComponent {
  name: string;
  kind: Component['kind'];
  rule: string;
  paths: Set<string>;
  manifest: string | null;
  modules: string[];
  dir: string | null;
  deploy?: Component['deploy'];
  tables?: Component['tables'];
  responsibility?: Component['responsibility'];
}

interface WorkspacePackage {
  dir: string;
  manifest: any;
}

interface ResponsibilityOverride {
  name: string;
  responsibility?: string;
}

const hashId = (seed: string) => `c_${createHash('sha256').update(seed).digest('hex').slice(0, 12)}`;

/**
 * Counts cross-component imports per module and builds the component responsibility inferrer
 * (override, manifest description, README, barrel or index comment, most-imported module comment, then module names).
 */
export function createResponsibilityInferrer(input: {
  owner: Map<string, DraftComponent>;
  source: (path: string) => SourceFacts;
  text: (path: string) => string | undefined;
  paths: Set<string>;
  packages: WorkspacePackage[];
  byManifest: Map<string, WorkspacePackage>;
  rootManifest: any;
  readmes: string[];
  overrides: ResponsibilityOverride[];
  packageName: (specifier: string) => string;
  packageEntry: (pkg: WorkspacePackage, subpath: string) => string[];
}): { importedCount: Map<string, number>; responsibility: (draft: DraftComponent) => Component['responsibility'] } {
  const { owner, source, text, paths, packages, byManifest, rootManifest, readmes, overrides, packageName, packageEntry } = input;
  const importedCount = new Map<string, number>();
  for (const [path] of owner) for (const imported of source(path).imports) {
    const resolvedFiles: string[] = [];
    if (pythonPattern.test(path)) {
      const file = resolvePythonImport(path, imported.specifier, paths);
      if (file) resolvedFiles.push(file);
    } else if (/^\.{1,2}\//.test(imported.specifier)) {
      const file = resolveRelativeImport(path, imported.specifier, paths);
      if (file) resolvedFiles.push(file);
    } else {
      const name = packageName(imported.specifier), pkg = byManifest.get(name);
      if (pkg) resolvedFiles.push(...packageEntry(pkg, imported.specifier.slice(name.length + 1)));
    }
    for (const file of resolvedFiles) {
      if (owner.get(file) !== owner.get(path)) importedCount.set(file, (importedCount.get(file) ?? 0) + 1);
    }
  }
  // `src/store.ts` beside `src/store/` that imports from it is that directory's entry.
  const isSiblingEntry = (path: string) => source(path).imports.some(entry => entry.specifier.startsWith(`./${posix.basename(path).replace(sourcePattern, '')}/`));
  const siblingEntries = (dir: string) => ['ts', 'tsx', 'js'].map(extension => `${dir}.${extension}`).filter(path => owner.has(path) && isSiblingEntry(path));
  const responsibility = (draft: DraftComponent): Component['responsibility'] => {
    const override = overrides.find(entry => entry.name === draft.name && entry.responsibility);
    if (override) return { text: override.responsibility!, rule: 'override' };
    if (draft.responsibility) return draft.responsibility;
    const description = draft.dir && draft.rule === 'workspace-package' ? packages.find(entry => entry.dir === draft.dir)?.manifest.description : undefined;
    if (typeof description === 'string' && description.trim()) return { text: description.trim(), rule: 'manifest-description' };
    if (draft.kind === 'external') {
      const ranges = [rootManifest, ...packages.map(entry => entry.manifest)].flatMap(manifest => ['dependencies', 'devDependencies', 'peerDependencies'].map(field => manifest?.[field]?.[draft.name]).filter(Boolean));
      return { text: `Third-party package ${draft.name}${ranges.length ? ` ${ranges[0]}` : ''}.`, rule: 'names' };
    }
    const dir = draft.rule === 'root-modules' ? null : draft.dir;
    const readme = dir ? readmes.find(path => posix.dirname(path) === dir) : undefined;
    const paragraph = readme ? firstSentence((text(readme) ?? '').split(/\n\s*\n/).map(part => part.trim()).find(part => part && !part.startsWith('#') && !part.startsWith('![') && !part.startsWith('[!')) ?? '') : null;
    if (paragraph) return { text: paragraph, rule: 'readme' };
    // A directory's index, or its sibling entry, describes the directory.
    const index = dir ? ['ts', 'tsx', 'js', 'mjs'].flatMap(extension => [`${dir}/index.${extension}`, `${dir}/src/index.${extension}`]) : [];
    const barrel = [...index, ...(dir ? siblingEntries(dir) : [])].find(path => owner.has(path) && source(path).comment);
    if (barrel) return { text: source(barrel).comment!, rule: 'barrel-comment' };
    const commented = draft.modules.filter(path => source(path).comment && !isSiblingEntry(path)).sort((a, b) => (importedCount.get(b) ?? 0) - (importedCount.get(a) ?? 0) || a.localeCompare(b));
    if (commented.length) return { text: source(commented[0]!).comment!, rule: 'module-comment' };
    const names = draft.modules.map(path => posix.basename(path).replace(sourcePattern, ''));
    return { text: `Modules ${names.slice(0, 6).join(', ')}${names.length > 6 ? ` and ${names.length - 6} more` : ''}.`, rule: 'names' };
  };
  return { importedCount, responsibility };
}

/**
 * Assigns component ids by carrying over the previous document's id by manifest name, then by path,
 * then by following Git renames of at least half a component's modules, retiring unfollowed ids.
 */
export async function assignComponentIdentities(input: {
  git: Git;
  revision: string;
  previous: ArchitectureDocument | null;
  all: DraftComponent[];
  owner: Map<string, DraftComponent>;
}): Promise<{ ids: Map<DraftComponent, string>; retired: ArchitectureDocument['retired'] }> {
  const { git, revision, previous, all, owner } = input;
  const ids = new Map<DraftComponent, string>();
  const retired = [...(previous?.retired ?? [])];
  if (previous) {
    const taken = new Set<string>();
    const claim = (draft: DraftComponent, id: string | undefined) => { if (id && !taken.has(id) && !ids.has(draft)) { ids.set(draft, id); taken.add(id); } };
    for (const draft of all) if (draft.kind === 'external') claim(draft, previous.components.find(entry => entry.kind === 'external' && entry.name === draft.name)?.id);
    for (const draft of all) if (draft.manifest && draft.kind !== 'external') claim(draft, previous.components.find(entry => entry.kind !== 'external' && entry.manifest === draft.manifest)?.id);
    for (const draft of all) if (draft.kind !== 'external') claim(draft, previous.components.find(entry => entry.kind !== 'external' && entry.name === draft.name && entry.rule === draft.rule)?.id);
    const renamed = new Map<string, string>();
    const diff = (await git(['diff', '-M', '--name-status', '-z', previous.revision, revision])).split('\0');
    for (let at = 0; at < diff.length;) {
      const status = diff[at] ?? '';
      if (status.startsWith('R') || status.startsWith('C')) { if (status.startsWith('R')) renamed.set(utf8(diff[at + 1]!), utf8(diff[at + 2]!)); at += 3; }
      else at += status ? 2 : 1;
    }
    const followers = new Map<DraftComponent, { id: string; name: string; count: number }[]>();
    for (const old of previous.components) {
      if (['external', 'service', 'job', 'storage'].includes(old.kind) || !old.modules.length) continue;
      const counts = new Map<DraftComponent, number>();
      for (const module of old.modules) {
        const next = owner.get(renamed.get(module) ?? module);
        if (next) counts.set(next, (counts.get(next) ?? 0) + 1);
      }
      const [best, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [];
      if (best && count! * 2 >= old.modules.length) followers.set(best, [...followers.get(best) ?? [], { id: old.id, name: old.name, count: count! }]);
      else if (!taken.has(old.id)) retired.push({ id: old.id, name: old.name, merged_into: null });
    }
    for (const [draft, list] of followers) {
      list.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
      if (!ids.has(draft)) for (const entry of list) { claim(draft, entry.id); if (ids.has(draft)) break; }
    }
    for (const [draft, list] of followers) for (const entry of list) if (!taken.has(entry.id)) { retired.push({ id: entry.id, name: entry.name, merged_into: ids.get(draft)! }); taken.add(entry.id); }
  }
  const used = new Set([...ids.values(), ...retired.map(entry => entry.id), ...(previous?.components.map(entry => entry.id) ?? [])]);
  for (const draft of all) {
    if (ids.has(draft)) continue;
    let id = draft.kind === 'external' ? `external:${draft.name}` : hashId(draft.name);
    if (used.has(id)) id = hashId(`${draft.name}@${revision}`);
    ids.set(draft, id);
    used.add(id);
  }
  return { ids, retired };
}

import type { ArchitectureDocument, Component, Git, RecentItem } from './extract.js';
import { utf8 } from './source-facts.js';

const mergeSubjectPattern = /^Merge\s+([A-Z][A-Z0-9]+-\d+):\s*(.+)$/;
const recentItemLimit = 10;
const recentLogLimit = 300;

function componentOwnsPath(component: Pick<Component, 'kind' | 'rule' | 'paths' | 'modules'>, file: string): boolean {
  if (component.kind === 'external') return false;
  if (component.modules.includes(file)) return true;
  if (component.rule === 'root-modules') {
    return component.paths.some(dir => dir === '.' ? !file.includes('/') : file.startsWith(`${dir}/`) && !file.slice(dir.length + 1).includes('/'));
  }
  if (component.kind === 'service' || component.kind === 'job' || component.kind === 'storage') {
    return component.paths.includes(file);
  }
  return component.paths.some(dir => dir !== '.' && (file === dir || file.startsWith(`${dir}/`)));
}

function parseFirstParentMerges(raw: string): (RecentItem & { files: string[] })[] {
  const items: (RecentItem & { files: string[] })[] = [];
  for (const record of raw.split('\x1e')) {
    if (!record.trim()) continue;
    const lines = record.split('\n');
    const [sha, at, ...subjectParts] = lines[0]!.split('\t');
    const subject = subjectParts.join('\t').trim();
    const match = mergeSubjectPattern.exec(subject);
    if (!match || !sha || !at) continue;
    const files = lines.slice(1).map(line => line.trim()).filter(Boolean);
    if (!files.length) continue;
    items.push({ key: match[1]!, title: match[2]!.trim(), sha, at, files });
  }
  return items;
}

/** Populates each non-external component's `recent` merged items from first-parent history, reusing `previous` incrementally when possible. */
export async function populateRecent(git: Git, revision: string, previous: ArchitectureDocument | null, components: Component[]): Promise<void> {
  const internal = components.filter(component => component.kind !== 'external');
  if (!internal.length) return;
  const prevById = new Map((previous?.components ?? []).map(component => [component.id, component]));
  const canIncrement = !!previous
    && internal.every(component => Array.isArray(prevById.get(component.id)?.recent))
    && (previous.revision === revision || await git(['merge-base', '--is-ancestor', previous.revision, revision]).then(() => true, () => false));
  if (canIncrement) {
    if (previous.revision === revision) {
      for (const component of internal) component.recent = prevById.get(component.id)!.recent.slice(0, recentItemLimit);
      return;
    }
    const raw = utf8(await git(['-c', 'core.quotepath=false', 'log', '--first-parent', '-m', '--format=%x1e%H%x09%cI%x09%s', '--name-only', `${previous.revision}..${revision}`]));
    const added = parseFirstParentMerges(raw);
    for (const component of internal) {
      const prev = prevById.get(component.id)!.recent;
      const seen = new Set<string>();
      const merged: RecentItem[] = [];
      for (const item of added) {
        if (item.files.some(file => componentOwnsPath(component, file)) && !seen.has(item.sha)) {
          seen.add(item.sha);
          merged.push({ key: item.key, title: item.title, sha: item.sha, at: item.at });
          if (merged.length >= recentItemLimit) break;
        }
      }
      for (const item of prev) {
        if (merged.length >= recentItemLimit) break;
        if (!seen.has(item.sha)) { seen.add(item.sha); merged.push(item); }
      }
      component.recent = merged;
    }
    return;
  }
  const raw = utf8(await git(['-c', 'core.quotepath=false', 'log', '--first-parent', '-m', '--format=%x1e%H%x09%cI%x09%s', '--name-only', '-n', String(recentLogLimit), revision]));
  const merges = parseFirstParentMerges(raw);
  for (const component of internal) {
    const recent: RecentItem[] = [];
    for (const item of merges) {
      if (item.files.some(file => componentOwnsPath(component, file))) {
        recent.push({ key: item.key, title: item.title, sha: item.sha, at: item.at });
        if (recent.length >= recentItemLimit) break;
      }
    }
    component.recent = recent;
  }
}

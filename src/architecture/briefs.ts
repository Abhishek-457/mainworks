import type { ArchitectureDocument, Component } from './extract.js';
import type { InvestigatorNote } from '../investigator.js';
import { isOpen, type AskView } from './rulings.js';

/**
 * GY-5111: investigator-written component briefs, keyed by (repository, component_id, public-shape
 * fingerprint). This file is the pure part: the filing policy (<=3 per pass, 24 h cooldown per
 * component), the fixed question, answer parsing, evidence path parsing, and staleness formatting.
 */

/** Maximum component brief asks filed in one loop pass. */
export const maxBriefAsksPerPass = 3;

/** Minimum interval between settled briefs for the same component. */
export const briefCooldownMs = 24 * 60 * 60 * 1000;

export interface ComponentBrief {
  repository: string;
  component_id: string;
  fingerprint: string;
  revision: string;
  name: string;
  purpose: string;
  responsibilities: string[];
  gotchas: string[];
  evidence: string[];
  ask_id: string | null;
  by: string;
  at: string;
}

export interface BriefStatus {
  revision: string;
  fingerprint: string;
  stale: boolean;
  merges_behind: number | null;
  label: string | null;
  evidence: string[];
  at: string;
}

export interface ParsedBrief {
  name: string;
  purpose: string;
  responsibilities: string[];
  gotchas: string[];
  evidence: string[];
}

/** Extracts the repo-relative file path from a `path/to/file.ts:LINE` evidence citation, or null if malformed or unsafe. */
export function evidencePath(entry: string): string | null {
  const match = /^([^\s:]+):(\d+)(?:-\d+)?$/.exec(entry.trim());
  if (!match) return null;
  const path = match[1]!;
  if (!path || path.startsWith('/') || path.split('/').includes('..')) return null;
  return path;
}

/** Human-readable staleness label for a brief whose component fingerprint has since moved. */
export function staleBriefLabel(revision: string, mergesBehind: number | null): string {
  const short = revision.slice(0, 7);
  if (mergesBehind === null) return `describes ${short}`;
  return `describes ${short}, ${mergesBehind} ${mergesBehind === 1 ? 'merge' : 'merges'} ago`;
}

/** Internal components eligible for a brief ask: no brief for their fingerprint, no open ask, not already asked at this revision, and no brief settled in the last 24 h. Largest first. */
export function briefable(
  document: ArchitectureDocument,
  briefs: readonly ComponentBrief[],
  asks: readonly AskView[],
  nowMs: number,
): Component[] {
  return document.components
    .filter(component => component.kind !== 'external' && !!component.fingerprint)
    .filter(component => !briefs.some(brief => brief.component_id === component.id && brief.fingerprint === component.fingerprint))
    .filter(component => !briefs.some(brief => brief.component_id === component.id && nowMs - Date.parse(brief.at) < briefCooldownMs))
    .filter(component => !asks.some(ask =>
      ask.subject === 'component'
      && ask.component_id === component.id
      && (isOpen(ask) || (ask.revision === document.revision && ask.fingerprint === component.fingerprint)),
    ))
    .sort((a, b) => b.size.lines - a.size.lines || a.id.localeCompare(b.id));
}

/** The fixed question handed to the read-only investigator for one component brief. */
export function briefQuestion(document: ArchitectureDocument, component: Component, previous?: ComponentBrief | null): string {
  const nameOf = (id: string) => document.components.find(entry => entry.id === id)?.name ?? id;
  const keyFiles = (component.keyFiles ?? []).slice(0, 5)
    .map(file => `${file.path}${file.exports.length ? ` (${file.exports.slice(0, 8).join(', ')})` : ''}`)
    .join('; ');
  const modules = component.modules.slice(0, 12).join(', ');
  const outgoing = document.edges
    .filter(edge => edge.from === component.id)
    .slice(0, 6)
    .map(edge => `-> ${nameOf(edge.to)} (${edge.kind})`)
    .join(', ');
  const incoming = document.edges
    .filter(edge => edge.to === component.id)
    .slice(0, 6)
    .map(edge => `<- ${nameOf(edge.from)} (${edge.kind})`)
    .join(', ');
  const recent = (component.recent ?? []).slice(0, 5).map(item => `${item.key}: ${item.title}`).join('; ');
  const parts = [
    `Write a knowledge-base brief for component "${component.name}" (${component.kind}, paths: ${component.paths.join(', ') || '.'}, ${component.size.modules} modules, ${component.size.lines} lines).`,
    keyFiles ? `Key files and exports: ${keyFiles}.` : (modules ? `Modules: ${modules}.` : ''),
    outgoing ? `Depends on: ${outgoing}.` : '',
    incoming ? `Used by: ${incoming}.` : '',
    recent ? `Recent merged items: ${recent}.` : '',
    previous ? `Previous display name: "${previous.name}" — keep it unless the component's purpose changed.` : '',
    'Read the files in this revision and put in "summary" using these exact field labels:',
    'Name: <short display name, 2-4 words>',
    'Purpose: <one plain sentence stating what it does>',
    'Responsibilities:',
    '- <3 to 6 short bullets>',
    'Gotchas:',
    '- <0 to 3 short bullets, omit if none>',
    'In "evidence", cite at least one real "path/to/file:LINE" entry from this revision.',
  ];
  return parts.filter(Boolean).join('\n');
}

function cleanBullet(line: string): string {
  return line.replace(/^\s*(?:[-*•]|\d+\.)\s+/, '').trim();
}

function parseJsonSummary(text: string): Omit<ParsedBrief, 'evidence'> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const purpose = typeof raw.purpose === 'string' ? raw.purpose.trim() : '';
    if (!name || !purpose) return null;
    const responsibilities = Array.isArray(raw.responsibilities)
      ? raw.responsibilities.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim()).slice(0, 6)
      : [];
    const gotchas = Array.isArray(raw.gotchas)
      ? raw.gotchas.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim()).slice(0, 3)
      : [];
    return { name, purpose, responsibilities, gotchas };
  } catch {
    return null;
  }
}

/** Parses an investigator's note for a component brief ask into structured fields, or returns an error. */
export function parseBriefNote(note: InvestigatorNote): ParsedBrief | { error: string } {
  if ('failure' in note) return { error: note.failure };
  const evidence = note.evidence.map(entry => entry.trim()).filter(Boolean);
  if (!evidence.length) return { error: 'Brief answer cited no file:line evidence.' };
  for (const entry of evidence) {
    if (!evidencePath(entry)) return { error: `Brief cited malformed evidence entry: ${entry}` };
  }
  const fromJson = parseJsonSummary(note.summary);
  if (fromJson) return { ...fromJson, evidence };

  let name = '';
  let purpose = '';
  const responsibilities: string[] = [];
  const gotchas: string[] = [];
  let section: 'none' | 'responsibilities' | 'gotchas' = 'none';

  for (const rawLine of note.summary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const labelMatch = /^\*{0,2}(Name|Purpose|Responsibilities|Gotchas)\*{0,2}\s*:\s*(.*)$/i.exec(line);
    if (labelMatch) {
      const key = labelMatch[1]!.toLowerCase();
      const rest = labelMatch[2]!.trim();
      if (key === 'name') { name = rest.replace(/^\*{0,2}|\*{0,2}$/g, '').trim(); section = 'none'; }
      else if (key === 'purpose') { purpose = rest; section = 'none'; }
      else if (key === 'responsibilities') {
        section = 'responsibilities';
        if (rest && !/^none\.?$/i.test(rest)) responsibilities.push(cleanBullet(rest));
      } else if (key === 'gotchas') {
        section = 'gotchas';
        if (rest && !/^none\.?$/i.test(rest)) gotchas.push(cleanBullet(rest));
      }
      continue;
    }
    const bullet = cleanBullet(line);
    if (!bullet || /^none\.?$/i.test(bullet)) continue;
    if (section === 'responsibilities') responsibilities.push(bullet);
    else if (section === 'gotchas') gotchas.push(bullet);
  }

  if (!name || !purpose) {
    return { error: 'Brief answer did not include Name and Purpose fields.' };
  }
  return {
    name: name.slice(0, 120),
    purpose: purpose.slice(0, 400),
    responsibilities: responsibilities.slice(0, 6),
    gotchas: gotchas.slice(0, 3),
    evidence,
  };
}

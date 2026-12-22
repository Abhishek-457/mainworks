import { createHash } from 'node:crypto';
import type { ArchitectureDocument, Edge, Evidence } from './extract.js';
import type { InvestigatorNote } from '../investigator.js';

/**
 * GY-4980: rulings on the inferred links of an architecture map. An inferred edge (templated path,
 * env-var host, table queue) gets one read-only investigator ask with a fixed question; the verdict
 * is a ruling keyed by (repository, from, to, kind, evidence fingerprint) that stands while the
 * fingerprint holds, so a later revision with the same evidence keeps it and one with a new producer
 * or consumer file lapses it. This file is the pure part: the fingerprint, the question and the
 * verdict. The rows live in src/store/tables/architecture.ts and the routes in
 * src/server/architecture-rulings.ts; the knowledge base applies them (./knowledge.ts).
 */

/** One investigator ask on an inferred link (`subject = 'edge'`) or a component brief (`subject = 'component'`), as the panel and /api/investigator-asks show it. */
export interface AskView {
  id: string;
  repository: string;
  /** The revision whose exported tree the investigator reads. */
  revision: string;
  subject: 'edge' | 'component';
  component_id: string | null;
  component_name: string | null;
  from: string | null;
  to: string | null;
  from_name: string | null;
  to_name: string | null;
  kind: string | null;
  table: string | null;
  fingerprint: string;
  evidence: Evidence[] | null;
  question: string;
  state: 'pending' | 'running' | 'answered' | 'failed';
  host: string | null;
  /** The principal that filed the ask; the investigator runs under the host coordinator's. */
  by: string;
  note: InvestigatorNote | null;
  ruling: Ruling['ruling'] | null;
  created_at: string;
  finished_at: string | null;
}

export type Ruling = {
  repository: string;
  from: string;
  to: string;
  from_name: string;
  to_name: string;
  kind: string;
  table: string | null;
  fingerprint: string;
  ruling: 'confirmed' | 'denied';
  /** The investigator's summary, which starts with the verdict. */
  reason: string;
  /** The host coordinator that returned the verdict. */
  by: string;
  at: string;
  ask: AskView;
};

/** The evidence's identity across revisions: the files and the statements in them, not their line numbers. */
export const evidenceFingerprint = (evidence: readonly Evidence[]) =>
  createHash('sha256').update([...new Set(evidence.map(entry => `${entry.path}\n${entry.text}`))].sort().join('\n')).digest('hex');

/** Whether a ruling or ask speaks of the link `right` describes: both ends, the kind and the evidence's fingerprint. */
export const sameKey = (
  left: { from: string | null; to: string | null; kind: string | null; fingerprint: string },
  right: { from: string | null; to: string | null; kind: string | null; fingerprint: string },
) => left.from !== null && left.from === right.from && left.to === right.to && left.kind === right.kind && left.fingerprint === right.fingerprint;
export const isOpen = (ask: Pick<AskView, 'state'>) => ask.state === 'pending' || ask.state === 'running';

/** The fixed question of an inferred link: both components and the evidence, and the verdict to start the answer with. */
export function investigationQuestion(document: ArchitectureDocument, edge: Edge): string {
  const name = (id: string) => document.components.find(entry => entry.id === id)?.name ?? id;
  const from = name(edge.from), to = name(edge.to);
  const evidence = edge.evidence.map(entry => `${entry.path}:${entry.line} ${entry.text.replace(/;+$/, '')}`).join('; ');
  return `Static extraction inferred that ${from} links to ${to}${edge.table ? ` through the ${edge.table} table` : ''} as ${edge.kind}, and cannot see through it. `
    + `Evidence: ${evidence}. Read this revision and decide whether ${from} really depends on ${to} this way at runtime. `
    + 'Start your summary with CONFIRMED or DENIED, then give the reason in at most four sentences.';
}

/** The verdict an investigator's note carries: the first word of its summary, or null for a failure or an answer without one. */
export function verdictOf(note: InvestigatorNote): Ruling['ruling'] | null {
  if ('failure' in note) return null;
  return /^\s*denied\b/i.test(note.summary) ? 'denied' : /^\s*confirmed\b/i.test(note.summary) ? 'confirmed' : null;
}

/** The inferred edges a pass may file an ask for: no standing ruling on their fingerprint, no open ask, and not already asked at this revision, in document order. */
export function investigable(document: ArchitectureDocument, rulings: readonly Ruling[], asks: readonly AskView[]): Edge[] {
  const key = (edge: Edge) => ({ from: edge.from, to: edge.to, kind: edge.kind, fingerprint: evidenceFingerprint(edge.evidence) });
  return document.edges.filter(edge => edge.confidence === 'inferred')
    .filter(edge => !rulings.some(ruling => sameKey(ruling, key(edge))))
    .filter(edge => !asks.some(ask => ask.subject !== 'component' && (isOpen(ask) || ask.revision === document.revision) && sameKey(ask, key(edge))));
}

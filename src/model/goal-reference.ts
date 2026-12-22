// Concern: GY-5107 — a goal's reference design. A visual goal carries one HTML file in the
// repository at docs/references/<goal>.html; the owner approves it (or asks for changes) on the
// Goals page or in chat, and each product review of the goal's items judges against the approved
// picture. The decisions are an aggregate on the append-only event ledger (like the emblem): one
// `goal-reference.decided` row per decision, with no table of its own.
import { goalName } from './project-memory.js';

/** Where a repository keeps its reference designs, one HTML file per goal. */
export const referenceDirectory = 'docs/references';
/** The event kind that records one decision on a reference, on the ledger with no work item. */
export const referenceEventKind = 'goal-reference.decided';
export const referenceDecisions = ['approved', 'changes-requested'] as const;
export type ReferenceDecision = typeof referenceDecisions[number];
/** A reference with no decision for its current file is a draft; otherwise its newest decision stands. */
export type ReferenceState = 'draft' | ReferenceDecision;
export const referenceStateWords: Record<ReferenceState, string> = { draft: 'Draft', approved: 'Approved', 'changes-requested': 'Changes requested' };

/** One recorded decision: who chose, when, their note, and the content hash of the file they judged. */
export interface ReferenceEntry { at: string; by: string; decision: ReferenceDecision; note: string; sha: string }
/** A goal's reference as the control plane serves it: its file on the base branch, its state and every decision. */
export interface GoalReference { goal: string; path: string; sha: string; state: ReferenceState; history: ReferenceEntry[] }

/**
 * The file name a goal's reference takes: its goal name in lower case, each run of other
 * characters one dash ("Faster trials" → faster-trials), so the page, the Lead and the reviewer
 * all name one file for one goal.
 */
export const referenceSlug = (goal: string) => goalName(goal).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
export const referencePath = (slug: string) => `${referenceDirectory}/${slug}.html`;

/** The state of a reference whose file now hashes to `sha`: its newest decision while the file is still the one it judged, else draft. */
export function referenceState(history: readonly ReferenceEntry[], sha: string): ReferenceState {
  const latest = history.at(-1);
  return latest && latest.sha === sha ? latest.decision : 'draft';
}

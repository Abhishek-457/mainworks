// Concern: GY-5234 — a goal's seam spec. The goal's first item may carry `seam`: 5 to 10 lines
// naming where the code goes, what to reuse and what is out of scope. The snapshot read attaches it
// to each of the goal's items as `goalSeam`; the builder's prompt and the reviewer's criteria quote it.
import type { Work } from './work.js';
import { goalName } from './project-memory.js';

declare module './work.js' {
  interface Work {
    /** GY-5234: the seam spec of this item's goal, attached on the snapshot read; never stored. */
    goalSeam?: string;
  }
}

/** Every item carrying a seam, oldest first, read from the work index (store/tables/work-index.ts). */
export const goalSeamsSql = "SELECT peers->'goalSeam'->>'goal' AS goal, peers->'goalSeam'->>'seam' AS seam FROM work_index WHERE jsonb_typeof(peers->'goalSeam') = 'object' ORDER BY number";

/** Attaches each goal's seam to its items; when more than one item of a goal carries one, the goal's first (oldest) names it, as the anchor of the goal page does. */
export function withGoalSeams<T extends Pick<Work, 'goal'>>(work: T[], rows: readonly { goal: string; seam: string }[]): T[] {
  if (!rows.length) return work;
  const seams = new Map<string, string>();
  for (const row of rows) { const goal = goalName(row.goal); if (!seams.has(goal)) seams.set(goal, row.seam); }
  return work.map(item => {
    const seam = item.goal ? seams.get(goalName(item.goal)) : undefined;
    return seam ? { ...item, goalSeam: seam } : item;
  });
}

/** The seam's lines, blank ones dropped: how its prompts and the goal page list them. */
export const seamLines = (seam: string): string[] => seam.split('\n').map(line => line.trim()).filter(Boolean);
const listed = (seam: string) => seamLines(seam).map(line => `- ${line}`).join('\n');

/** The builder's part: stay inside the seam. Empty without one, so other prompts stay byte-identical. */
export const seamWorkerSection = (seam?: string) => seam
  ? `Your goal's seam spec says where the code goes, what to reuse and what is out of scope; stay inside it, as your reviewer checks each line:\n${listed(seam)}\n` : '';

/** The reviewer's part: each seam line is a criterion. Empty without one. */
export const seamReviewSection = (seam?: string) => seam
  ? `The goal's seam spec is a criterion too; a change that breaks one of its lines is REQUEST_CHANGES, with a BLOCKING: line naming the seam line it breaks:\n${listed(seam)}\n` : '';

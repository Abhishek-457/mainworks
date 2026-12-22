// Concern: GY-1569 — what a rework attempt's worker is told about why its head came back.
//
// A rework's reason names the findings the head must answer: the reviewer's blocking finding, the
// pinned text a cut removed, the exact edits a coordinator verified. The worker launched for the
// round never read it, so it resubmitted the same head. The rework command records its reason on
// the item (`lastRework`), and the launcher puts it in the request.
import type { Work } from '../model.js';
import { attemptSummaryMax, oneLineSummary, reworkStation } from '../model/rework-ground.js';
import { trustedSender } from '../trusted-sender.js';

/** The longest reason the request carries; the full text stays in the item's history. */
export const reworkBriefMax = 4000;

/** The applied rework whose round this attempt is. */
export interface AppliedRework { reason: string; at: string }

type BriefWork = Partial<Pick<Work, 'key' | 'epoch' | 'submission' | 'candidate' | 'pipeline' | 'lastRework' | 'reworkHistory'>>;

/**
 * The last applied rework, when it sent back the item's last hand-in: applied after that hand-in
 * (`pipeline.resubmittedAt`, else `submittedAt`). A rework of an earlier round, already answered by a
 * later hand-in, is not this round's grounds. Before the first hand-in it is retry guidance.
 */
export function appliedReworkBrief(work: BriefWork): AppliedRework | null {
  const latest = work.lastRework, reason = latest?.reason.trim();
  if (!latest || !reason) return null;
  const handedIn = work.pipeline?.resubmittedAt ?? work.pipeline?.submittedAt ?? null;
  if (handedIn && Date.parse(latest.at) < Date.parse(handedIn)) return null;
  return { reason, at: latest.at };
}

/** One line per earlier attempt in order: attempt number, station, and first 200 characters of the reason (GY-3636). */
function attemptLedger(work: BriefWork, rework: AppliedRework): string {
  const entries = work.reworkHistory?.length
    ? work.reworkHistory
    : work.submission ? [{ attempt: work.submission.epoch ?? work.epoch ?? 1, reason: rework.reason, binding: work.lastRework?.binding ?? null, at: rework.at }] : [];
  if (!entries.length) return '';
  const lines = entries.map(entry => `- Attempt ${entry.attempt} (${reworkStation(entry)}): ${oneLineSummary(entry.reason, attemptSummaryMax)}`);
  return `Earlier attempts:\n${lines.join('\n')}\n`;
}

/** The applied reason, with distinct instructions for pre-submit handoffs and submitted rework. */
/** GY-5106: the agent a rework brief is from — the station that refused the attempt, or the Lead for a rework it applied itself (no binding). */
export function reworkSender(work: Pick<BriefWork, 'lastRework'>): string {
  if (!work.lastRework?.binding) return 'Lead';
  return { review: 'reviewer', 'product review': 'product reviewer', 'merge trial': 'merge writer', acceptance: 'control plane', 'base moved': 'merge writer', 'builder check': 'control plane' }[reworkStation(work.lastRework)];
}

export function reworkBriefSection(work: BriefWork, rework: AppliedRework | null | undefined, repository?: string | null): string {
  if (!rework) return '';
  const reason = rework.reason.length > reworkBriefMax ? `${rework.reason.slice(0, reworkBriefMax)}… (truncated; read the whole reason in the item's history)` : rework.reason;
  const sender = trustedSender(reworkSender(work), repository);
  if (!work.submission) return `Applied master guidance for ${work.key} before its first submission (applied at ${rework.at}), from ${sender}, for this attempt: ${reason} `
    + 'Follow this guidance on the assigned branch; when it asks only to verify preserved work, a new source commit is not required. Submit the resulting head with complete --head. ';
  const head = work.candidate?.sha ? ` at head ${work.candidate.sha.slice(0, 12)}` : '';
  const ledger = attemptLedger(work, rework);
  const builderCheck = reworkStation({ binding: work.lastRework?.binding ?? null, reason: rework.reason }) === 'builder check';
  return `This attempt is a rework round of change #${work.submission.pr}${head}.\n${ledger}The rework applied at ${rework.at} sent it back for this reason, which is this round's brief from ${sender}: ${reason} `
    + (builderCheck
      ? 'Run check trial on this head; if it passes, submit the same head with complete --head, and if it fails, fix what it names on a new head and run check trial on that head before submitting. '
      : 'Answer every point it names with a new commit on the assigned branch, submitted with complete --head; resubmitting the same head answers nothing, because what sent it back still stands on it. ');
}

// Concern: the loop's routine rework — a head nothing can carry forward goes back to a worker at once, under the master's own identity.
import { type Work } from '../model.js';
import { baseRefreshConflict, pendingBaseRefresh } from '../model/base-refresh.js';
import { mechanicalFailure, mechanicalProof, mechanicalVerdicts, producerManualFailure, producerManualFailures, unexercisedFindings } from '../model/mechanical-proofs.js';
import { unactedProducerAttempts } from '../dispatch/attempts.js';
import { builderCheckRefusal } from '../model/landability.js';
import { reworkBriefMax } from '../master/rework-brief.js';
import { failedHumanProof } from '../model/human-proof.js';

export interface StandingVerdict { reviewer: string; at: string; reason: string }
/**
 * What a control-plane CHANGES_REQUESTED entry tells the next worker: its BLOCKING findings, or the
 * body when it named none, cut so the rework brief still fits reworkBriefMax (GY-2946).
 */
function controlPlaneReworkDetail(review: { blocking?: string[]; body?: string }): string {
  const text = (review.blocking?.length ? review.blocking.map(finding => `BLOCKING: ${finding}`).join('\n') : review.body?.trim()) ?? '';
  if (!text) return '';
  return text.length > reworkBriefMax ? `${text.slice(0, reworkBriefMax)}…` : text;
}
/** The change request standing against the exact current candidate. */
export function standingVerdict(work: Work): StandingVerdict | null {
  const candidate = work.candidate, observation = work.observation;
  if (!work.submission || work.reworkRequested || !candidate || !observation) return null;
  if (observation.candidate.sha !== candidate.sha || observation.candidate.baseSha !== candidate.baseSha) return null;
  const review = observation.reviews.find(entry => entry.sha === candidate.sha && entry.state === 'CHANGES_REQUESTED');
  if (review) {
    const detail = controlPlaneReworkDetail(review);
    return { reviewer: review.reviewer, at: review.submittedAt ?? observation.at, reason: `${review.reviewer} requested changes on ${review.sha.slice(0, 12)}${detail ? `: ${detail}` : ''}` };
  }
  // A product review's change request reworks the head exactly as a code review's does (GY-2989),
  // its findings riding the rework brief.
  const product = work.productReview;
  if (product && product.verdict === 'changes-requested' && product.sha === candidate.sha)
    return { reviewer: product.reviewer, at: product.at, reason: `the product review requested changes on ${product.sha.slice(0, 12)}: ${product.findings}` };
  return null;
}

/** A rework the item needs: why, and the grounds it binds (head and ground), so one head is reworked once per ground. */
export interface Rework { reason: string; binding: string }
/** The longest rework reason the engine accepts (schemas.ts `rework`, matching `reworkBriefMax`). */
export const reworkReasonMax = reworkBriefMax;
/**
 * The rework one item needs right now, or null: a head nothing can carry forward — a base conflict,
 * a standing change request, a failed or unexercised proof, spent producers — goes back to a worker
 * (up to the 3-refusal cap enforced by the dispatch loop, GY-3636).
 */
export function neededRework(work: Work, exhausted: readonly ExhaustedProof[] = []): Rework | null {
  if (work.stage === 'done' || work.reworkRequested) return null;
  // GY-5791: a head whose only build refusal is the missing Builder trial check is the Builder's
  // own step; the loop returns it just as it returns a conflicting head, with the check to run.
  const build = work.gates.find(gate => gate.name === 'build' && !gate.passed);
  const onlyCheck = build?.reasons.length === 1 && !!work.candidate && build.reasons[0] === builderCheckRefusal(work.candidate.sha);
  if (onlyCheck && work.candidate) return {
    reason: `${work.key}: ${build!.reasons[0]}. If check trial passes, complete ${work.key} EPOCH --head ${work.candidate.sha}; otherwise fix what it names and complete with the new head.`,
    binding: `${work.candidate.sha}:builder-check`,
  };
  const conflict = baseRefreshConflict(work);
  if (conflict) return { reason: `${work.key}: ${conflict}. The base moved: run sync ${work.key}, resolve, then complete ${work.key} EPOCH --head NEWSHA.`, binding: `${work.candidate!.sha}:conflict` };
  const sync = syncConflict(work);
  if (sync) return { reason: `${work.key}: ${sync.reason}. The base moved: run sync ${work.key}, resolve, then complete ${work.key} EPOCH --head NEWSHA.`, binding: sync.binding };
  const verdict = standingVerdict(work);
  if (verdict) {
    // Bound to reworkReasonMax (reworkBriefMax = 4,000), never the old 2,000-character cut (GY-3636).
    const tail = '. The verdict stands against the current head, so the item returns to a worker for the next round.';
    const room = reworkReasonMax - work.key.length - 2 - tail.length;
    return { reason: `${work.key}: ${verdict.reason.length > room ? `${verdict.reason.slice(0, room - 1)}…` : verdict.reason}${tail}`, binding: `${work.candidate!.sha}:verdict:${verdict.reviewer}` };
  }
  return proofRework(work) ?? exhaustedProofRework(work, exhausted);
}

/**
 * GY-496. A producer request the loop stopped attempting: every automatic session it launched for
 * the head's proof group ended without trusted evidence (dispatch/tick.ts `abandon`).
 */
export interface ExhaustedProof { requestId: string; work: string; sha: string; group: string | null; proofs: string[]; attempts: string[]; reason: string }
const groupName = (entry: ExhaustedProof) => `the ${entry.group ?? 'producer'} proof group${entry.proofs.length ? ` (${entry.proofs.join(', ')})` : ''}`;
const quoteAttempts = (entry: ExhaustedProof, limit = 1600) => { const text = entry.attempts.map(attempt => `"${attempt}"`).join('; '); return text.length > limit ? `${text.slice(0, limit - 1)}…` : text || 'no attempt recorded'; };
/** The rework an item whose proof requests are spent calls for, once the attention has stood a cycle, or null. */
export function exhaustedProofRework(work: Work, exhausted: readonly ExhaustedProof[]): Rework | null {
  const candidate = work.candidate;
  if (!work.submission || work.reworkRequested || !candidate || work.stage === 'done' || work.observation?.merged) return null;
  // GY-1153: a head whose spent attempts all ended without a session acting is not reworked.
  const acted = exhausted.filter(entry => entry.work === work.key && entry.sha === candidate.sha && !unactedProducerAttempts(entry.attempts));
  if (!acted.length) return null;
  const each = Math.max(200, Math.floor(1600 / acted.length));
  return { reason: `${work.key}: the producer attempts for ${acted.map(entry => `${groupName(entry)} on ${candidate.sha.slice(0, 12)} ended without trusted evidence — ${quoteAttempts(entry, each)}`).join('. And ')}. No producer is launched for this head again, so it cannot pass its proofs; the item returns to a worker to fix what the attempts name and push a fresh head the producers are requested for.`,
    binding: `${candidate.sha}:proof-exhausted` };
}
/**
 * GY-193, GY-868. The rework a head's own proofs call for, or null: a trusted proof that failed on
 * the head, a producer-run manual proof that failed with cases executed, or evidence the producer
 * recorded as not exercising its criterion. No review judges such a head. An unexercised `manual:`
 * proof is the master's attestation to record again, never the worker's.
 */
export function proofRework(work: Work): Rework | null {
  const candidate = work.candidate;
  if (!work.submission || work.reworkRequested || !candidate || work.stage === 'done' || work.observation?.merged) return null;
  // A person's failed real-world check (GY-2986) is the head's own proof failing, with their note as the brief.
  const human = failedHumanProof(work);
  if (human) return { reason: `${work.key}: ${human.proof} failed a person's check on ${candidate.sha.slice(0, 12)}: ${human.answer!.note}. Only a new head is asked again, so the item returns to a worker.`, binding: `${candidate.sha}:human:${human.proof}` };
  const now = new Date();
  const failed = [...mechanicalVerdicts(work, [work], now).filter(verdict => verdict.outcome === 'failed'), ...producerManualFailures(work, [work], now)];
  const unexercised = unexercisedFindings(work, now).filter(entry => !entry.proof.startsWith('manual:'));
  if (!failed.length && !unexercised.length) return null;
  const findings = [
    ...(failed.length ? [`a trusted proof failed: ${failed.map(verdict => mechanicalProof(verdict.proof) ? mechanicalFailure(verdict, candidate.sha) : producerManualFailure(verdict, candidate.sha)).join('; ')}`] : []),
    ...(unexercised.length ? [`the producer recorded evidence that does not exercise its criterion on ${candidate.sha.slice(0, 12)} — ${unexercised.map(entry => `${entry.proof}: "${entry.finding.length > 400 ? `${entry.finding.slice(0, 399)}…` : entry.finding}"`).join('; ')}`] : []),
  ];
  return { reason: `${work.key}: ${findings.join('. ')}. No review judges a head whose proof did not pass, so the item returns to a worker now to fix what the proof found.`,
    binding: `${candidate.sha}:proof:${[...failed.map(verdict => verdict.proof), ...unexercised.map(entry => `unexercised:${entry.proof}`)].sort().join(',')}` };
}
/**
 * The conflict with the base that only a sync round can resolve, for exactly the current head, or
 * null: GitHub computed a merge conflict for the open pull request. While the control plane's own
 * test merge of the head onto that tip is pending, it decides first.
 */
function syncConflict(work: Work): Rework | null {
  const candidate = work.candidate, observation = work.observation;
  if (!work.submission || work.reworkRequested || !candidate || !observation || work.stage === 'done') return null;
  if (observation.candidate.sha !== candidate.sha || observation.merged || observation.prState === 'closed') return null;
  const tip = observation.baseTip ?? candidate.baseSha;
  if (observation.conflicting && !pendingBaseRefresh(work))
    return { reason: `GitHub reports that candidate ${candidate.sha.slice(0, 12)} conflicts with base branch tip ${tip.slice(0, 12)}`, binding: `${candidate.sha}:sync:${tip}` };
  return null;
}
/** The cursor key of one rework the loop applies: one per item and grounds. */
export const reworkKey = (work: Pick<Work, 'id'>, binding: string) => `rework:${work.id}:${binding}`;

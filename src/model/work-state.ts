import { isClosed } from './closure.js';
import type { HoldUntil, Work } from './work.js';
import { assignment } from './assignment.js';
import { mergeWriterTrialPattern, unobservedCandidateRefusal } from './gates.js';
import { parkedOnHuman } from './human-request.js';
import { currentMergeStep, isReworkCause } from './merge-ledger.js';
import { reworkCapHeld } from './rework-ground.js';
import { settledPurpose } from './session-state.js';
import type { Group } from './board.js';

const stageWord: Partial<Record<Work['stage'], string>> = {
  ready: 'Starting',
  build: 'Building',
  review: 'In review',
  test: 'Testing',
  acceptance: 'Proving',
  merge: 'Merging',
};

const builderWorking = (item: Work, now: number) =>
  assignment(item, now).active || (item.sessions ?? []).some(session => session.kind === 'implementation' && session.state === 'running' && !settledPurpose(item, session, now));

const reviewerWorking = (item: Work) =>
  (item.sessions ?? []).some(session => session.kind === 'review' && session.state === 'running');

const proofWorking = (item: Work) =>
  (item.sessions ?? []).some(session => session.kind === 'proof' && session.state === 'running');

/** A candidate whose test gate says its tests failed, with no merge ledger to say otherwise: the head is refused, not queued (GY-4949). */
const failedTrialGate = (item: Work) => Boolean(item.candidate) && !item.mergeLedger &&
  item.gates.some(gate => gate.name === 'test' && !gate.passed && gate.reasons.some(reason => /\bfailed\b/i.test(reason)));

const hasRefusedHead = (item: Work) => {
  if (failedTrialGate(item)) return true;
  const ledger = item.mergeLedger, head = item.candidate?.sha;
  if (!ledger || !head || ledger.state !== 'refused') return false;
  if (ledger.head?.toLowerCase() !== head.toLowerCase()) return false;
  return !ledger.refusal?.cause || isReworkCause(ledger.refusal.cause);
};

/** "Waiting for GY-N", "Waiting for deploy", "Held until 16:30" (a date first when not today), or "Held" without a condition. */
function holdLabel(until: HoldUntil | undefined, now: number): string {
  if (until?.kind === 'item') return `Waiting for ${until.key}`;
  if (until?.kind === 'deployed') return 'Waiting for deploy';
  const at = until ? new Date(until.at) : null;
  if (!at || Number.isNaN(at.getTime())) return 'Held';
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return at.toDateString() === new Date(now).toDateString() ? `Held until ${time}` : `Held until ${at.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

export interface WorkState {
  /** True only for the intervention state: a recorded blocker, the rework cap, or a refused head with no Builder working on it. */
  blocked: boolean;
  /** The one plain label for the Work table and Task page badge. */
  label: string;
  /** GY-5459: the reverted delivery the item waits for; a page shows `relandHoldText(key)` for it. */
  held?: string;
}

/**
 * Plain state label for a work item (GY-4652): separates genuine intervention states (Blocked) from
 * normal waits (Waiting for review, Queued for testing) instead of grouping every non-moving item
 * under a catch-all label.
 */
export function workState(
  item: Work,
  group: Group | null,
  now: number,
  options: { live?: boolean; queued?: boolean; held?: string } = {},
): WorkState {
  if (isClosed(item)) return { blocked: false, label: 'Closed' };
  if (group === 'shipped' || item.stage === 'done') return { blocked: false, label: options.live ? 'Shipped' : 'Merged' };
  if (group === 'needs-you' || parkedOnHuman(item)) return { blocked: false, label: 'Needs you' };

  // GY-4949: an item held at the rework cap waits on the Lead, so it is Blocked too.
  // GY-5434: a refused head blocks only while the Lead still owes the rework decision; once returned for rework it waits for a Builder like any unleased build item.
  if (item.blocker || reworkCapHeld(item) || (hasRefusedHead(item) && !item.reworkRequested && !builderWorking(item, now))) {
    return { blocked: true, label: 'Blocked' };
  }
  // A Lead's hold is deliberate, not a fault: it names what it waits for and reads as a normal wait.
  // GY-5459: so is a reverted dependency keeping a head out of the merge queue — Held, never Blocked or overdue.
  if (options.held) return { blocked: false, label: 'Held', held: options.held };
  if (item.hold) return { blocked: false, label: holdLabel(item.holdUntil, now) };

  const handedIn = Boolean(item.submission) && !item.reworkRequested;
  if (handedIn) {
    const firstFailing = item.gates.find(gate => !gate.passed);
    const reviewGate = item.gates.find(gate => gate.name === 'review');
    const changesRequested = Boolean(reviewGate?.reasons.some(reason => reason.startsWith('Outstanding change requests')));
    const muteReviewGate = Boolean(reviewGate && !reviewGate.passed && reviewGate.reasons.length === 0);
    if (!reviewerWorking(item) && !changesRequested && !muteReviewGate && (item.stage === 'review' || firstFailing?.name === 'review')) {
      return { blocked: false, label: 'Waiting for review' };
    }
    const step = currentMergeStep(item, now);
    const trialRunning = Boolean(step?.fresh && step.step !== 'queue wait');
    // GY-4949: a trial that stopped reporting is not waiting for a slot; it reads Testing and its age turns overdue.
    if (step && !step.fresh && step.step !== 'queue wait' && !options.queued) return { blocked: false, label: 'Testing' };
    const waitingForTrial = Boolean(
      options.queued
      || step?.step === 'queue wait'
      || (!trialRunning && !proofWorking(item) && (
        item.stage === 'test'
        || firstFailing?.name === 'test'
        || (item.stage === 'merge' && item.gates.some(gate => !gate.passed && (gate.name === 'test' || gate.name === 'merge') && gate.reasons.some(reason => mergeWriterTrialPattern.test(reason) || reason === unobservedCandidateRefusal)))
      )),
    );
    if (waitingForTrial) return { blocked: false, label: 'Queued for testing' };
  }

  if (group === 'up-next') return { blocked: false, label: 'Up next' };
  if (group === 'backlog') return { blocked: false, label: 'Backlog' };
  if (item.stage === 'build' && !builderWorking(item, now)) return { blocked: false, label: 'Waiting' };
  return { blocked: false, label: stageWord[item.stage] ?? 'Moving' };
}

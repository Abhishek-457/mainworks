// GY-4900: how the batch gate reads smoke's failure. A case stops at its first failing step, so a
// step that already fails on the verified commit fails on every prefix of a batch too: it is a known
// red, it hides every step after it, and the failure bisected is the tip's step only when that step
// is not the known one.

/** The step a trial's failing-case detail names (`step N NAME: reason`), else the whole detail. */
export const failingStepName = (detail: string | null | undefined): string => /^step \d+ (.+?)(?:: |$)/.exec(detail ?? '')?.[1] ?? detail ?? '';
/** The 1-based position of the step a trial's failing-case detail names, or null when it names none. */
const failingStepIndex = (detail: string | null | undefined): number | null => { const index = /^step (\d+) /.exec(detail ?? '')?.[1]; return index ? Number(index) : null; };

/** The gate's reading of smoke's failure on the batch tip. */
export interface SmokeFailure {
  /** The tip fails a step that already fails on the verified commit: a known red. */
  known: boolean;
  /** The step failing on the verified commit, by name and position; null when smoke passes there. */
  knownStep: { name: string; index: number } | null;
  /** The tip fails a step behind the known one, which hides it on every prefix: no bisect can show its merge. */
  masked: boolean;
}

/**
 * `verified` and `tip` are the trials' failing-step details of smoke on each commit. `verified` is
 * null when smoke passed there, and undefined when it failed there and no step was kept.
 */
export function judgeSmoke(verified: string | null | undefined, tip: string | null | undefined): SmokeFailure {
  const knownStep = verified === null ? null : { name: failingStepName(verified), index: failingStepIndex(verified) ?? Infinity };
  const known = !!knownStep && knownStep.name === failingStepName(tip);
  const masked = !!knownStep && !known && (failingStepIndex(tip) ?? -1) >= knownStep.index;
  return { known, knownStep, masked };
}

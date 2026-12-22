import type { GateRecord } from '../batch-gate.js';
import { gatedCases } from './gate-steps.js';
import type { BranchDeployRecord } from '../deploy-commands.js';
import type { ServingReport } from '../deploy-watch.js';

/** Gate bootstrap alone is not a passed release check; health alone is not verification. */
export function deliveryStatus(
  serving: Pick<ServingReport, 'main' | 'pending'>,
  observed: { commit: string; at: string; stale: boolean } | null,
  gate: GateRecord | null,
  branchDeploys?: Record<string, BranchDeployRecord> | null,
) {
  const outcome = gate?.lastOutcome;
  const passed = !!gate?.verified && ((outcome?.outcome === 'verified' && outcome.tip === gate.verified) || gate.published === gate.verified);
  const verified = passed && observed && !observed.stale && observed.commit === gate?.verified
    ? { commit: observed.commit, at: gate!.verifiedAt } : null;
  const flight = gate?.inFlight;
  const states = { verified: 'Passed', reverted: 'Reverted', timeout: 'Timed out', retry: 'Waiting', held: 'Held', error: 'Failed' };
  const branches = branchDeploys ? Object.values(branchDeploys).sort((a, b) => a.branch.localeCompare(b.branch)) : [];
  return {
    main: serving.main, pending: serving.pending, observed, verified, branches,
    check: {
      state: flight ? 'Running' : gate?.held ? 'Held' : outcome ? states[outcome.outcome] : 'Pending',
      commit: flight?.tip ?? outcome?.tip ?? null,
      at: flight?.startedAt ?? outcome?.finishedAt ?? null,
      reason: gate?.held?.reason ?? outcome?.reason ?? null,
      // GY-5543: a run in flight shows its own cases so far, never the previous run's verdict under this commit.
      cases: flight ? gatedCases(flight) ?? {} : outcome?.cases ?? {},
      // GY-5119: main is red from a failed, reverted or held batch until the gate verifies main again; a run in flight keeps the last verdict.
      // GY-5584: so is a timed-out batch whose own runs failed a case.
      red: !!gate?.held || outcome?.outcome === 'reverted' || outcome?.outcome === 'error' || outcome?.outcome === 'held'
        || (outcome?.outcome === 'timeout' && Object.values(outcome.cases ?? {}).some(verdict => verdict !== 'pass')),
    },
  };
}

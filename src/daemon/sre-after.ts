// Concern: GY-5078 — each loop pass records the after value of every logged SRE action whose 6-hour
// observation window has elapsed and has none yet, read from the control plane's current 6-hour flow numbers.
import { namedFlowNumber } from '../flow-numbers.js';
import type { Cycle } from './cycle.js';

export const sreObservationMs = 6 * 3_600_000;

export async function sreAfterStep({ effects, clock }: Pick<Cycle, 'effects' | 'clock'>) {
  const sre = effects.sreActions;
  if (!sre) return;
  const due = (await sre.read()).actions.filter(action => action.kind === 'action' && action.after === null && action.metric && namedFlowNumber(action.metric) && clock - Date.parse(action.at) >= sreObservationMs);
  if (!due.length) return;
  // GY-5456: a server that has not measured the flow yet answers `measured: false`; the after values wait for the next pass.
  const flow = (await sre.flow())['6h'];
  if (!flow) return;
  for (const action of due) {
    const after = namedFlowNumber(action.metric!)!(flow) ?? null;
    if (after !== null) await sre.record(action.id, after);
  }
}

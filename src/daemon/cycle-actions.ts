// Concern: the bookkeeping every cycle step shares — record and note actions, run a fallible stage action, close panes.
import { paneAlreadyGone } from '../request-settlement.js';
import { record, type DaemonEffects } from './effects.js';
import { message, type DaemonAction, type DaemonActionKind } from './state.js';
import type { Cycle } from './cycle.js';

export const iso = (ms: number) => new Date(ms).toISOString();
export const recordAction = (cycle: Cycle, key: string, kind: DaemonActionKind, work: string | null, outcome: DaemonAction['state'], detail: string, extra: { principal?: string | null; epoch?: number | null; attempts?: number; cycle?: number; since?: string } = {}) =>
  record(cycle.state, key, { kind, work, principal: extra.principal ?? null, state: outcome, detail, attempts: extra.attempts ?? (cycle.state.actions[key]?.attempts ?? 0) + 1, ...(extra.epoch !== undefined ? { epoch: extra.epoch } : {}), ...(extra.since ? { since: extra.since } : {}), cycle: extra.cycle ?? cycle.state.cycle }, cycle.now(), cycle.effects.persist);
export const note = async (cycle: Cycle, key: string, kind: DaemonActionKind, work: string | null, outcome: DaemonAction['state'], detail: string, principal: string | null = null) =>
  cycle.performed.push(await recordAction(cycle, key, kind, work, outcome, detail, { principal }));
export async function tryNote(cycle: Cycle, key: string, kind: DaemonActionKind, work: string | null, run: () => Promise<string>, failed: string, principal: string | null = null, skipDone = false): Promise<boolean> {
  if (skipDone && cycle.state.actions[key]?.state === 'done') return false;
  try { await note(cycle, key, kind, work, 'done', await run(), principal); return true; }
  catch (error) { await note(cycle, key, kind, work, 'failed', `${failed}: ${message(error)}`, principal); return false; }
}
export const closePane = async (effects: DaemonEffects, pane: string | null | undefined) => {
  if (pane) await Promise.resolve(effects.closeSession(pane)).catch(error => { if (!paneAlreadyGone(error)) throw error; });
};

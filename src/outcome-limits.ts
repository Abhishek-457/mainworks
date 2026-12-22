// Concern: GY-5661 — the four daily outcome numbers (merge to live p90, worded 'Slowest merges to go live', red-main minutes, reverts per 1,000 merges,
// reactive share, worded 'Fixes') beside the limits the master config sets, as lead status, the Overview and the Lead's wake read them.
import type { FlowNumbers } from './flow-numbers.js';

/** The master config's run fields for the four limits, with their defaults. */
const outcomeLimitDefaults = { mergeToLiveLimitMinutes: 60, redMainLimitMinutes: 15, revertsLimitPer1000: 5, reactiveLimitPercent: 30 } as const;
export type OutcomeLimits = { -readonly [field in keyof typeof outcomeLimitDefaults]: number };
export const outcomeLimits = (run: Partial<Record<keyof OutcomeLimits, number | null>> = {}): OutcomeLimits =>
  Object.fromEntries(Object.entries(outcomeLimitDefaults).map(([field, value]) => [field, run[field as keyof OutcomeLimits] ?? value])) as OutcomeLimits;

type OutcomeName = 'mergeToLive' | 'redMain' | 'reverts' | 'reactive';
export interface OutcomeReading { name: OutcomeName; label: string; value: number | null; limit: number; unit: string; past: boolean; worst: string[] }

/** The four numbers of `flow` (the last 24 hours) beside `limits`; a number with nothing to measure is null and never past its limit. */
export function outcomeReadings(flow: FlowNumbers, limits: OutcomeLimits): OutcomeReading[] {
  const reading = (name: OutcomeName, label: string, value: number | null | undefined, limit: number, unit: string, worst: string[] = []): OutcomeReading =>
    ({ name, label, value: value ?? null, limit, unit, past: value != null && value > limit, worst });
  const share = flow.merges ? flow.reactiveMerges ?? 0 : null;
  return [
    reading('mergeToLive', 'Slowest merges to go live', flow.mergeToLiveP90 == null ? null : Math.round(flow.mergeToLiveP90), limits.mergeToLiveLimitMinutes, ' min', flow.worst?.mergeToLive),
    reading('redMain', 'Main red', flow.redMainMinutes, limits.redMainLimitMinutes, ' min',
      (flow.redSpells ?? []).map(spell => `${spell.minutes} min from ${spell.from.slice(11, 16)}Z${spell.items.length ? ` (${spell.items.join(', ')})` : ''}`)),
    reading('reverts', 'Reverts per 1,000 merges', flow.merges ? Math.round(flow.reverts / flow.merges * 1000) : null, limits.revertsLimitPer1000, '', flow.worst?.reverts),
    reading('reactive', 'Fixes', share === null ? null : Math.round(share / flow.merges * 100), limits.reactiveLimitPercent, '%', flow.worst?.reactive),
  ];
}

const figure = (reading: OutcomeReading) => `${reading.value ?? '—'}${reading.value === null ? '' : reading.unit}`;
/** One reading as the owner reads it: "Main red 40 min (limit 15 min, past)". */
export const outcomeText = (reading: OutcomeReading) => `${reading.label} ${figure(reading)} (limit ${reading.limit}${reading.unit}${reading.past ? ', past' : ''})`;
/** The four on one line, for lead status. */
export const outcomeLine = (readings: readonly OutcomeReading[]) => `Last 24 h: ${readings.map(outcomeText).join(' · ')}`;

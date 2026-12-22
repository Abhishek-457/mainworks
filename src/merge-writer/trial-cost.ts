// Concern: GY-5752 — what a trial selected and what it cost, written into its result.json, and the last
// 24 h of trial compute in lead status: core-hours per merged item, cases per trial at the median and
// p90, and the five costliest cases, so a selection or reuse fix targets the cases that cost the most.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { trialRunFiles } from './trial-run.js';
import type { TrialE2eCase } from './e2e-trial.js';

/**
 * One case a trial selected: what it was, why it was selected, whether the trial ran it (`run`), took
 * the result of an earlier trial from the test-result cache (`reused`), or reached neither (`not run`),
 * and its seconds.
 */
export interface TrialCaseCost { case: string; reason?: string; ran: 'run' | 'reused' | 'not run'; seconds: number }

/** One case's cost over the window: its seconds summed, how many trials selected it, and by what reason. */
export interface TrialCostCase { case: string; seconds: number; selected: number; reasons: Record<string, number> }

/** What lead status shows of the last 24 h of trial compute. */
export interface TrialCost {
  /** The finished trials it read: a run still going has spent nothing it can count yet. */
  trials: number; withoutVerdict: number;
  /** Trial cores × their wall time, in hours. */
  coreHours: number; merges: number; coreHoursPerMergedItem: number | null;
  casesPerTrial: { median: number; p90: number };
  costliest: TrialCostCase[];
  line: string;
}

/** Whole seconds to a tenth: a case's time as the owner reads it. */
export const caseSeconds = (ms: number | undefined) => Math.round(Math.max(0, ms ?? 0) / 100) / 10;

/**
 * The cases a run's result.json lists under the reason the trial was selected for: the test files the
 * trial's own runs recorded, then each bound e2e case it selected, one entry per case.
 */
export function reportedCases(cases: readonly TrialCaseCost[], e2e: readonly TrialE2eCase[] | undefined, proofs: readonly string[], reason: string): TrialCaseCost[] {
  const listed: TrialCaseCost[] = cases.map(entry => ({ ...entry, reason: entry.reason ?? reason }));
  for (const proof of new Set(proofs)) {
    const recorded = e2e?.find(one => one.proof === proof);
    const ran = !!recorded && recorded.executed > 0;
    listed.push({ case: proof.startsWith('e2e:') ? proof.slice('e2e:'.length) : proof, reason, ran: recorded?.reusedFrom ? 'reused' : ran ? 'run' : 'not run', seconds: ran && !recorded?.reusedFrom ? caseSeconds(recorded!.durationMs) : 0 });
  }
  return listed;
}

const windowMs = 24 * 3_600_000;
const round1 = (value: number) => Math.round(value * 10) / 10;
/** The value at `fraction` of `sorted` by nearest rank: 10 samples' p90 is the 9th. */
const nearestRank = (sorted: readonly number[], fraction: number) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;
const json = (path: string): Record<string, unknown> | null => { try { return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>; } catch { return null; } };

/**
 * The last 24 h of trial compute, read from the runs under `runsRoot` and the merge times lead status
 * holds: every finished trial's cores × wall time, its cases, and the merged items it served. A window
 * with no trial and no merge has no figure.
 */
export function trialCostSummary(runsRoot: string, mergedAt: readonly string[], now: number): TrialCost | null {
  const since = now - windowMs, within = (at: string | undefined) => { const ms = Date.parse(at ?? ''); return ms >= since && ms <= now; };
  const runs: { cases: TrialCaseCost[]; cores: number; wallMs: number; verdict: boolean }[] = [];
  for (const entry of (() => { try { return readdirSync(runsRoot); } catch { return [] as string[]; } })()) {
    const files = trialRunFiles(join(runsRoot, entry));
    const spec = json(files.spec);
    if (!spec || !within(spec.startedAt as string | undefined)) continue;
    const result = json(files.result);
    if (!result) continue; // a run still going has not spent what it can count
    const rawCases = (result.run as { cases?: unknown } | undefined)?.cases;
    runs.push({ cases: Array.isArray(rawCases) ? rawCases as TrialCaseCost[] : [], cores: typeof result.cores === 'number' ? result.cores : 0,
      wallMs: typeof result.wallMs === 'number' ? Math.max(0, result.wallMs) : 0, verdict: result.ok === true });
  }
  const merges = mergedAt.filter(within).length;
  if (!runs.length && !merges) return null;
  const hours = runs.reduce((sum, run) => sum + run.cores * run.wallMs, 0) / 3_600_000, coreHours = round1(hours), withoutVerdict = runs.filter(run => !run.verdict).length;
  const coreHoursPerMergedItem = merges ? round1(hours / merges) : null;
  // A run that reached no verdict recorded no case, so only the runs that did say how many cases a trial costs.
  const counts = runs.filter(run => run.verdict).map(run => run.cases.length).sort((a, b) => a - b), median = nearestRank(counts, 0.5), p90 = nearestRank(counts, 0.9);
  const byCase = new Map<string, TrialCostCase>();
  for (const run of runs) for (const entry of run.cases) {
    const cost = byCase.get(entry.case) ?? { case: entry.case, seconds: 0, selected: 0, reasons: {} };
    const reason = entry.reason ?? 'trial', seconds = typeof entry.seconds === 'number' && Number.isFinite(entry.seconds) ? Math.max(0, entry.seconds) : 0;
    byCase.set(entry.case, { ...cost, seconds: round1(cost.seconds + seconds), selected: cost.selected + 1, reasons: { ...cost.reasons, [reason]: (cost.reasons[reason] ?? 0) + 1 } });
  }
  // The costliest first; cases at the same cost by selection count then name, so the five are the same whenever the numbers are.
  const costliest = [...byCase.values()].sort((a, b) => b.seconds - a.seconds || b.selected - a.selected || a.case.localeCompare(b.case)).slice(0, 5);
  const line = `${coreHoursPerMergedItem === null ? 'No merged item in the last 24 h, so no core-hours per merged item' : `${coreHoursPerMergedItem} core-hours per merged item over ${plural(merges, 'merged item')}`}`
    + ` (${plural(runs.length, 'trial')} spent ${coreHours} core-hours${withoutVerdict ? `, ${withoutVerdict} without a verdict` : ''}); ${plural(median, 'case')} per trial at the median, ${p90} at p90`
    + `${costliest.length ? `; costliest: ${costliest.map(entry => `${entry.case} ${entry.seconds} s over ${plural(entry.selected, 'selection')}`).join(', ')}` : ''}`;
  return { trials: runs.length, withoutVerdict, coreHours, merges, coreHoursPerMergedItem, casesPerTrial: { median, p90 }, costliest, line };
}

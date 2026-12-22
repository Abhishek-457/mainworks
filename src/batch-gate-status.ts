// GY-4900: the master status attention lines that read the gate record. batch-gate.ts keeps the
// record and the run; these read a held batch, bisect-ended notice, in-flight summary and stale diagnostics.
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { formatAge } from './model/duration.js';
import type { GateRecord } from './batch-gate.js';
import type { Work } from './model/work.js';
import type { MergeLedgerState } from './model/merge-ledger.js';
import { awaitsMerge, isBaseRepair, isGateRepair, isHotfix } from './model/merge-queue.js';

export const timeoutHold = (held: GateRecord['held']): boolean => !!held && /timed out twice/.test(held.reason);

const bisectCapPrefix = 'Release check stopped bisecting ';
const codeSizeWindow = 30, dayMs = 24 * 60 * 60_000;

export interface CodeSizeReading { day: string; commit: string; source: number; tests: number }
interface CodeSizeSummary {
  day: string; commit: string; source: number; tests: number;
  sourceChange: number | null; testsChange: number | null; baselineDay: string | null;
}

export function recordCodeSize(readings: readonly CodeSizeReading[] | undefined, reading: CodeSizeReading): CodeSizeReading[] {
  return [...(readings ?? []).filter(entry => entry.day !== reading.day), reading].sort((a, b) => a.day.localeCompare(b.day)).slice(-codeSizeWindow);
}

/** Latest code-base size reading and its change against seven days earlier (or the oldest reading kept). */
export function codeSizeSummary(record: Pick<GateRecord, 'codeSize'> | null): CodeSizeSummary | null {
  if (!record?.codeSize?.length) return null;
  const sorted = [...record.codeSize].sort((a, b) => a.day.localeCompare(b.day));
  const latest = sorted.at(-1)!, prior = sorted.slice(0, -1);
  const targetMs = Date.parse(`${latest.day}T00:00:00Z`) - 7 * dayMs;
  const baseline = prior.findLast(entry => Date.parse(`${entry.day}T00:00:00Z`) <= targetMs) ?? prior[0] ?? null;
  return {
    day: latest.day, commit: latest.commit.slice(0, 12), source: latest.source, tests: latest.tests,
    sourceChange: baseline ? latest.source - baseline.source : null, testsChange: baseline ? latest.tests - baseline.tests : null,
    baselineDay: baseline?.day ?? null,
  };
}

/** GY-4934: the standing Home line for a bisect-ended base or flaky failure, cleared once a later run verifies main. */
export function releaseCheckNotice(record: Pick<GateRecord, 'held' | 'lastOutcome'> | null): string | null {
  const reason = record?.held?.reason ?? (record?.lastOutcome?.outcome === 'held' ? record.lastOutcome.reason : null);
  return reason && reason.startsWith(bisectCapPrefix) ? reason : null;
}

/** GY-4934: a detached run whose exit file exists on disk is finished, so its step/run are never shown as live. */
export function gateInFlightSummary(flight: GateRecord['inFlight']) {
  if (!flight) return null;
  const exited = !!flight.run && existsSync(join(flight.run.directory, 'exit'));
  return {
    tip: flight.tip.slice(0, 12), startedAt: flight.startedAt,
    step: exited ? null : flight.step ?? null, progress: exited ? null : flight.progress ?? null,
    run: exited || !flight.run ? null : basename(flight.run.directory), waitedMs: flight.waitedMs ?? 0,
    holds: 'first claim on trial slots (up to half; merge trials keep the rest; a priority-0 item\'s Builder check goes ahead); implementation continues within heat and worker capacity limits',
  };
}

/** Any held gate is one master status attention line naming the hold, reason, and what clears it. */
export function gateHoldAttention(record: Pick<GateRecord, 'held'> | null, now: number): { subject: string; text: string; next: string }[] {
  const held = record?.held;
  if (!held) return [];
  return [{
    subject: 'the batch gate',
    text: `The batch gate is held on ${held.tip.slice(0, 12)} (for ${formatAge(held.at, now)}): ${held.reason}`,
    next: timeoutHold(held)
      ? 'A timeout is the host, not the change: the gate retries on the newest main within one cycle'
      : 'The hold clears when a merge moves main off the held tip: repair what the reason names',
  }];
}

/** GY-5610: two timed-out runs in a row: how many, the last one's longest step, and the upgrade that takes the gate's own fixes live; null otherwise. */
export function gateTimeout(record: Pick<GateRecord, 'attempt'> | null): { times: number; text: string; step: string | null; next: string } | null {
  const attempt = record?.attempt;
  if (!attempt || attempt.timeouts < 2) return null;
  const step = attempt.longest ? `${attempt.longest.step} (${Math.round(attempt.longest.ms / 60_000)} min)` : null;
  return { times: attempt.timeouts, step, text: `The release check timed out ${attempt.timeouts} times in a row${step ? `; its longest step was ${step}` : ''}`,
    next: 'The Lead takes the release check\'s own fixes live with mainworks upgrade' };
}

/** GY-5610: two timed-out runs in a row are one master status attention line. */
export const gateTimeoutAttention = (record: Pick<GateRecord, 'attempt'> | null) => { const timedOut = gateTimeout(record);
  return timedOut ? [{ subject: 'the release check', text: timedOut.text, next: `${timedOut.next}; this clears once a run passes` }] : []; };

/** Diagnostics that last completed over 30 hours ago are one master status attention line. */
export function diagnosticsAttention(record: Pick<GateRecord, 'diagnosticsAt' | 'diagnosticsRun'> | null, now: number): { subject: string; text: string; next: string }[] {
  if (!record?.diagnosticsAt || now - Date.parse(record.diagnosticsAt) <= 30 * 60 * 60_000) return [];
  const run = record.diagnosticsRun;
  return [{
    subject: 'the daily diagnostics',
    text: `Daily diagnostics last completed ${formatAge(record.diagnosticsAt, now)} ago${run ? `; the last run ${formatAge(run.at, now)} ago ${run.outcome}${run.reason ? `: ${run.reason}` : ''}` : ''}`,
    next: 'The loop retries each cycle: fix what the last run names',
  }];
}

/** GY-5632: what main's release check last failed (its failing cases, else `release check held`) while it has not verified main since; null on a verified main. A failing case carries its failing-step detail (GY-5600), so anything but a pass is a failure. */
export function mainRed(record: Pick<GateRecord, 'lastOutcome'> | null): string | null {
  const last = record?.lastOutcome;
  if (!last || last.outcome === 'verified') return null;
  const failing = Object.entries(last.cases ?? {}).filter(([, result]) => result !== 'pass').map(([id]) => id);
  return failing.length ? failing.join(', ') : last.outcome === 'held' ? 'release check held' : null;
}

/** GY-5632: stop the line — while main is red only priority-0 heads, hotfixes and repairs land; every other approved head waits for main to verify. */
export const waitsForGreenMain = (item: Pick<Work, 'priority' | 'title' | 'criteria'>) => item.priority !== 0 && !isHotfix(item) && !isGateRepair(item) && !isBaseRepair(item);

/** GY-5632: the one line lead status and the Overview show while approved heads wait for a red main, or null. */
export function mergesPaused(record: Pick<GateRecord, 'lastOutcome'> | null, work: readonly Work[]): { red: string; count: number; since: string; line: string } | null {
  const red = mainRed(record);
  if (!red) return null;
  const ledger: Record<string, MergeLedgerState> = Object.fromEntries(work.flatMap(item => item.mergeLedger ? [[item.key, item.mergeLedger] as const] : []));
  const count = work.filter(item => waitsForGreenMain(item) && awaitsMerge(item, ledger)).length;
  return count ? { red, count, since: record!.lastOutcome!.finishedAt, line: `Merges paused: main red (${red}); ${count} approved heads wait` } : null;
}

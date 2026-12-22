import { useEffect, useState } from 'react';
import type { Work } from '../../src/model';
import type { TrialTimings } from '../../src/model/task-evidence';
import { plainDuration } from '../../src/pipeline-speed';
import { formatAge } from '../../src/model/duration';
import { trialFailedGround } from '../../src/model/rework-ground';
import { deliveryStages, type DeliveryStage } from '../../src/model/delivery-stages';
import { stripStages, type Instant } from '../stages';
import { activityLabel } from '../item-page';

/**
 * GY-3599: the evidence the Task page shows beside the item itself — where its time went, stage by
 * stage, the checks recorded on its head with any failing output, and its changed files with each
 * file's diff.
 */
export interface TaskTimings { releasedAt: string | null; /** The install's checkout a submitted head lives in. */ checkout: string; trial: TrialTimings | null }
export interface ChangedFile { path: string; additions: number; deletions: number }
type Api = (path: string) => Promise<any>;

/** One read of an item's evidence path, again whenever the item changes; null until it answers or when it cannot. */
export function useEvidence<T>(api: Api, path: string | null, key: unknown): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => { let live = true; if (path) api(path).then(next => { if (live) setValue(next); }, () => { if (live) setValue(null); }); return () => { live = false; }; }, [path, key]);
  return value;
}

/** "20 s", "14 min", "1 h 5 min". */
const shortDuration = (ms: number) => ms < 60_000 ? `${Math.round(ms / 1000)} s` : plainDuration(ms / 60_000);

export interface Stage { id: DeliveryStage; label: string; state: 'done' | 'current' | 'failed' | 'pending'; ms: number | null }
/** The stages the strip times, in the loop's order: each one's word and the instants its time runs between (web/stages.ts). */
const timed: { id: DeliveryStage; label: string; from: Instant; to: Instant }[] = deliveryStages.flatMap(id => stripStages[id] ? [{ id, ...stripStages[id]! }] : []);
/** What the batch gate decided on this item (GY-5163): it verified a commit containing its merge, or reverted it. */
export interface GateVerdict { verified: boolean; reverted: boolean }
/**
 * The stages of the strip, each with the time this task spent in it, from instants the item, its
 * ledger, the batch gate and main's deployment already record: released, handed in, approved, the
 * merge started, merged, verified, served. A stage is done once a later instant exists, and its time
 * is known when both of its own carry a time (the gate records no time for a verdict). The merge stage
 * failed when the merge writer refused this head or its recorded checks did; Verified failed when the
 * batch gate reverted the merge.
 */
function taskStages(item: Work, timings: TaskTimings | null, gate: GateVerdict, servedAt: string | null, now: number): { stages: Stage[]; totalMs: number | null; merged: boolean } {
  const time = (value: string | null | undefined) => { const at = Date.parse(value ?? ''); return Number.isFinite(at) ? at : null; };
  const head = item.candidate?.sha, ledger = head && item.mergeLedger?.head === head ? item.mergeLedger : null, trial = head && timings?.trial?.head === head ? timings.trial : null;
  const submitted = item.submission ? time(item.pipeline?.resubmittedAt ?? item.pipeline?.submittedAt) : null;
  const approved = !item.policy.review ? submitted : time(item.observation?.reviews?.findLast(review => review.sha === head && review.state === 'APPROVED')?.submittedAt);
  const failed = !!trialFailedGround(item) || !!trial?.steps.some(step => step.result === 'failed');
  const served = time(servedAt);
  const instants: Record<Instant, number | null> = { released: time(timings?.releasedAt) ?? time(item.pipeline?.attempts[0]?.claimedAt), submitted, approved,
    intent: time(trial?.startedAt ?? ledger?.intentAt), merged: time(item.delivery?.mergedAt ?? item.observation?.mergedAt), verified: null, served };
  const reached = (instant: Instant) => instants[instant] !== null || (instant === 'verified' && (gate.verified || served !== null));
  // The stage the change is in: the one the latest reached instant opens, or Verified when the batch gate reverted it; past the last stage once served.
  const current = gate.reverted ? timed.findIndex(stage => stage.id === 'verify') : [timed[0]!.from, ...timed.map(stage => stage.to)].findLastIndex(reached);
  const stages = timed.map((stage, index): Stage => {
    const from = instants[stage.from], to = instants[stage.to];
    const ms = gate.reverted ? null : stage.id === 'merge' && trial && (failed || to !== null) ? trial.durationMs : from === null ? null : to !== null ? to - from : index === current && !reached(stage.to) ? now - from : null;
    const failedHere = index === current && (stage.id === 'merge' ? failed : stage.id === 'verify' && gate.reverted);
    return { id: stage.id, label: stage.label, state: index < current ? 'done' : index > current ? 'pending' : failedHere ? 'failed' : 'current', ms: ms === null ? null : Math.max(0, ms) };
  });
  const merged = instants.merged !== null;
  return { stages, totalMs: instants.released === null ? null : Math.max(0, (instants.merged ?? now) - instants.released), merged };
}

/** The pipeline row: each stage with this task's time in it, the total beside the median, and the merge stage's run counts and slowest file — so far while it runs. */
export function PipelineRow({ item, timings, gate, servedAt, median, now }: { item: Work; timings: TaskTimings | null; gate: GateVerdict; servedAt: string | null; median: number | null; now: number }) {
  const { stages, totalMs, merged } = taskStages(item, timings, gate, servedAt, now), head = item.candidate?.sha, trial = head && timings?.trial?.head === head ? timings.trial : null;
  const counts = [...(trial?.groups ?? []).map(group => `${group.name} ${group.passed}/${group.total}`), ...(trial?.slowest ? [`slowest: ${trial.slowest.file} ${shortDuration(trial.slowest.durationMs)}`] : [])];
  return <section className="task-pipeline" aria-label="Pipeline">
    {totalMs !== null && <p className="muted" data-pipeline-total>This task {plainDuration(totalMs / 60_000)}{merged ? '' : ' so far'}{median === null ? '' : ` · median ${plainDuration(median)}`}</p>}
    <ol>{stages.map(stage => <li key={stage.id} className={`stage-${stage.state}`} data-stage={stage.id} data-state={stage.state}>
      <strong>{stage.label}</strong>{stage.state === 'current' && <span className="stage-now">Now</span>}{stage.ms !== null && <span className="stage-time">{plainDuration(stage.ms / 60_000)}</span>}
      {stage.id === 'merge' && trial && counts.length > 0 && <span className="stage-note">{trial.soFar ? 'So far: ' : ''}{counts.join(' · ')}</span>}
    </li>)}</ol>
  </section>;
}

const marks = { passed: '✓', failed: '×', running: '●' } as const;
/** The checks recorded on this head while the merge writer tried it, each with its result and time, and the output of the one that failed, or of a run so far. */
export function Checks({ trial, output }: { trial: TrialTimings | null; output: string | null }) {
  return <section className="task-checks" aria-label="Checks">
    {trial?.steps.length ? <ul>{trial.steps.map((step, index) => <li key={index} className={`check-${step.result}`} data-check={step.step}>
      <span aria-hidden="true">{marks[step.result]}</span><span className="check-name">{step.step.replace(/^e2e:/, 'E2E case ')}</span><span className="check-result">{step.result}</span><span className="check-time">{shortDuration(step.durationMs)}</span></li>)}</ul>
      : <p className="muted">Tests run on main after this change merges, not on the change alone.</p>}
    {output && <pre className="run-log" aria-label="Test output">{output}</pre>}
    {!output && trial?.steps.at(-1)?.result === 'running' && <p className="muted">No test output yet: it shows as each group of tests ends.</p>}
  </section>;
}

/** The changed files with their line counts; a file's diff is read and shown when it is opened. */
export function ChangedFiles({ item, files, api }: { item: Pick<Work, 'id'>; files: ChangedFile[] | null; api: Api }) {
  const [open, setOpen] = useState<Record<string, string | null>>({});
  const toggle = (path: string) => {
    if (path in open) return setOpen(({ [path]: _closed, ...rest }) => rest);
    setOpen(shown => ({ ...shown, [path]: null }));
    void api(`work/${encodeURIComponent(item.id)}/diff?path=${encodeURIComponent(path)}`).then(body => String(body.diff ?? ''), (error: Error) => error.message)
      .then(diff => setOpen(shown => path in shown ? { ...shown, [path]: diff || 'No text diff: a binary file, or only its mode changed.' } : shown));
  };
  return <section className="task-diff" aria-label="Changed files">
    {!files?.length ? files && <p className="muted">No change submitted yet.</p>
      : files.map(file => <div key={file.path} data-file={file.path}>
        <button type="button" className="diff-file" aria-expanded={file.path in open} onClick={() => toggle(file.path)}><span className="diff-path">{file.path}</span><span className="diff-add">+{file.additions}</span><span className="diff-del">−{file.deletions}</span></button>
        {file.path in open && <pre className="run-log diff-text">{open[file.path] === null ? 'Reading the diff…' : open[file.path]!.split('\n').map((line, index) => <span key={index} className={line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-del' : line.startsWith('@@') ? 'muted' : undefined}>{line}{'\n'}</span>)}</pre>}
      </div>)}
  </section>;
}

/** The commands the Lead decides a task with (src/engine/commands), as the ledger records them. */
const decisions = new Set(['create', 'ready', 'hold', 'unblock', 'rework', 'requirements', 'priority', 'message', 'resolve', 'window', 'rereview', 'work.closed']);
type Event = { seq: number | string; kind: string; actor: string; created_at: string; payload?: { details?: { reason?: string; text?: string } } };
/** The Lead's decisions on this task, newest first: what it decided, why in its own words, and when. */
export function LeadDecisions({ events, now }: { events: Event[]; now: number }) {
  const made = events.filter(event => /master/.test(event.actor) && decisions.has(event.kind));
  if (!made.length) return <p className="muted">The Lead has made no decision on this task yet.</p>;
  return <ul className="lead-decisions">{made.map(event => { const said = event.payload?.details?.reason ?? event.payload?.details?.text;
    return <li key={event.seq} data-decision={event.kind}><strong>{activityLabel(event.kind)}</strong>{said ? <span>{said}</span> : null}<small className="muted">{formatAge(event.created_at, now)} ago</small></li>; })}</ul>;
}

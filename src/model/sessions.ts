import type { z } from 'zod';
import type { sessionHandleSchema } from '../model-boundary/sessions.js';
import type { Work } from './work.js';
/**
 * Durable session handles.
 *
 * A launched agent session is otherwise invisible to everyone but the process that launched it:
 * its pane identifier lives in that launcher's local ledger, and watching a specific agent means
 * asking a master to relay it. A handle puts the same facts on the item, where Mainworks's own
 * readers already look — what runtime and host it runs on, the workspace, tab and pane it occupies
 * there, the transcript it writes, and the one command or link that attaches to it.
 *
 * The coordinates are the runtime's own, and so is the attach command: the control plane records
 * what the launcher tells it and never names a multiplexer of its own. The handle is a record of a
 * runtime fact, not authority: it never decides a gate, never grants a lease, and a session that
 * ends keeps its handle so its transcript stays reachable.
 */

export const sessionKinds = ['implementation', 'review', 'proof', 'coordination'] as const;
export type SessionKind = typeof sessionKinds[number];
export const sessionStates = ['running', 'finished'] as const;
type SessionState = typeof sessionStates[number];
/** What the loop observed of a session: the runtime's reading, or its absence from the reports. */
export const observedSessionStates = ['working', 'idle', 'ended', 'lost'] as const;
export type ObservedSessionState = typeof observedSessionStates[number];

export interface SessionHandle {
  /** Stable per session: the dispatch request id, or `principal:epoch` for an assignment. */
  id: string; kind: SessionKind;
  principal: string;
  /** The attempt epoch the session works under, when it holds one. */
  epoch: number | null;
  runtime: string; host: string;
  /** The runtime's own coordinates, when it is a multiplexer that has them. */
  workspace: string | null; tab: string | null; pane: string | null;
  /** The runtime's own name for this session, when its launcher registered one; what the runtime's listing is matched against. */
  agentName: string | null;
  /** The slot this session occupies — its kind, plus the proof group for a proof session — so two sessions claiming one slot are recognisable as such. */
  role: string | null;
  /** The exact commit this session is bound to, when it is bound to one; a session for a head the item has moved past is superseded. */
  head: string | null; /** When `head` was last recorded as a different commit (GY-1460): a push, which a rewrite of the same head never moves. */ headAt?: string;
  /** HEAD before this implementation runtime started, to recognise a useful attempt. */
  initialHead?: string | null;
  /** Observed runtime start, after preparation; startedAt may be an earlier registration. */
  runtimeStartedAt?: string | null;
  /** The loop's reading of the attempt's worktree (GY-2961): its HEAD commit and a fingerprint of its uncommitted changes, stamped when this reading was first seen — the worktree progress that extends the attempt bound. */
  workTree?: { head: string | null; dirty: string | null; at: string } | null;
  /** The command or link the launcher says attaches to this session while it runs. */
  attach: string | null;
  /** Where the session writes its transcript, so a finished session is still readable. */
  transcript: string | null;
  /** What it is working on, in one line. */
  subject: string;
  startedAt: string; updatedAt: string; endedAt: string | null;
  state: SessionState; outcome: string | null;
  /** GY-5869: set only by the lease holder's authoritative notStarted release, never by session input. */
  notStarted?: true;
  /** The one session state every reader shares (GY-172, session-state.ts): what the loop last observed of it, when, and how many consecutive reports missed it. */
  observed?: ObservedSessionState | null; observedAt?: string | null; missedReports?: number;
  /** The launch attempt holding this handle (`registeredLaunch`): only it may close or re-coordinate it. */ launch?: string | null;
}
declare module './work.js' {
  interface AssignmentIdentity {
    /** GY-5869: set only by the lease holder's authoritative notStarted release. */
    notStarted?: true;
  }
}
export type SessionHandleInput = z.infer<typeof sessionHandleSchema>;
/** The fields only the loop's session report writes; the control plane refuses them from anybody else (`engine.ts`, `command === 'session'`). */
export const sessionObservationFields = ['observed', 'observedAt', 'missedReports'] as const;

/**
 * How many handles an item keeps, and the ceiling the list never passes.
 *
 * A bound that simply dropped the oldest entries would be a way to remove somebody else's handle:
 * record enough new ones and the running session an operator is about to attach to falls off the
 * end. So the bound evicts finished handles first, oldest first, and never evicts a running one to
 * make room — a list of live sessions grows up to the ceiling instead, which only a launcher can
 * fill (`engine.ts`, `command === 'session'`) and which keeps the document bounded regardless.
 */
export const sessionHandleLimit = 40;
const sessionHandleCeiling = 200;

function bounded(handles: SessionHandle[], recorded: SessionHandle): SessionHandle[] {
  if (handles.length <= sessionHandleLimit) return handles;
  const excess = handles.length - sessionHandleLimit;
  const retire = new Set<SessionHandle>();
  for (const handle of handles) {
    if (retire.size >= excess) break;
    // The handle just written is never the one dropped to make room for itself: a session that
    // ends would otherwise lose the transcript link the moment it recorded it.
    if (handle.state === 'finished' && handle !== recorded) retire.add(handle);
  }
  const kept = handles.filter(handle => !retire.has(handle));
  // The recorded handle is last, so trimming to the ceiling keeps it and drops the oldest.
  return kept.length <= sessionHandleCeiling ? kept : kept.slice(kept.length - sessionHandleCeiling);
}

/** A headless worker run's transcript reference on its session handle (GY-3259): the run id the item's run-log endpoint reads, never a host path. */
export const runTranscript = (run: string) => `run:${run}`;
export const transcriptRun = (transcript: string | null | undefined) => /^run:([0-9a-f-]{36})$/.exec(transcript ?? '')?.[1] ?? null;
/**
 * The command or link that attaches to this session: the one its launcher recorded while it runs,
 * and otherwise — for a session that has finished, or one whose runtime offers nothing to attach
 * to — its transcript. A handle with neither says so rather than offering something that cannot work.
 */
export function attachCommand(handle: Pick<SessionHandle, 'state' | 'attach' | 'transcript' | 'host'>): string {
  if (handle.state === 'running' && handle.attach) return handle.attach;
  if (handle.transcript) return `${handle.host}:${handle.transcript}`;
  return 'no attach command and no transcript were recorded for this session';
}
const observation = (input: SessionHandleInput, existing: SessionHandle | undefined) => {
  const observed = input.observed ?? existing?.observed, observedAt = input.observedAt ?? existing?.observedAt, missed = input.missedReports ?? existing?.missedReports;
  return { ...(observed ? { observed } : {}), ...(observedAt ? { observedAt } : {}), ...(missed ? { missedReports: missed } : {}) };
};
const headMoved = (input: SessionHandleInput, existing: SessionHandle | undefined, at: string) => (headAt => headAt ? { headAt } : {})(input.head && input.head !== existing?.head ? at : existing?.head ? existing.headAt : undefined);
/**
 * An item reaching Done ends its running implementation sessions in the same transaction (GY-3388),
 * so master status stops counting them as workers. The liveness sweep never supersedes an
 * implementation handle; review and proof handles still running are left to it, which closes them
 * as superseded by the delivery (GY-113).
 */
export function endImplementationSessions(work: Work, reason: string, now: Date): void {
  const at = now.toISOString();
  for (const handle of work.sessions ?? []) if (handle.kind === 'implementation' && handle.state === 'running')
    Object.assign(handle, { state: 'finished', endedAt: at, updatedAt: at, outcome: `ended: ${reason}`.slice(0, 500) });
}
/** Record or update one handle on the item, newest last, bounded. */
export function recordSession(work: Work, input: SessionHandleInput, principal: string, now: Date): SessionHandle {
  work.sessions ??= [];
  const at = now.toISOString();
  const existing = work.sessions.find(handle => handle.id === input.id);
  const reopened = existing?.state === 'finished' && input.state === 'running', runtimeFacts = reopened ? undefined : existing;
  const owner = (reopened ? input.principal : undefined) ?? existing?.principal ?? input.principal ?? principal;
  const epoch = input.epoch ?? existing?.epoch ?? null;
  const handleEpoch = epoch ?? Number(/:(\d+)$/.exec(input.id)?.[1]);
  const existingEpoch = existing ? existing.epoch ?? Number(/:(\d+)$/.exec(existing.id)?.[1]) : null;
  // GY-5869: preserve the authoritative notStarted release mark across late registrations and session updates.
  const notStarted = Boolean(
    (existing?.notStarted && (input.epoch == null || input.epoch === existingEpoch))
    || (input.kind === 'implementation' && [work.lastAssignment, work.previousAssignment].some(
      entry => entry?.notStarted && entry.owner === owner && entry.epoch === handleEpoch,
    )),
  );
  const handle: SessionHandle = {
    // The owner is fixed at the first record and never moves: a launcher names the session it
    // started, and an ordinary update cannot hand the handle to somebody else.
    // A handle recorded running again after it ended is a fresh session under the same id — a
    // launch retried on another profile for one request — and belongs to whoever runs that one.
    id: input.id, kind: input.kind, principal: owner,
    epoch,
    ...(notStarted ? { notStarted: true as const } : {}),
    runtime: input.runtime, host: input.host,
    // The coordinates a launcher registered are kept when a later write omits them: the session
    // itself fills in the tab and transcript only it knows, and must not blank the name and head
    // its launcher recorded — those are what liveness reconciliation matches the runtime against.
    // A reopened handle is another runtime session: the previous attempt's name, pane, attach
    // command and transcript say nothing about it, so only what this registration supplies stands.
    agentName: input.agentName ?? runtimeFacts?.agentName ?? null, role: input.role ?? existing?.role ?? null, head: input.head ?? existing?.head ?? null,
    ...(input.initialHead ?? runtimeFacts?.initialHead ? { initialHead: input.initialHead ?? runtimeFacts?.initialHead } : {}),
    ...((input.runtimeStartedAt ?? runtimeFacts?.runtimeStartedAt) ? { runtimeStartedAt: input.runtimeStartedAt ?? runtimeFacts?.runtimeStartedAt } : {}),
    workTree: reopened ? null : input.workTree ?? runtimeFacts?.workTree ?? null,
    workspace: input.workspace ?? runtimeFacts?.workspace ?? null, tab: input.tab ?? runtimeFacts?.tab ?? null, pane: input.pane ?? runtimeFacts?.pane ?? null,
    attach: input.attach ?? runtimeFacts?.attach ?? null,
    transcript: input.transcript ?? runtimeFacts?.transcript ?? null,
    subject: input.subject,
    startedAt: reopened ? at : existing?.startedAt ?? at,
    // A report refreshes liveness, not worker activity. Closing or reopening still updates the handle.
    updatedAt: existing && input.state === existing.state && input.observedAt !== undefined ? existing.updatedAt : at,
    endedAt: input.state === 'finished' ? existing?.endedAt ?? at : null,
    // A running session may carry an outcome too — "waiting on input" is a fact about a session
    // that has not ended — so the note is kept rather than dropped for want of an end.
    state: input.state, outcome: input.outcome ?? (reopened ? null : existing?.outcome ?? null),
    // The observation is the loop's to write; a launcher or the session itself updating its
    // coordinates keeps the last one, and a reopened handle starts without the previous session's.
    // So does the attempt holding the handle: a write without a token (the report, the session) keeps it.
    ...observation(input, reopened ? undefined : existing), ...headMoved(input, existing, at),
    ...((input.launch ?? existing?.launch) ? { launch: input.launch ?? existing?.launch } : {}),
  };
  work.sessions = bounded([...work.sessions.filter(entry => entry.id !== input.id), handle], handle);
  return handle;
}

// One line per session for a reader, and the one reading of whether it is running: session-state.ts (GY-172).
export { sessionSummary } from './session-state.js';


/**
 * Session liveness: the recorded state reconciled against the runtime, rather than trusted.
 *
 * A handle used to say `running` until a session, its launcher or an admin said otherwise, and
 * nothing ever contradicted it — so a session that crashed, lost its pane or was killed stayed
 * recorded as running for good, and every reader believed it, the launcher's own busy check
 * included. That is why a dead session held its role slot until somebody noticed by hand. So the
 * record is reconciled, by a sweep on a bounded interval (`dispatch/tick.ts`, every dispatch tick)
 * rather than a reaction to something reporting in — a session that died reports nothing, which is
 * the whole problem. Two further closures come from the item rather than the runtime: a review or
 * proof session bound to a head, a candidate or an item that has moved on is over, and two live
 * sessions for one role and head cannot both stand. None of it is authority — a closure decides no
 * gate, ends no lease and stops no process; the runtime already did, or the session is stalled
 * rather than gone, which `overlongSessions` surfaces instead of closing.
 *
 * What is here is the rule: what the runtime says about one handle, and what the item says about
 * one session. The sweep that applies it across the graph, and the closure it writes back, belong
 * to the interval that runs them (`dispatch/session-sweep.ts`, `reconcileSessionLiveness`).
 */

/** What a runtime reports about one session it is running: its own name for it, the pane it holds, and its state. */
/** `agent` is the agent the runtime detects in the pane: `null` says the pane holds none (it exited to a shell); absent, the runtime does not say. */
export interface RuntimeSession { name?: string; pane_id?: string; agent_status?: string; agent?: string | null; workspace_id?: string; cwd?: string; foreground_cwd?: string; tokens?: Record<string, string> }
/**
 * The reported states that mean a session has ended rather than one still holding its place. Any
 * other state is live — `idle`, `done` and `blocked` all included.
 *
 * `done` in particular is not an ending: a multiplexer reports it for a session that finished work
 * nobody has looked at yet, the same underlying at-prompt state as `idle` and differing only in
 * whether a human focused the tab, which in a headless fleet nobody ever does. It is how a live
 * session waiting for its next prompt is normally reported, which is why the rest of the codebase
 * groups it with `idle` as ready for input (`master-daemon.ts`'s `stoppedStates`) and closes such a
 * pane deliberately rather than believing it already gone. A session waiting at a prompt still
 * holds its pane, and that is the one moment somebody needs its attach command.
 *
 * A coding runtime that actually exited is *absent* from the listing, which the `vanished` rule
 * already covers; the states named here are the ones a listing may still report for a session that
 * is over, and a runtime with terminal states of its own extends them (`harness.ts`).
 */
export const endedRuntimeStates: readonly string[] = ['exited', 'exit', 'error', 'failed', 'killed', 'stopped', 'offline', 'gone'];
export type RuntimeStates = (runtime: string) => readonly string[];
/** Which runtime's vocabulary to judge a reported state by; the shared set answers when nothing is passed. */
export interface LivenessOptions { states?: RuntimeStates }
const defaultStates: RuntimeStates = () => endedRuntimeStates;
/**
 * How long a handle the runtime no longer reports is left alone. A listing is not instantaneous — a
 * session recorded at launch appears in its runtime's inventory a moment later — so a young handle is left be.
 */
export const sessionVanishGraceMs = 60_000;
/** The slot a session occupies: what its launcher registered, else its kind. One item holds one live session per slot and head. */
export const sessionRole = (handle: Pick<SessionHandle, 'kind' | 'role'>) => handle.role ?? handle.kind;
/** The runtime entry that is this session, matched on the coordinates its launcher recorded. */
export function runtimeSessionOf(handle: Pick<SessionHandle, 'pane' | 'agentName'>, runtime: RuntimeSession[]) {
  return runtime.find(entry => !!handle.pane && entry.pane_id === handle.pane) ?? runtime.find(entry => !!handle.agentName && entry.name === handle.agentName);
}

export type Liveness = 'live' | 'ended' | 'vanished' | 'unreconciled' | 'unknown';
/**
 * What the runtime says about a recorded session. `unknown` is a runtime that could not be read,
 * a handle another host launched — this runtime inventory was never asked about it, and every
 * other local-runtime judgment in the codebase is host-scoped the same way — and `unreconciled` a
 * handle with no coordinate to match on: none of the three is evidence that a session is gone, and
 * none closes a record, where an unreadable runtime would otherwise close the whole graph at once.
 */
export function sessionLiveness(handle: Pick<SessionHandle, 'pane' | 'agentName' | 'runtime' | 'host'>, runtime: RuntimeSession[] | null, states: RuntimeStates = defaultStates, hostId?: string | null): Liveness {
  if (!runtime) return 'unknown';
  if (hostId && handle.host !== hostId) return 'unknown';
  if (!handle.pane && !handle.agentName) return 'unreconciled';
  const entry = runtimeSessionOf(handle, runtime);
  if (!entry) return 'vanished';
  return states(handle.runtime).includes(entry.agent_status ?? '') ? 'ended' : 'live';
}

const short = (sha: string) => sha.slice(0, 12);
/** The heads this item still has a session's worth of work on: its candidate, and every head a dispatch request names. */
export function boundHeads(work: Pick<Work, 'candidate' | 'autoDispatch'>): string[] {
  const dispatch = work.autoDispatch;
  return [...new Set([work.candidate?.sha, dispatch?.review?.sha, ...(dispatch?.producers ?? []).map(request => request.sha)].filter((sha): sha is string => !!sha))];
}
/**
 * Why a review or proof session is bound to something the item has moved past, or null while it
 * still answers the head it was launched for. An implementation session is not judged here: its
 * lease decides what it may still do, and ending its handle would strand a worker being stopped.
 */
export function supersededSession(work: Work, handle: Pick<SessionHandle, 'kind' | 'head'>, now: Date): string | null {
  if (handle.kind !== 'review' && handle.kind !== 'proof') return null;
  if (work.stage === 'done') return `${work.key} was delivered, so nothing this session produces can bind a candidate`;
  if (work.observation?.merged) return `the candidate it was bound to merged${work.observation.mergeSha ? ` as ${short(work.observation.mergeSha)}` : ''}`;
  if (work.reworkRequested) return `${work.key} was returned to a worker for rework, so the next candidate is requested afresh`;
  if (work.lease && Date.parse(work.lease.expiresAt) > now.getTime()) return `${work.key} was returned to a worker (${work.lease.owner} holds epoch ${work.lease.epoch} until ${work.lease.expiresAt})`;
  if (!handle.head) return null;
  const heads = boundHeads(work);
  if (heads.includes(handle.head)) return null;
  return `head ${short(handle.head)} was superseded by ${heads.length ? heads.map(short).join(', ') : `a head ${work.key} no longer has`}`;
}

/**
 * The longest a session of each role may run before it is surfaced: a producer session's ceiling is
 * the loop's own `producerTimeoutMinutes` (default 120), when its request expires, and a
 * coordination session outlives the work it shepherds, so it gets a shift rather than an hour.
 */
export const roleSessionMaximumMs: Record<SessionKind, number> = { implementation: 4 * 3_600_000, review: 3_600_000, proof: 2 * 3_600_000, coordination: 12 * 3_600_000 };

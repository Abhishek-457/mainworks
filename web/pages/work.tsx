import './work.css';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isClosed, type Work } from '../../src/model';
import { relandHolds } from '../../src/model/board';
import { mergedAt, releasedAt, timedGroups, type BoardItem, type Group } from '../groups';
import { releaseView } from '../../src/model/release';
import { assignment } from '../../src/model/assignment';
import { formatDuration } from '../../src/model/duration';
import { CandidatePr, CandidateSha } from '../candidate';
import TaskKey from '../components/task-key';
import HoldReason from '../components/hold-reason';
import { stepHeld } from '../../src/model/pr-steps';
import { Agent, BuildLine } from '../fun';
import Term from '../components/term';
import { workState } from '../../src/model/work-state';
import { goalName } from '../../src/model/project-memory';
import { EmptyState, Paged } from '../components/page-layout';
import type { Dashboard } from './dashboard';
import { plainDuration } from '../../src/pipeline-speed';
import { flowStations, percent, reworkCauses } from '../../src/flow-numbers';
import type { FlowReport } from '../../src/server/flow';
import { flowReport } from '../flow';
import { useReadOnMerge } from '../read-on-merge';

/** GY-3600 / GY-4652: the Work list's filters, each a query parameter (`?filter=blocked`). */
export const workFilters = ['in-flight', 'blocked', 'up-next', 'shipped-today'] as const;
export type WorkFilter = typeof workFilters[number];
const filterLabel: Record<WorkFilter, string> = { 'in-flight': 'In flight', blocked: 'Blocked', 'up-next': 'Up next', 'shipped-today': 'Shipped today' };
const inFilter: Record<WorkFilter, (row: Row) => boolean> = {
  'in-flight': row => row.group === 'needs-you' || row.group === 'blocked' || row.group === 'moving' || row.blocked,
  blocked: row => row.blocked,
  'up-next': row => row.group === 'up-next' && !row.blocked,
  'shipped-today': row => row.group === 'shipped' && row.today,
};
/** Blocked first within a goal, then by how close to live. */
const order: Record<Group, number> = { blocked: 0, 'needs-you': 1, moving: 2, 'up-next': 3, backlog: 4, shipped: 5 };
const rowOrder = (row: Row) => row.blocked ? 0 : order[row.group === 'blocked' ? 'moving' : row.group];

interface Row { item: Work; group: Group; entry?: BoardItem; today: boolean; state: string; blocked: boolean; held?: string }

const minutes = (from: number, now: number) => formatDuration((now - from) / 60000);

/** The Builder by its friendly name (the account id on hover) and the runtime it ran on; a dash before anyone claims it. */
function Builder({ item, now }: { item: Work; now: number }) {
  const { owner } = assignment(item, now);
  if (!owner) return <>—</>;
  const named = item.lastAssignment?.owner === owner ? item.lastAssignment : undefined;
  return <>{named?.displayName ? <span className="agent" data-agent={owner} title={owner}>{named.displayName}</span> : <Agent id={owner}/>}{named?.runtime ? ` · ${named.runtime}` : ''}</>;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * GY-3624: one line under the header with attempts an hour and first-pass yield over the last 24
 * hours, whose fold opens each station's wait and the rework causes; a station whose slowest tenth
 * passes an hour is one warning line naming it and its oldest item.
 */
/** GY-3677: the flow numbers from GET /api/flow, read once a minute; /api/status no longer carries them. */
function Flow({ api }: { api: Dashboard['api'] }) {
  const [flow, setFlow] = useState<FlowReport | null>(null);
  useEffect(() => {
    let active = true;
    const read = () => flowReport(api).then(value => { if (active) setFlow(value); }, () => {});
    read(); const timer = setInterval(read, 60_000);
    return () => { active = false; clearInterval(timer); };
  }, []);
  return <FlowLine flow={flow}/>;
}

/** GY-4955: the flow numbers behind one Flow details disclosure under the list; the header keeps only its one fact. */
export function FlowLine({ flow }: { flow?: FlowReport | null }) {
  const day = flow?.['24h'];
  if (!day) return null;
  const cap = (text: string) => text[0].toUpperCase() + text.slice(1);
  return <details className="flow-details" data-flow-details><summary>Flow details</summary><div className="flow-fold">
    <p className="flow-line">Last 24 hours: <span data-flow-attempts>{day.attemptsPerHour.toFixed(1)} attempts an hour</span> · <span data-flow-yield>{percent(day.firstPassYield)} first pass</span> · <span className="muted" data-flow-age>as of {flow!.ageSeconds} s ago</span></p>
    {flow?.attention && <p className="flow-line flow-attention" data-flow-attention>{flow.attention.text}</p>}
    <table className="sessions-table compact-table flow-table" aria-label="Wait at each station, last 24 hours">
      <thead><tr><th scope="col">Station</th><th scope="col">Median</th><th scope="col">Slowest tenth</th><th scope="col">Oldest</th></tr></thead>
      <tbody>{flowStations.map(station => { const at = day.stations[station]; return <tr key={station} data-station={station}>
        <th scope="row">{cap(station)}</th><td data-label="Median">{at ? plainDuration(at.median) : '—'}</td><td data-label="Slowest tenth">{at ? plainDuration(at.p90) : '—'}</td><td data-label="Oldest">{at ? `${at.oldest.key} · ${plainDuration(at.oldest.minutes)}` : '—'}</td></tr>; })}</tbody>
    </table>
    <table className="sessions-table compact-table flow-table" aria-label="Sent back, last 24 hours">
      <thead><tr><th scope="col">Sent back by</th><th scope="col">Times</th></tr></thead>
      <tbody>{reworkCauses.map(cause => <tr key={cause} data-cause={cause}><th scope="row">{cap(cause)}</th><td data-label="Times">{day.rework[cause]}</td></tr>)}</tbody>
    </table>
    {day.reviewReasons?.length ? <p className="muted" data-review-reasons>Review reasons: {day.reviewReasons.map(reason => `${cap(reason.label)} ${reason.count}`).join(' · ')}</p> : null}
    {day.endings?.length ? <p className="muted" data-flow-endings>Stopped without a merge or rework: {day.endings.slice(0, 3).map(ending => `${cap(ending.reason)} ${ending.count}`).join(' · ')}</p> : null}
    {day.flakyChecks?.length ? <p className="muted" data-flaky-checks>Flaky checks: {day.flakyChecks.map(flaky => `${flaky.check} ${flaky.count}`).join(' · ')}</p> : null}
    {day.trialFailures?.length ? <p className="muted" data-trial-failures>Failing checks: {day.trialFailures.map(failing => `${failing.check} ${failing.count}`).join(' · ')}</p> : null}
    {flow!.onboarding?.map(line => <p key={line.repository} className="muted" data-flow-onboarding>{line.repository}: {line.waiting ? `no merge yet, waiting ${plainDuration(line.minutes)}` : `${plainDuration(line.minutes)} from connection to first merge · ${line.firstRealMinutes == null ? 'no real item merged yet' : `${plainDuration(line.firstRealMinutes)} to first real item`}`}</p>)}
    <p className="muted">Flaky trials {percent(day.flakyRate)} of {day.trials}. Merges reverted {percent(day.revertRate)}.</p>
  </div></details>;
}

/** GY-4763, GY-5361: inline milestone/goal filter chips inside the single Work toolbar row. */
function GoalChips({ goals, progress, activeGoal, onSelect }: {
  goals: string[];
  progress(goal: string): { shipped: number; total: number };
  activeGoal: string | null;
  onSelect(goal: string | null): void;
}) {
  const [showDone, setShowDone] = useState(false);
  // Goals still in progress come first; fully shipped ones wait behind one Done chip.
  const finished = (goal: string) => { const { shipped, total } = progress(goal); return total > 0 && shipped === total; };
  // Chips that do not fit the toolbar row hide behind one '+N' chip that opens them all.
  const [open, setOpen] = useState(false);
  const [hidden, setHidden] = useState(0);
  const strip = useRef<HTMLDivElement>(null);
  const expanded = showDone || goals.some(goal => goal === activeGoal && finished(goal));
  useLayoutEffect(() => {
    const element = strip.current;
    if (!element || open) return;
    const measure = () => {
      // Widths, not positions: hidden chips sit after '+N' (CSS order), so only their widths are stable.
      const chips = [...element.querySelectorAll<HTMLElement>(':scope > [data-goal-filter], :scope > [data-goal-done]')];
      const fits = (room: number) => { let used = 0; return chips.findIndex(chip => (used += chip.offsetWidth + 4) - 4 > room); };
      // On phones the strip wraps, so every chip shows.
      let cut = getComputedStyle(element).flexWrap === 'wrap' ? -1 : fits(element.clientWidth);
      if (cut >= 0) cut = fits(element.clientWidth - 52);
      setHidden(cut < 0 ? 0 : chips.length - cut);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, goals.join('\n'), expanded]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!goals.length) return null;
  const done = goals.filter(finished), moving = goals.filter(goal => !finished(goal));
  // Strip order: goals in progress, the Done chip, then the finished goals it opens.
  const slot = (goal: string) => finished(goal) ? moving.length + 1 + done.indexOf(goal) : moving.indexOf(goal);
  const cut = open ? Infinity : moving.length + (done.length ? 1 : 0) + (expanded ? done.length : 0) - hidden;
  const chip = (goal: string) => {
    const { shipped, total } = progress(goal);
    const active = activeGoal === goal;
    return <button type="button" key={goal} className={['chip goal-chip', active && 'active', slot(goal) >= cut && 'overflow'].filter(Boolean).join(' ')} aria-pressed={active} data-goal-filter={goal} onClick={() => onSelect(active ? null : goal)}>
      {goal} <span className="count">{shipped}/{total}</span>
    </button>;
  };
  const activeHidden = activeGoal !== null && goals.includes(activeGoal) && slot(activeGoal) >= cut;
  return <div role="group" aria-label="Filter by milestone" className={open ? 'goal-filters open' : 'goal-filters'} ref={strip}>
    {moving.map(chip)}
    {done.length > 0 && <button type="button" className={moving.length >= cut ? 'chip goal-chip overflow' : 'chip goal-chip'} aria-expanded={expanded} data-goal-done onClick={() => setShowDone(!showDone)}>Done <span className="count">{done.length}</span></button>}
    {expanded && done.map(chip)}
    {(open || hidden > 0) && <button type="button" className={activeHidden ? 'chip goal-chip goal-more active' : 'chip goal-chip goal-more'} aria-expanded={open} data-goal-more onClick={() => setOpen(!open)}>{open ? 'Fewer' : `+${hidden}`}</button>}
  </div>;
}

/**
 * Work (GY-3600, GY-4763, GY-5361): one dense filterable table of real tasks with Needs you pinned on top, a single
 * toolbar row (status chips, search, milestone filter) and compact single-line desktop rows (2-line cards on <=650px).
 * The groups are the board's (`GET /api/board`), never derived here; a task's goal is its own `goal` field. Historical
 * rows load when the list opens; `WorkList`, the table itself, is hook-free, so unit tests call it directly.
 */
export default function WorkPage(props: Dashboard) {
  const { work: openWork, counts: totals, query, observedAt, filter, api } = props;
  const [closed, setClosed] = useState<Work[]>([]), [closedError, setClosedError] = useState('');
  const [localGoal, setLocalGoal] = useState<string | null>(null);
  const goalFilter = props.setGoalFilter ? (props.goalFilter ?? null) : localGoal;
  const setGoalFilter = props.setGoalFilter ?? setLocalGoal;
  const work = [...openWork, ...closed.filter(w => !openWork.some(o => o.id === w.id))];
  const dayStart = new Date(Number.isNaN(observedAt) ? Date.now() : observedAt).setHours(0, 0, 0, 0);
  const after = query.trim() ? '' : `&after=${encodeURIComponent(new Date(dayStart).toISOString())}`;
  const closedPath = !totals || (filter && filter !== 'shipped-today' && !query.trim()) ? null : `work-snapshot?view=closed${after}`;
  useEffect(() => { if (closedPath === null) setClosed([]); }, [closedPath]);
  useReadOnMerge(api, closedPath, `${totals?.delivered}:${totals?.closed}`,
    (result: { work: Work[] }) => { setClosed(result.work); setClosedError(''); },
    () => setClosedError('Could not load shipped tasks. Reload to try again.'));
  return <WorkList {...props} work={work} goalFilter={goalFilter} setGoalFilter={setGoalFilter} closedError={closedError}/>;
}

export function WorkList({ work, counts: totals, board, status, query, setQuery, setSelected, setCreating, setView, observedAt, filter, setFilter, goalFilter = null, setGoalFilter = () => {}, api, closedError = '' }: Dashboard & { closedError?: string }) {
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  const release = releaseView(status);
  const byId = new Map(work.map(item => [item.id, item]));
  const today = new Date(now).setHours(0, 0, 0, 0);
  const delivered = work.filter(item => item.stage === 'done' && !isClosed(item) && !!(item.delivery?.mergedAt ?? item.observation?.mergedAt));
  // GY-3452: shipped means live: the live commit contains it (status `live`), else the release was observed serving it.
  const liveWaiting = typeof status?.live?.commit === 'string' && Array.isArray(status.live.waiting) ? new Set<string>(status.live.waiting) : null;
  // GY-5459: the board names each head a reverted dependency keeps out of the merge queue.
  const holds = relandHolds(board);
  const makeRow = (item: Work, group: Group, today: boolean, entry?: BoardItem): Row => {
    const live = group === 'shipped' && (liveWaiting ? !liveWaiting.has(item.key) : releasedAt(item, release) !== null);
    const { blocked, label, held } = workState(item, group, now, { live, queued: Boolean(entry?.queue), held: holds.get(item.id) });
    return { item, group, entry, today, state: label, blocked, held };
  };
  const rows: Row[] = [
    ...(board ? Object.values(board.groups).flat() : []).flatMap(entry => byId.has(entry.id) ? [makeRow(byId.get(entry.id)!, entry.group as Group, false, entry)] : []),
    ...delivered.sort((a, b) => mergedAt(b) - mergedAt(a)).map(item => makeRow(item, 'shipped', mergedAt(item) >= today)),
  ];
  const counts = Object.fromEntries(workFilters.map(name => [name, rows.filter(row => inFilter[name](row)).length])) as Record<WorkFilter, number>;
  if (totals) counts['shipped-today'] = totals.mergedToday;
  const needle = query.trim().toLowerCase().replace(/^#/, '');
  const pr = (item: Work) => item.candidate?.pr ?? item.submission?.pr;
  // GY-4955: a commit matches by its first four or more characters: the head under test, the observed merge or the recorded delivery.
  const commits = (item: Work) => [item.candidate?.sha, item.observation?.mergeSha, item.delivery?.mergeSha].flatMap(sha => typeof sha === 'string' ? [sha.toLowerCase()] : []);
  const shown = needle
    ? rows.filter(({ item }) => `${item.key} ${item.title} ${item.goal ? goalName(item.goal) : ''}`.toLowerCase().includes(needle) || String(pr(item) ?? '') === needle || (/^[0-9a-f]{4,40}$/.test(needle) && commits(item).some(sha => sha.startsWith(needle))))
    : rows.filter(row => filter ? inFilter[filter](row) : row.group !== 'shipped' || row.today);
  const goalsOf = (list: Row[]) => [...new Set(list.flatMap(({ item }) => item.goal ? [goalName(item.goal)] : []))].sort((a, b) => a.localeCompare(b));
  const goals = goalsOf(shown);

  // The header line: merges an hour over the last 6 hours and the median review-to-live time of the last day's releases; the filter chips carry the counts, shown once (GY-3987).
  const merges = (totals?.merged6h ?? delivered.filter(item => now - mergedAt(item) <= 6 * 3_600_000).length) / 6;
  const reviewToLive = totals ? totals.reviewToLive : median(delivered.flatMap(item => {
    const live = releasedAt(item, release), started = Date.parse(item.pipeline?.submittedAt ?? item.candidate?.createdAt ?? '');
    return live !== null && now - live <= 24 * 3_600_000 && Number.isFinite(started) && live >= started ? [live - started] : [];
  }));
  const header = `${merges.toFixed(1)} merges/hour (6h) · ${reviewToLive === null ? 'nothing live (24h)' : `${formatDuration(reviewToLive / 60000)} median review to live`}`;

  const needs = board?.groups['needs-you'] ?? [];
  // GY-3593: the caretaker's newest lines that need the owner, in one notice under the Needs you strip.
  const caretaker: string[] = status?.caretaker?.needsOwner ?? [];
  const ordered = [...shown].sort((a, b) => rowOrder(a) - rowOrder(b));
  const activeGoal = goalFilter && goals.includes(goalFilter) ? goalFilter : null;
  const visible = activeGoal ? ordered.filter(({ item }) => item.goal && goalName(item.goal) === activeGoal) : ordered;
  const progress = (goal: string) => { const all = work.filter(item => item.goal && goalName(item.goal) === goal && !isClosed(item)); return totals?.goals[goal] ?? { shipped: all.filter(item => item.stage === 'done').length, total: all.length }; };
  // GY-4763 AC-2: the merge writer opens no pull request, so an installation whose control plane has observed a
  // candidate itself has no PR column, whatever the rows on screen hold; pull-request items keep theirs.
  const showPr = !work.some(item => item.observation?.source === 'control-plane');
  // GY-5361: high-density single-line desktop table with visible sticky thead and tabular-nums; 2-line cards at <=650px.
  const table = (list: Row[]) => <table className={`sessions-table work-table${showPr ? '' : ' no-pr'}`}>
    <thead><tr><th scope="col">State</th><th scope="col">Task</th><th scope="col">Builder</th>{showPr && <th scope="col"><Term term="pull request" focusable={false}>PR</Term></th>}<th scope="col" className="col-age">Age</th></tr></thead>
    <tbody>{list.map(row => {
      const { item, group, entry, state, blocked, held: holdKey } = row;
      const since = group === 'shipped' ? mergedAt(item)
        : item.hold && item.heldAt && Number.isFinite(Date.parse(item.heldAt)) ? Date.parse(item.heldAt)
        : Date.parse(entry?.since ?? item.stageEnteredAt);
      // Moving and blocked rows carry their step's clock, marked overdue past the one threshold (GY-108) by colour and a CSS triangle, so Now stays the age alone; a head queued for its merge is never overdue for that wait.
      // A Lead's hold is a deliberate wait: its age is plain, never an overdue alert. GY-5459: so is a hold behind a reverted dependency.
      const held = timedGroups.has(group) && !holdKey && !(item.hold && !blocked) ? { ...stepHeld(item, now, null, release), ...(entry?.queue || state === 'Queued for testing' ? { overdue: false } : {}) } : null;
      const age = held ? <span className={held.overdue ? 'status-age overdue' : 'status-age'} title={held.label}>{held.text}</span> : minutes(since, now);
      // Without a PR column the revision is the change's commit, beside the Builder (GY-4949).
      const commit = !showPr && (item.candidate ? <CandidatePr repository={status?.repository} candidate={item.candidate} workKey={item.key} observation={item.observation as never}/>
        : item.delivery?.mergeSha ? <CandidateSha repository={status?.repository} sha={item.delivery.mergeSha} workKey={item.key}/> : 'No commit');
      return <tr key={item.id} onClick={() => setSelected(item.id)} data-row={item.key} data-stuck={blocked} data-held={holdKey} className={`task-row group-${group}${item.mergeLedger?.state === 'pushed' && item.candidate ? ' trial' : ''}`} data-stage={item.stage}>
        <td data-col="state">{holdKey ? <HoldReason itemKey={holdKey}/> : state}</td>
        <td data-col="task"><small className="row-top"><TaskKey itemKey={item.key}/> · {item.goal ? <span className="goal-tag" data-goal-tag={goalName(item.goal)} title={goalName(item.goal)}>{goalName(item.goal)}</span> : 'No milestone'}{item.horizon && item.horizon !== 'now' && <> · <span data-horizon={item.horizon} title="Not started until moved to now">{item.horizon === 'next' ? 'Next' : 'Later'}</span></>}</small>
          <a className="card-open" href={`#${item.key}`} title={item.title} aria-label={`${item.title} — open ${item.key}`} onClick={event => { event.preventDefault(); event.stopPropagation(); setSelected(item.id); }}>{item.title}</a></td>
        <td data-col="builder"><Builder item={item} now={now}/>{commit && <> · {commit}</>}</td>
        {showPr && <td data-col="pr">{item.candidate ? <CandidatePr repository={status?.repository} candidate={item.candidate} workKey={item.key} observation={item.observation as never}/> : item.delivery?.mergeSha ? <CandidateSha repository={status?.repository} sha={item.delivery.mergeSha} workKey={item.key}/> : '—'}</td>}
        <td data-col="now">{age}</td>
      </tr>; })}
    </tbody>
  </table>;

  const admin = status?.actor?.role === 'admin';
  const empty = work.length === 0 && !(totals?.delivered || totals?.closed)
    ? <EmptyState title="The yard is quiet. File a milestone and wake the crew." action={admin && <button type="button" onClick={() => setCreating(true)}>Create the first task</button>}>Create a task, say what must be true when it is done, and an agent will pick it up.</EmptyState>
    : <p className="muted">{needle ? 'No task matches.' : 'Nothing here right now; clear a filter to see other tasks.'}</p>;
  return <div className="work-console">
    <div className="page-heading"><div><h1>Work</h1><p className="page-fact" data-work-header>{board ? header : 'Reading the board…'}</p><BuildLine/></div>
      <div className="page-actions"><button type="button" className="compact-btn" disabled={!admin} title={admin ? undefined : 'Only the owner can create work'} onClick={() => setCreating(true)}>＋ New work item</button></div></div>
    <div className="work-toolbar">
      <div role="group" aria-label="Filter work" className="work-filters">{workFilters.map(name => <button type="button" key={name} className={filter === name ? 'chip active' : 'chip'} aria-pressed={filter === name} data-filter={name} onClick={() => setFilter(filter === name ? null : name)}>
        {filterLabel[name]} <span className="count">{counts[name]}</span>
      </button>)}<button type="button" className={filter ? 'chip' : 'chip active'} aria-pressed={!filter} data-filter="all" onClick={() => setFilter(null)}>All</button></div>
      <div className="search work-search"><input type="search" aria-label="Search work" placeholder="Search title, key or commit" value={query} onChange={event => setQuery(event.target.value)}/></div>
      <GoalChips goals={goals} progress={progress} activeGoal={activeGoal} onSelect={setGoalFilter}/>
    </div>
    {closedError && <p role="alert">{closedError}</p>}
    {visible.length > 0 ? <Paged key={`${filter}:${needle}:${activeGoal ?? ''}`} total={visible.length}>{limit => <section className="panel work-table-panel"><h2>{filter ? filterLabel[filter] : 'All tasks'}</h2>{table(visible.slice(0, limit))}</section>}</Paged> : empty}
    <Flow api={api}/>
    <button type="button" className="row work-link" data-human-requests onClick={() => setView('needs-you')}><span>Human requests</span><span>{needs.length ? `${needs.length} waiting` : 'Inbox and history'} ›</span></button>
    {caretaker.length > 0 && <ul className="caretaker-lines" aria-label="The caretaker needs you" data-caretaker>{caretaker.map(line => <li key={line}>{line}</li>)}</ul>}
  </div>;
}

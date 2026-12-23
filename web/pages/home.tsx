import './home.css';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { goalName } from '../../src/model/project-memory';
import { isClosed, type Work } from '../../src/model';
import type { Dashboard } from './dashboard';
import { PageHeader } from '../components/page-layout';
import { hostOwnerAddKind, itemHumanOnlyRows } from '../../src/model/human-request';
import { bottleneckOwner, humanOnlyRows } from '../components/overview-brief';
import { humanAsk } from '../../src/model/human-ask';
import { bottleneckLine, type Bottleneck } from '../../src/model/overview-bottleneck';
import { formatDuration } from '../../src/model/duration';
import { classify } from '../groups';
import { workState } from '../../src/model/work-state';
import { relandHolds } from '../../src/model/board';
import HomeBrief from '../components/home-brief';
import { HomeStatus } from '../components/home';
import { hasMergedWork } from '../../src/model/first-run';
import FirstRunPage from './first-run';
import { hostsNeedingUpdate, hostUpdateCommand } from '../components/caretaker';
import { machineName } from '../../src/model/machine-load';
import FirstTimeChecklist, { checklistShown } from '../components/home-checklist';
import { dashboardCounts } from '../../src/model/dashboard-snapshot';
import { releaseView, verifiedLive } from '../../src/model/release';
import type { FlowReport } from '../../src/server/flow';
import { plainDuration } from '../../src/pipeline-speed';
import { flowReport } from '../flow';
import { outcomeText, type OutcomeReading } from '../../src/outcome-limits';

// GY-5456: the strip reads the flow again each minute (a merge that lands shows without a reload), and again this soon after a read fails or answers a report a
// minute old, which is when the server starts its next computation.
const pollMs = 60_000, retryMs = 5_000, minuteSeconds = 60;
/** GY-5456: a report older than this shows its age. The server measures the flow each minute, so one three minutes old has been stuck, or its reads have failed. */
const oldReportSeconds = 180;
/** GY-5456: a report's age as the owner reads it: just now, 3 min ago, 2 h ago. */
const ago = (ageSeconds: number) => { const minutes = Math.floor(ageSeconds / 60); return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`; };
const states = ['Building', 'In review', 'Queued', 'Held', 'Awaiting release'] as const;
type State = typeof states[number];

/** GY-5661: the four outcome numbers of the last 24 hours beside their limits on one line, any past its limit marked. */
export function OutcomeLine({ readings }: { readings: readonly OutcomeReading[] }) {
  return <p className="overview-outcomes" data-outcomes>Last 24 h: {readings.map((reading, index) => <Fragment key={reading.name}>{index ? ' · ' : ''}<span data-outcome={reading.name} data-past={reading.past ? '' : undefined}>{outcomeText(reading)}</span></Fragment>)}</p>;
}

function OverviewItems({ items, renderItem }: { items: Work[]; renderItem: (item: Work) => ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return <><ul className="overview-items">{items.slice(0, expanded ? items.length : 5).map(renderItem)}</ul>
    {items.length > 5 && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${items.length - 5} more`}</button>}
  </>;
}

export default function HomePage(dashboard: Dashboard) {
  const { work, status, observedAt, api, setView, setFilter, setSelected } = dashboard;
  const [detail, setDetail] = useState<string | null>(() => checklistShown() && ((dashboard.counts?.delivered ?? 0) > 0 || hasMergedWork(work)) ? 'Guide' : null);
  const [closed, setClosed] = useState<Work[]>([]);
  const [failed, setFailed] = useState(false);
  // GY-5456: the flow report the strip shows, with when this page read it: the last one stands through a failed read, marked so it shows its age; before the first one the strip says the flow is not measured yet.
  const [flow, setFlow] = useState<{ report: FlowReport; readAt: number; failed: boolean } | null | 'loading'>('loading');
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  const age = (at: string) => formatDuration(Math.max(0, now - Date.parse(at)) / 60000);
  const unfinished = !(dashboard.counts?.delivered ?? 0) && !hasMergedWork(work);
  const humanRows = humanOnlyRows(work, status, now);
  const requests = itemHumanOnlyRows(humanRows);
  const ownerAdds = humanRows.filter(row => row.rule === hostOwnerAddKind);
  const outdated = hostsNeedingUpdate(status);
  const local = status?.hosts?.find((host: { local?: boolean }) => host.local)?.host;
  const coordinator = local ? machineName(local) : 'the main machine';
  const groups = classify(work, now).byGroup;
  const grouped = new Map(Object.entries(groups).flatMap(([group, items]) => items.map(item => [item.id, group] as const)));
  const queues = new Set(Object.values(dashboard.board?.groups ?? {}).flat().filter(item => item.queue).map(item => item.id));
  // GY-5459: a head a reverted dependency keeps out of the merge queue is held, as the Work page and the Map's line read it.
  const holds = relandHolds(dashboard.board);
  // GY-5434: an item at build that no Builder holds reads here what it waits for (the Work list keeps its fixed short statuses).
  const label = (item: Work) => {
    const state = workState(item, grouped.get(item.id) as Parameters<typeof workState>[1] ?? null, now, { queued: queues.has(item.id), held: holds.get(item.id) });
    return state.label === 'Waiting' || (state.label === 'Up next' && item.stage === 'build') ? { ...state, label: 'Waiting for a Builder' } : state;
  };
  const open = work.filter(item => item.stage !== 'done' && !isClosed(item));
  const waiting = Array.isArray(status?.live?.waiting) ? new Set<string>(status.live.waiting) : null;
  const release = releaseView(status);
  const counts = dashboard.counts ?? dashboardCounts(work, now, now, release);
  const waitingCount = waiting?.size ?? counts.awaitingRelease ?? counts.delivered;
  const awaitsRelease = (item: Work) => item.stage === 'done' && !isClosed(item) && (waiting ? waiting.has(item.key) : !verifiedLive(item, release.environment, release));
  const all = [...work, ...closed.filter(item => !work.some(w => w.id === item.id))];
  const lists: Record<State, Work[]> = { Building: [], 'In review': [], Queued: [], Held: [], 'Awaiting release': all.filter(awaitsRelease) };
  for (const item of open) {
    const state = label(item);
    if (state.blocked || item.hold || state.held) lists.Held.push(item);
    else if (state.label === 'Needs you') continue;
    else if (state.label === 'Building') lists.Building.push(item);
    else if (['In review', 'Waiting for review'].includes(state.label)) lists['In review'].push(item);
    else lists.Queued.push(item);
  }
  const goals = [...new Set(open.flatMap(item => item.goal ? [goalName(item.goal)] : []))].sort().map(goal => ({ goal, verifiedLive: 0, ...(counts.goals[goal] ?? { shipped: 0, total: 0 }) }));
  // GY-5123: the server computes the bottleneck once; the Lead is woken with the same one.
  const bottleneck = (status?.bottleneck ?? null) as Bottleneck | null;
  const owner = bottleneck ? bottleneckOwner(bottleneck) : '';

  useEffect(() => {
    if (detail !== 'Awaiting release') return;
    let active = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 13_000);
    setFailed(false);
    void api('work-snapshot?view=closed&unreleased=1', undefined, controller.signal)
      .then(result => { if (active) setClosed(result.work); }, () => { if (active) setFailed(true); })
      .finally(() => clearTimeout(timer));
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [detail, api]);
  useEffect(() => {
    if (!dashboard.connected) return;
    let active = true, again: ReturnType<typeof setTimeout> | undefined;
    // GY-5456: read again each minute, so a merge that lands shows without a reload. A failed read keeps the last report and is read again well inside a minute.
    const read = () => {
      const later = (ms: number) => { if (active) again = setTimeout(read, ms); };
      flowReport(api).then(value => {
        if (!active) return;
        setFlow({ report: value, readAt: Date.now(), failed: false });
        later(value.ageSeconds >= minuteSeconds ? retryMs : pollMs);
      }, () => {
        if (!active) return;
        setFlow(current => current && current !== 'loading' ? { ...current, failed: true } : null);
        later(retryMs);
      });
    };
    read();
    return () => { active = false; clearTimeout(again); };
  }, [api, dashboard.connected]);
  // GY-5303: goal velocity is Overview's headline: goal-linked, non-reactive merges in the last day, against the 7-day average.
  // GY-5355: live speed, every merge of the last 6 hours an hour, sits beside it from the same read.
  const held = flow === 'loading' ? null : flow, read = held?.report, speed = read?.['6h'], day = read?.['24h'], week = read?.['7d'];
  // GY-5456: the report's age now, from the age the server named when this page read it. It shows once a read fails or the report is three minutes old: the server measures it each minute.
  const ageSeconds = held ? held.report.ageSeconds + (Date.now() - held.readAt) / 1000 : 0;
  const aged = !!held && (held.failed || ageSeconds > oldReportSeconds);
  // Judged on the rounded change, so no arrow reads "0.0".
  const change = day && week ? Math.round((day.goalMergesPerDay - week.goalMergesPerDay) * 10) / 10 : 0;
  const trend = !!day?.goalMergesPerDay && !!week?.goalMergesPerDay, lead = day?.goalChainLeadMinutes ?? null;
  const needsClosed = detail === 'Awaiting release';
  const rows = detail?.startsWith('goal:') ? open.filter(item => item.goal && goalName(item.goal) === detail.slice(5)) : lists[detail as State];
  const itemRows = (items: Work[]) => <OverviewItems key={detail} items={items} renderItem={item => <li key={item.id}><button type="button" className="overview-row" onClick={() => setSelected(item.id)}><span>{item.title}</span><span>{label(item).label} · {age(item.stageEnteredAt)} ›</span></button></li>}/>;
  // GY-5362: the page's heading comes first, then the velocity strip.
  return <div className="overview-console">
    <PageHeader title="Overview" fact=""/>
    <div className="overview-hero">
    <button type="button" className="overview-velocity" data-velocity onClick={() => setView('milestones')}>
      {flow === 'loading' ? <span>Reading milestone merges…</span> : !held ? <span data-velocity-not-measured>Milestone merges not measured yet</span> : <>
        {speed && <span className="overview-velocity-figure" data-velocity-speed>
          <span className="overview-velocity-headline"><strong>{speed.mergesPerHour.toFixed(1)}</strong> merges/hr</span>
          <span>last 6 hours</span>
        </span>}
        {/* GY-5426: the milestone merges a day sit in the header pill alone; the strip keeps their trend and chain lead time. */}
        {(trend || lead !== null) && <span className="overview-velocity-figure" data-velocity-planned>
          {trend && <span data-velocity-trend>Milestone merges {change > 0 ? `↑ ${change.toFixed(1)} a day above` : change < 0 ? `↓ ${(-change).toFixed(1)} a day below` : '→ level with'} the 7-day average of {week!.goalMergesPerDay.toFixed(1)}</span>}
          {lead !== null && <span data-velocity-lead>Milestone chains take {plainDuration(lead)}</span>}
        </span>}
        {aged && <span data-velocity-age>as of {ago(ageSeconds)}</span>}
      </>}
    </button>
    {/* GY-5661: the four outcome numbers of the last 24 hours beside their limits on one line, any past its limit marked. */}
    {read?.outcomes && <OutcomeLine readings={read.outcomes}/>}
    </div>
    {bottleneck && <div role="alert"><button type="button" className="overview-alert overview-row" data-overview-alert onClick={() => setDetail('Recovery')}><span>{bottleneckLine(bottleneck, now)}</span><span>{owner} · {bottleneck.count} affected ›</span></button></div>}
    <section className="overview-stations" aria-label="Changes by state">{states.map(state => <button type="button" key={state} aria-pressed={detail === state} onClick={() => setDetail(state)}><strong>{state === 'Awaiting release' ? waitingCount : lists[state].length}</strong> {state}</button>)}</section>
    <div className="overview-columns">
    <section aria-label="Active milestones" className="overview-goals panel"><h2>Active milestones</h2>{goals.length ? goals.slice(0, 3).map(({ goal, shipped, total, verifiedLive }) => <button type="button" className="overview-row" key={goal} data-goal={goal} onClick={() => setDetail(`goal:${goal}`)}><span>{goal}<span className="track" aria-hidden="true"><b style={{ width: `${total ? shipped / total * 100 : 0}%` }}/></span></span><span>{shipped} of {total} merged · {verifiedLive} live-verified ›</span></button>) : <p className="muted">No active milestones; delegate a milestone to start.</p>}{goals.length > 0 && goals.every(goal => !goal.shipped) && <p className="overview-hint">No merges yet — progress appears here as changes land.</p>}{goals.length > 3 && <button type="button" className="text-button" onClick={() => setView('milestones')}>Open all milestones ({goals.length})</button>}</section>
    <section aria-label="Human decisions" className="overview-decisions panel">
      {requests.length ? <>{requests.slice(0, 3).map(row => <button key={row.request.id} type="button" className="overview-row" onClick={() => setSelected(row.id)}><span>{humanAsk(row.request)}</span><span>Decision · {formatDuration(row.waitedMs / 60000)} ›</span></button>)}<button type="button" className="text-button" onClick={() => setView('needs-you')}>Open all requests ({requests.length})</button></> : <button type="button" className="overview-row" onClick={() => setView('needs-you')}><span>Nothing needs your decision</span><span>0 open ›</span></button>}
    </section>
    </div>
    {/* GY-5362: the other views are one row of links, never a drawer; the chosen one shows beneath them. */}
    <div className="panel overview-more"><div className="overview-detail-links">
      {['Diagnostics', 'Activity', 'Work'].map(name => <button type="button" key={name} aria-pressed={detail === name} onClick={() => setDetail(name)}>{name === 'Diagnostics' ? 'Incidents and health' : name === 'Activity' ? 'Activity since last visit' : 'Work lists'}</button>)}
      {unfinished && <button type="button" aria-pressed={detail === 'Onboarding'} onClick={() => setDetail('Onboarding')}>Onboarding</button>}
      <button type="button" aria-pressed={detail === 'Guide'} onClick={() => setDetail('Guide')}>Manager guide</button>
      {(outdated.length > 0 || ownerAdds.length > 0) && <button type="button" aria-pressed={detail === 'Machines'} onClick={() => setDetail('Machines')}>Machine setup</button>}
    </div>
    <section className="overview-details" aria-label="Details" hidden={!detail}>{detail && <div className="overview-details-head"><h2>{detail.startsWith('goal:') ? detail.slice(5) : detail}</h2><button type="button" className="text-button" onClick={() => setDetail(null)}>Close</button></div>}
      {detail === 'Recovery' && bottleneck && <><dl className="facts"><dt>Recovery owner</dt><dd>{owner}</dd><dt>Affected work</dt><dd>{bottleneck.count}</dd>{bottleneck.item && <><dt>Change</dt><dd>{bottleneck.item.title}</dd></>}<dt>Next action</dt><dd data-bottleneck-next>{bottleneck.next}</dd></dl><div className="overview-actions"><button type="button" onClick={() => setView('lead')}>Open Lead</button><button type="button" onClick={() => setDetail(bottleneck.list)}>Open affected work</button></div></>}
      {/* GY-5725: the panel never sits on a loading line while its narrow read comes back 10-30 s late on a loaded control plane; it names the merges it is waiting for, then lists them. */}
      {rows && (needsClosed && failed ? <p role="status">Could not load work. Close Details and reopen to retry.</p> : rows.length ? itemRows(rows) : needsClosed && waitingCount > 0 ? <p className="muted" data-awaiting-release-read>{waitingCount} merged {waitingCount === 1 ? 'change is' : 'changes are'} not live yet.</p> : <p className="muted">No changes.</p>)}
      {/* GY-5434: why no Builder starts, the same account refusals lead status's Builders line names, once above the items waiting for one. */}
      {detail === 'Queued' && status?.buildersWait && lists.Queued.some(item => label(item).label === 'Waiting for a Builder') && <p className="muted" data-builders-wait>No new Builder can start: {status.buildersWait}</p>}
      {detail === 'Diagnostics' && <HomeStatus counts={dashboard.counts} work={work} status={status} now={now} flow={read} setView={setView} setSelected={setSelected}/>}
      {detail === 'Work' && <><div className="overview-actions"><button type="button" onClick={() => { setFilter('in-flight'); setView('work'); }}>View active work</button><button type="button" onClick={() => { setFilter('blocked'); setView('work'); }}>Open blocked work</button></div>{itemRows(open)}</>}
      {detail === 'Onboarding' && unfinished && <FirstRunPage {...dashboard}/>}
      {detail === 'Guide' && <FirstTimeChecklist force/>}
      <div hidden={detail !== 'Machines'}>{outdated.map(host => <p key={host} data-host-action={host}>{machineName(host)} · Takes no test work until a one-time update; updating it moves test work off {coordinator}. Run <code>{hostUpdateCommand(host)}</code> in a terminal.</p>)}{ownerAdds.map(row => <p key={row.work} data-host-owner-add={row.work}>{row.work} · <code>{row.request.needed}</code></p>)}</div>
      {/* Keep the visit recorder mounted on Overview entry, including while Details is closed. */}
      <div hidden={detail !== 'Activity'}><HomeBrief counts={dashboard.counts} work={work} status={status} now={now} api={api}/></div>
    </section></div>
  </div>;
}

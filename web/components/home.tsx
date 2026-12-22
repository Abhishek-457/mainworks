import type { Work } from '../../src/model';
import { incidentsFromStatus, statusLine, type Incident } from '../../src/model/incidents';
import type { DashboardCounts } from '../../src/model/dashboard-snapshot';
import { percent } from '../../src/flow-numbers';
import type { FlowReport } from '../../src/server/flow';

/**
 * Home (GY-3601, GY-4763) answers "is it OK": 4 scannable KPI tiles (Throughput, First-Pass Yield,
 * Release check, Fleet/Compute) and compact incident cards, without LOC vanity prose or full-width CTA bars.
 */
interface HomeStatusProps { counts?: DashboardCounts; work: Work[]; status: any; now: number; flow?: FlowReport | null; setView(view: string): void; setSelected(id: string): void }

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Compact incident cards with inline actions (never full-width CTA bars). */
function HomeIncidents({ incidents, setView, setSelected }: { incidents: Incident[]; setView(view: string): void; setSelected(id: string): void }) {
  if (!incidents.length) return null;
  const open = (action: NonNullable<Incident['action']>) => action.open === 'item' ? setSelected(action.item!) : setView(action.open);
  return <section className="incidents" aria-label="Incidents">
    {incidents.map((incident, n) => <article key={`${incident.kind}-${n}`} className="panel incident" data-incident={incident.kind}>
      <div className="incident-copy">
        <p className="incident-broke">{incident.broke}</p>
        {(incident.impact || incident.doing) && <p>{incident.impact && <><span className="muted">Impact</span> {incident.impact} </>}{incident.doing && <><span className="muted">Team</span> {incident.doing}</>}</p>}
      </div>
      {incident.action && <button type="button" className="incident-action" onClick={() => open(incident.action!)}>{incident.action.label}</button>}
    </article>)}
  </section>;
}

/** The 4 factory health KPI tiles and compact incident cards under them. */
export function HomeStatus({ work, counts, status, now, flow, setView, setSelected }: HomeStatusProps) {
  const incidents = incidentsFromStatus(status ?? {}, work, now);
  const line = statusLine(status ?? {}, work, incidents, now, counts);
  const day = flow?.['24h'] ?? null;
  const waitingLive = Array.isArray(status?.live?.waiting) ? status.live.waiting.length : 0;
  const releaseHeadline = status?.releaseCheck?.since ? 'Checking' : waitingLive > 0 ? `${waitingLive} waiting` : 'Clear';
  return <>
    <section className="home-kpis" data-status-line={line.state} aria-label="Factory health">
      <article className="panel kpi-tile" data-kpi="throughput">
        <div className="kpi-head"><span className="kpi-label">Throughput</span><strong className={`status-state state-${line.state.toLowerCase()}`}>{line.state}</strong></div>
        <div className="kpi-value">{line.mergesPerHour.toFixed(1)}{' '}</div>
        <div className="kpi-sub">merges an hour today</div>
      </article>
      <article className="panel kpi-tile" data-kpi="yield">
        <div className="kpi-head"><span className="kpi-label">First-pass yield</span></div>
        <div className="kpi-value">{day ? percent(day.firstPassYield) : '—'}</div>
        <div className="kpi-sub">{day ? `${day.attemptsPerHour.toFixed(1)} attempts an hour` : 'Last 24 hours'}</div>
      </article>
      <article className="panel kpi-tile" data-kpi="release">
        <div className="kpi-head"><span className="kpi-label">Release check</span></div>
        <div className="kpi-value">{releaseHeadline}</div>
        <div className="kpi-sub">{line.lastLive === null ? 'Nothing live yet; changes land here once deployed.' : `Last live ${line.lastLive} ago`}</div>
      </article>
      <article className="panel kpi-tile" data-kpi="fleet">
        <div className="kpi-head"><span className="kpi-label">Fleet / Compute</span></div>
        <div className="kpi-value">{line.builders.allowed === null ? plural(line.builders.working, 'Builder') : `${line.builders.working} of ${line.builders.allowed} Builders`} working</div>
        <div className="kpi-sub">{line.machines.configured ? `${line.machines.ready} of ${line.machines.configured} test machines ready` : 'Tests run on the main machine'}</div>
      </article>
    </section>
    {status?.setup?.pinnedCli && <p data-pinned-cli role="status" style={{ overflowWrap: 'anywhere' }}>{status.setup.pinnedCli}</p>}
    {status?.releaseCheck?.note && !incidents.some(incident => incident.kind === 'release-check') && <p className="muted" data-release-check-note>{status.releaseCheck.note}</p>}
    <HomeIncidents incidents={incidents} setView={setView} setSelected={setSelected}/>
  </>;
}


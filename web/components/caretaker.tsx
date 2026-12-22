import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Work } from '../../src/model';
import { resolveViewId, viewFor } from '../pages';
import type { Dashboard } from '../pages/dashboard';
import { masterOwes } from '../pages/master';

/** GY-3517: the compute machines the loop's latest probe reads away only because their host helper is too old for this release. */
export const hostsNeedingUpdate = (status?: Dashboard['status']): string[] =>
  Array.isArray(status?.hosts) ? status.hosts.filter((host: { away?: unknown; update?: unknown; host?: unknown }) => host?.away === true && host.update === true && typeof host.host === 'string').map((host: { host: string }) => host.host) : [];
/** GY-3834: the one command that updates a machine's helper, run in a terminal on the main machine. */
export const hostUpdateCommand = (host: string) => `mainworks host add YOU@${host.replace(/^.*@/, '').replace(/:\d+$/, '')}`;

/** GY-3598: one Caretaker fault, linking to the place where it is shown. */
export interface CaretakerFault { summary: string; view: string }

/**
 * GY-3598: what the Caretaker pill reports. Once GY-3593 reports `status.caretaker`, it reads that;
 * until then, it reads the faults the dashboard itself reported (GY-5269), master status attention and the stall alarm.
 */
export function caretakerSummary(status: Dashboard['status'], work: Work[], now: number): { faults: CaretakerFault[]; minutesAgo: number } {
  // GY-5423: before the first status answers nothing is known about the faults, so none is counted.
  if (!status) return { faults: [], minutesAgo: 0 };
  const reported = status?.caretaker as { faults?: { summary?: string; view?: string }[]; checkedAt?: string } | null | undefined;
  const checkedAtMs = typeof reported?.checkedAt === 'string' ? Date.parse(reported.checkedAt)
    : typeof status?.now === 'string' ? Date.parse(status.now) : now;
  const minutesAgo = Number.isFinite(checkedAtMs) ? Math.max(0, Math.floor((now - checkedAtMs) / 60_000)) : 0;
  if (reported && Array.isArray(reported.faults)) {
    return {
      faults: reported.faults.map(f => ({ summary: String(f.summary ?? 'Fault'), view: typeof f.view === 'string' ? f.view : 'lead' })),
      minutesAgo,
    };
  }
  // GY-5269: each fault the control plane stored for the dashboard, once per page and kind, as a link to the page that saw it.
  const faults: CaretakerFault[] = (Array.isArray(status?.dashboardFaults) ? status.dashboardFaults as { summary?: string; view?: string }[] : [])
    .map(f => ({ summary: String(f.summary ?? 'Fault'), view: resolveViewId(typeof f.view === 'string' ? f.view : 'lead') }));
  if (typeof status?.setup?.stallAlarm === 'string' && status.setup.stallAlarm.trim()) {
    faults.push({ summary: status.setup.stallAlarm, view: 'lead' });
  }
  if (typeof status?.setup?.checkoutTrust === 'string' && status.setup.checkoutTrust.trim()) {
    faults.push({ summary: status.setup.checkoutTrust, view: 'setup' });
  }
  if (typeof status?.setup?.stepFailure === 'string' && status.setup.stepFailure.trim()) {
    faults.push({ summary: status.setup.stepFailure, view: 'setup' });
  }
  if (typeof status?.setup?.fetchRefusal === 'string' && status.setup.fetchRefusal.trim()) {
    faults.push({ summary: status.setup.fetchRefusal, view: 'setup' });
  }
  if (typeof status?.setup?.workerGrowth === 'string' && status.setup.workerGrowth.trim()) {
    faults.push({ summary: status.setup.workerGrowth, view: 'needs-you' });
  }
  if (Array.isArray(status?.fleet?.attention)) {
    for (const line of status.fleet.attention) {
      if (typeof line === 'string' && line.trim()) faults.push({ summary: line, view: 'agents' });
    }
  }
  if (Array.isArray(status?.production?.incidents)) {
    for (const inc of status.production.incidents) {
      faults.push({ summary: typeof inc === 'string' ? inc : 'Production incident', view: 'environments' });
    }
  }
  if (Array.isArray(status?.starvedJobs)) {
    for (const job of status.starvedJobs) {
      faults.push({ summary: typeof job?.error === 'string' ? job.error : 'Starved job', view: 'lead' });
    }
  }
  if (hostsNeedingUpdate(status).length > 0) {
    faults.push({ summary: `Hosts need update: ${hostsNeedingUpdate(status).join(', ')}`, view: 'workers' });
  }
  for (const owed of masterOwes(work, now)) {
    faults.push({ summary: `${owed.key}: ${owed.blocker}`, view: 'lead' });
  }
  return { faults, minutesAgo };
}

/**
 * GY-5223: the faults the Caretaker count opens — five rows, the rest behind Show N more (GY-5030) —
 * each a link to the page that shows it; choosing one folds the list away.
 */
function CaretakerFaultList({ faults, open }: { faults: CaretakerFault[]; open: (target: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  return <>
    <ul aria-label="Caretaker faults">
      {faults.slice(0, expanded ? faults.length : 5).map((fault, index) => <li key={index}><a href={`#${fault.view}`} onClick={event => { event.preventDefault(); event.currentTarget.closest('details')!.open = false; open(fault.view); }}>{fault.summary} <span className="fault-place">· {viewFor(fault.view).label}</span></a></li>)}
    </ul>
    {faults.length > 5 && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${faults.length - 5} more`}</button>}
  </>;
}

/** GY-5436: a Mainworks fault the Caretaker asked the loop to file, and where it went, as `/api/status` lists it (src/server/routes/caretaker.ts). */
interface CaretakerFiling { faultKey: string; title: string; key: string | null; href: string | null; reason: string | null; at: string }

/** The faults the Caretaker filed in the last 24 h, newest first; none before the first. */
const filingsOf = (status: Dashboard['status']): CaretakerFiling[] => {
  const listed = status?.caretakerFilings as CaretakerFiling[] | null | undefined;
  return Array.isArray(listed) ? listed : [];
};

/** The heading and name of the list's first part: the faults the Caretaker filed to Mainworks in the last 24 h. */
const filingsHeading = 'Filed to Mainworks · 24 h';

/**
 * GY-5436: the list's first part, the faults the Caretaker filed to Mainworks in the last 24 h — each row the fault, the
 * Mainworks item it was filed as (opening that item, here or on Mainworks's install) and that it is not in this project's
 * backlog, or why it was not filed; five rows, the rest behind Show N more. With none, the part says so under its heading.
 */
function CaretakerFilings({ filings }: { filings: CaretakerFiling[] }) {
  const [expanded, setExpanded] = useState(false);
  const heading = <h3 className="caretaker-panel-heading">{filingsHeading}</h3>;
  // None was filed to Mainworks, which stays true over the faults open below: it never says there are no faults.
  if (!filings.length) return <>{heading}<p className="caretaker-panel-line">None filed to Mainworks in 24 h</p></>;
  const here = (filing: CaretakerFiling) => filing.href?.startsWith('#') ?? false;
  const place = (filing: CaretakerFiling) => filing.key
    ? <> <span className="filing-place">· filed{here(filing) ? '' : ' to Mainworks'} as <span className="mono">{filing.key}</span>{here(filing) ? '' : " · not in this project's backlog"}</span></>
    : <> <span className="filing-place">· {filing.reason ? 'not filed:' : 'filed, with no item key in the answer'}</span> {filing.reason}</>;
  return <>
    {heading}
    <ul className="caretaker-filings" aria-label={filingsHeading}>
      {filings.slice(0, expanded ? filings.length : 5).map(filing => <li key={filing.faultKey}>
        {filing.href?.startsWith('#')
          ? <a href={filing.href} onClick={event => { event.currentTarget.closest('details')!.open = false; }}>{filing.title}{place(filing)}</a>
          : filing.href
            ? <a href={filing.href} target="_blank" rel="noreferrer">{filing.title}{place(filing)}</a>
            : <span>{filing.title}{place(filing)}</span>}
      </li>)}
    </ul>
    {filings.length > 5 && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${filings.length - 5} more`}</button>}
  </>;
}

/** GY-5468: a tap anywhere outside the open fold closes it, so it never stays over the page. */
export function useCloseOutside(fold: RefObject<HTMLDetailsElement | null>) {
  useEffect(() => {
    const close = (event: PointerEvent) => { if (fold.current?.open && !fold.current.contains(event.target as Node)) fold.current.open = false; };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [fold]);
}

/**
 * GY-5223, GY-5436: the Caretaker count, the pill's link to its list — the faults the Caretaker filed to Mainworks in the last
 * 24 h, then the faults it counts, each a link to the page that shows it. GY-5423: before the first status it claims nothing.
 */
export function CaretakerFaults({ status, faults, minutesAgo, connected, open }: { status: Dashboard['status']; faults: CaretakerFault[]; minutesAgo: number; connected: boolean; open: (target: string) => void }) {
  const unread = !status, checking = unread && connected;
  const faultList = useRef<HTMLDetailsElement>(null);
  useCloseOutside(faultList);
  const faultWord = `${faults.length} ${faults.length === 1 ? 'fault' : 'faults'}`;
  // GY-5437: every width reads 'Caretaker: N faults · M min ago' on the pill's one line.
  const caretakerText = checking ? <><span className="caretaker-label">Caretaker: </span>checking…</> : <>
    {!connected && <>Reconnecting…{faults.length > 0 && ' · '}</>}
    {faults.length > 0 && <span className="caretaker-label">Caretaker: </span>}
    {faults.length > 0 ? faultWord : connected ? 'Caretaker ✓' : null}
    {connected && <>{faults.length > 0 ? ' · ' : ' '}{minutesAgo} min ago</>}
  </>;
  return <details className="caretaker-faults" ref={faultList}>
    <summary className="caretaker-count">{faults.length > 0 && <span className="caretaker-dot" aria-hidden="true"/>}{caretakerText}</summary>
    <div className="caretaker-faults-panel">
      {/* Before the first status is read the list says so, and nothing about the faults: no heading, no empty-state line. */}
      {unread
        ? <p className="caretaker-panel-line">Faults not read yet</p>
        : <>
          <CaretakerFilings filings={filingsOf(status)}/>
          {faults.length > 0 && <><h3 className="caretaker-panel-heading">Open here</h3><CaretakerFaultList faults={faults} open={open}/></>}
        </>}
    </div>
  </details>;
}

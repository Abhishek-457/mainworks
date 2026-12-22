import type { DashboardCounts } from '../../src/model/dashboard-snapshot';
import { COMMAND_NAME, PRODUCT_NAME } from '../../src/model/product';
import { useEffect, useRef, useState } from 'react';
import { glossary, type GlossaryTerm } from '../glossary';
import Term from './term';
import { firstViewOfSection, sections, viewFor, visibleViews, type Section, type View } from '../pages';
import type { Dashboard } from '../pages/dashboard';
import { mergedAt, shippedCounts } from '../groups';
import { workersView } from '../workers-view';
import type { Work } from '../../src/model';
import { OpenApp } from './where-it-runs';
import { formatAge, formatDuration } from '../../src/model/duration';
import type { FlowNumbers } from '../../src/flow-numbers';
import { readFlow } from '../flow';
import { masterOwes } from '../pages/master';
import { setTheme, useTheme } from '../theme';
import { CaretakerFaults, caretakerSummary, hostUpdateCommand, hostsNeedingUpdate, useCloseOutside } from './caretaker';

/** The commit as the release line shows it: the first 8 characters, the whole SHA in the title. */
const shortSha = (sha: string) => <span className="mono" title={sha}>{sha.slice(0, 8)}</span>;

/**
 * GY-3483: what is happening now — live agent sessions (the Workers page's open ones plus the
 * master's pane), the checks running (merge trials and a batch gate on main, as /api/status counts
 * them) and today's merges. GY-4762: it rides inside the top bar's one status pill, so it reads
 * compactly. Each number rides a data attribute for readers and tests.
 */
function ActivityStrip({ work, counts, observedAt, status, onWork }: { counts?: DashboardCounts; work: Work[]; observedAt: number; status?: Dashboard['status']; onWork: boolean }) {
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  const agents = workersView(work, new Date(now)).running.filter(row => !row.stale && row.roleKind !== 'master').length + (status?.setup?.panes?.master ? 1 : 0);
  // GY-5423: until the first status answers the checks running are unknown, so the strip leaves them out rather than read 0.
  const checks = !status ? null : typeof status.checksRunning === 'number' ? status.checksRunning : 0;
  const today = new Date(now).setHours(0, 0, 0, 0);
  const merged = counts?.mergedToday ?? work.filter(item => item.stage === 'done' && !!(item.delivery?.mergedAt ?? item.observation?.mergedAt) && mergedAt(item) >= today).length;
  const plural = (n: number, word: string) => <><span className="mono">{n}</span> {word}{n === 1 ? '' : 's'}</>;
  return <span className="activity-strip" aria-label="Activity" data-on-shift={agents} data-in-trial={checks ?? undefined} data-shipped-tonight={merged}>
    <span className="beacon" aria-hidden="true"/>{plural(agents, 'agent')}
    {checks !== null && <><span aria-hidden="true"> · </span>{plural(checks, 'check')}</>}
    {/* GY-3987: on Work the Shipped today chip carries today's merges, so the strip leaves them out there. */}
    {!onWork && <><span aria-hidden="true"> · </span><span className="mono">{merged}</span> merged</>}
  </span>;
}

type GoalPace = { day: Partial<Pick<FlowNumbers, 'goalMergesPerDay' | 'merges' | 'reactiveMerges'>> | null; at: number; failed: boolean } | 'loading' | 'failed';

/**
 * GY-5426: the pill's headline is goal velocity — milestone merges a day over the flow's last 24 hours — and the share of the
 * day's merges that were fixes, never the raw merge count. The Lead page's 'Fixes merged' line (GY-5596) adds the fixes' count by source; here both figures are worded short ('Milestones 3/day · 22% fixes')
 * so both fit the phone's row beside the whole fault status. A failed read keeps the last value with its age, which trims first. While the
 * first read is on its way there are no words: the pill shows the snapshot's figures in their place (MainTopBar).
 * GY-5661: on the Overview the fixes share is left out: its outcome line shows it beside its limit.
 */
export function goalPaceWords(pace: Exclude<GoalPace, 'loading'>, now: number, withShare = true): string {
  if (pace === 'failed') return 'Milestone merges unavailable';
  const merges = pace.day?.merges ?? 0, reactive = pace.day?.reactiveMerges ?? 0, perDay = Math.round(pace.day?.goalMergesPerDay ?? 0);
  const share = withShare && merges > 0 ? ` · ${Math.round(100 * reactive / merges)}% fixes` : '';
  const minutes = Math.max(0, Math.floor((now - pace.at) / 60_000));
  const age = pace.failed ? ` · ${minutes < 1 ? 'just now' : `${formatDuration(minutes)} ago`}` : '';
  return `${perDay ? `Milestones ${perDay}/day` : 'No milestone merges yet'}${share}${age}`;
}

const pacePollMs = 60_000, paceRetryMs = 5_000;
/**
 * GY-5426: reads /api/flow on mount, on every merge the snapshot counts, and again each minute; a failed read keeps the last value.
 * GY-5456: the server answers its stored report and computes none in the read. Until it has one it says so, which is neither a
 * value nor a failed read: the pill stands as it is — the snapshot's figures until the first report — and reads again well inside
 * a minute, as it does after a failure or a report a minute old.
 */
function useGoalPace(api: Dashboard['api'], counts?: DashboardCounts): GoalPace {
  const [pace, setPace] = useState<GoalPace>('loading');
  // GY-5576: a merge while a read is in flight reads once more after it lands, never beside it.
  const readNow = useRef(() => {});
  useEffect(() => {
    let active = true, busy = false, pending = false, again: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      if (busy) { pending = true; return; }
      busy = true; pending = false; clearTimeout(again);
      void readFlow(api).then(body => {
        if (!active) return;
        if (!body || 'measured' in body) { again = setTimeout(read, paceRetryMs); return; }
        const day = body['24h'], asOf = Date.parse(body.asOf);
        setPace({ day: day && typeof day === 'object' ? day : null, at: Number.isFinite(asOf) ? asOf : Date.now(), failed: false });
        again = setTimeout(read, body.ageSeconds >= 60 ? paceRetryMs : pacePollMs);
      }, () => {
        if (!active) return;
        setPace(current => typeof current === 'string' ? 'failed' : { ...current, failed: true });
        again = setTimeout(read, paceRetryMs);
      }).finally(() => { busy = false; if (active && pending) read(); });
    };
    readNow.current = read;
    read();
    return () => { active = false; clearTimeout(again); readNow.current = () => {}; };
  }, [api]);
  const merges = `${counts?.delivered}:${counts?.mergedToday}`, seen = useRef(merges);
  useEffect(() => { if (seen.current !== merges) { seen.current = merges; readNow.current(); } }, [merges]);
  return pace;
}

/**
 * Shipped and going live (GY-3452): the week's merges the live commit contains, and those it does
 * not carry yet. With no live commit known the release line already says so, and the strip stays out of the way.
 */
function ShippedStrip({ work, counts, observedAt, live }: { counts?: DashboardCounts; work: Work[]; observedAt: number; live?: { commit?: unknown; waiting?: unknown; weeklyWaiting?: number } | null }) {
  if (typeof live?.commit !== 'string') return null;
  const { shipped, waiting } = shippedCounts(work, live, Number.isNaN(observedAt) ? Date.now() : observedAt);
  const waitingCount = counts ? live.weeklyWaiting ?? waiting.length : waiting.length;
  const shippedCount = counts ? counts.mergedWeek - waitingCount : shipped.length;
  return <p className="shipped-strip" aria-label="Shipped" data-shipped={shippedCount} data-waiting={waitingCount}>
    <span className="mono">{shippedCount}</span> shipped this week · <span className="mono">{waitingCount}</span> going live
  </p>;
}

/** "· <n> changes not live yet", or nothing when the live commit carries every merge. */
const notLive = (pending: number | null) => pending ? <> · {pending} {pending === 1 ? 'change' : 'changes'} not live yet</> : null;

/**
 * GY-4762: the commit live right now, as the release line reads it — what the declared serve last
 * served, the managed deploy's tip, or what the production watch sees serving — or null when none is known.
 */
export function liveCommit(status?: Dashboard['status']): string | null {
  const text = (value: unknown) => typeof value === 'string' && value ? value : null;
  if (status?.serving?.serve && typeof status.serving.serve === 'object') return text(status.serving.commit);
  if (status?.deploy && typeof status.deploy === 'object') return status.deploy.configured === true ? text(status.deploy.tip) : null;
  return status?.production?.observedAt && !status.production.error ? text(status.production.serving) : null;
}

/**
 * The board's one release line (GY-1979), shown only when it says something (GY-3483): "Live:
 * <sha8>" with the changes on main the live commit does not carry yet. A declared node application
 * (GY-2976) reads what the serve pass last served, with its required cases' verdict (GY-2983) once
 * one is recorded, the last build failure and a link to the declared URL; a managed install
 * (GY-2964) reads the deploy record naming its repository; elsewhere the production watch's report
 * (src/production-watch.ts), with its open deployment incidents. With no deploy configured, or
 * nothing observing production, there is no line — Settings → Environments says so.
 */
export function ReleaseLine({ status }: { status?: Dashboard['status'] }) {
  // The declared serve's serving, read from master status's serving block over the API.
  const serving = status?.serving as { commit?: unknown; main?: unknown; pending?: unknown; serve?: { url?: unknown; failure?: { commit?: unknown; reason?: unknown } | null; check?: { verified?: unknown; case?: unknown; step?: unknown } | null } | null | undefined } | null | undefined;
  const declared = serving?.serve && typeof serving.serve === 'object' ? serving.serve : null;
  if (declared) {
    const commit = typeof serving!.commit === 'string' && serving!.commit ? serving!.commit : null;
    const main = typeof serving!.main === 'string' && serving!.main ? serving!.main : null;
    const pending = typeof serving!.pending === 'number' ? serving!.pending : null;
    const failureCommit = declared.failure && typeof declared.failure.commit === 'string' ? declared.failure.commit : null;
    const failure = failureCommit ? { commit: failureCommit, reason: typeof declared.failure?.reason === 'string' ? declared.failure.reason : '' } : null;
    const check = declared.check && typeof declared.check === 'object' ? declared.check : null;
    const url = typeof declared.url === 'string' && declared.url ? declared.url : null;
    let host = url ?? '';
    try { host = url ? new URL(url).host : ''; } catch { /* the declared text stands */ }
    return <p className="release-line" data-release-line={commit ? 'serving' : 'unserved'}>
      {commit
        ? <>Live: {shortSha(commit)}{notLive(pending)}
          {check && check.verified === true && <> · verified</>}
          {check && check.verified === false && typeof check.case === 'string' && <> · failing {check.case}{typeof check.step === 'string' && check.step ? <>: {check.step}</> : null}</>}</>
        : <>No serve yet{main && <> · main {shortSha(main)}</>}</>}
      {failure && <> · build of {shortSha(failure.commit)} failed: {failure.reason.slice(0, 140)}</>}
      {url && <> · <a href={url}>Served · {host}</a></>}
    </p>;
  }
  const deploy = status?.deploy as { configured?: unknown; tip?: unknown; pending?: unknown } | null | undefined;
  if (deploy && typeof deploy === 'object') {
    if (deploy.configured !== true || typeof deploy.tip !== 'string' || !deploy.tip) return null;
    return <p className="release-line" data-release-line="serving">Live: {shortSha(deploy.tip)}{notLive(typeof deploy.pending === 'number' ? deploy.pending : null)}</p>;
  }
  const watch = status?.production as { observedAt?: unknown; serving?: unknown; error?: unknown; incidents?: unknown } | null | undefined;
  if (!watch?.observedAt || typeof watch.serving !== 'string' || !watch.serving || watch.error) return null;
  const incidents = Array.isArray(watch.incidents) ? watch.incidents.length : 0;
  // GY-4823: the changes not live yet are the merges on main after the live commit, as /api/status's
  // `live` reads them from git (GY-3452) — none when the live commit is main. The watch's own pending
  // list is never the count: it keeps every merge production does not serve exactly.
  const live = status?.live as { commit?: unknown; waiting?: unknown } | null | undefined;
  const commit = typeof live?.commit === 'string' && live.commit ? live.commit : watch.serving;
  const pending = Array.isArray(live?.waiting) ? live.waiting.length : 0;
  return <p className="release-line" data-release-line="serving" data-healthy={incidents === 0} data-pending={pending}>
    Live: {shortSha(commit)}{notLive(pending)}
    {incidents > 0 && <> · <strong>unhealthy: {incidents} open deployment {incidents === 1 ? 'incident' : 'incidents'}</strong></>}
  </p>;
}

/**
 * GY-3399: the week's batch-gate reverts and gates removed — lessons the master turned into code,
 * whose item's delivery removed them — as /api/status's `thisWeek` reports them, each count
 * followed by links that open its items. One line, shown only while either count is above zero (GY-3483).
 */
function WeekLine({ status, work, open }: { status?: Dashboard['status']; work: Work[]; open?: (id: string) => void }) {
  const week = status?.thisWeek as { reverts?: unknown; revertedItems?: unknown; gatesRemoved?: unknown; gatesRemovedItems?: unknown } | null | undefined;
  if (!week || typeof week.reverts !== 'number' || typeof week.gatesRemoved !== 'number' || (!week.reverts && !week.gatesRemoved)) return null;
  const keys = (value: unknown) => Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : [];
  const links = (value: unknown) => keys(value).map(key => {
    const id = work.find(item => item.key === key)?.id;
    return <span key={key}> <a className="mono" href={`#${key}`} onClick={event => { if (id && open) { event.preventDefault(); open(id); } }}>{key}</a></span>;
  });
  return <p className="week-line" data-reverts={week.reverts} data-gates-removed={week.gatesRemoved}>
    This week: <span className="mono">{week.reverts}</span> {week.reverts === 1 ? 'revert' : 'reverts'}{links(week.revertedItems)}
    <span aria-hidden="true"> · </span><span className="mono">{week.gatesRemoved}</span> {week.gatesRemoved === 1 ? 'gate' : 'gates'} removed{links(week.gatesRemovedItems)}
  </p>;
}

/** GY-3517: one line while any compute machine needs its helper updated, naming them and the one command; gone once the next probe reads them ready. */
function HostUpdateLine({ status }: { status?: Dashboard['status'] }) {
  const names = hostsNeedingUpdate(status);
  if (!names.length) return null;
  return <p className="host-update-line" role="status" data-host-update={names.join(' ')}>
    <strong>Compute machines need an update: {names.join(', ')}</strong> · in a terminal here, run {names.map((name, index) => <span key={name}>{index ? ', ' : ''}<span className="mono">{hostUpdateCommand(name)}</span></span>)}
  </p>;
}

/** The glossary entry a tab's label names, by the label itself or by its singular. */
const meaning = (label: string): GlossaryTerm | null => {
  const key = label.toLowerCase(), singular = key.replace(/s$/, '');
  return key in glossary ? key as GlossaryTerm : singular in glossary ? singular as GlossaryTerm : null;
};

/** Where Pause team keeps each role's concurrency so Resume team brings it back. */
const pausedConcurrencyKey = 'mainworks.pausedConcurrency';

/** The worker and reviewer roles Pause team stops, and whether every one of them is paused now. */
export function teamPause(status: Dashboard['status']) {
  const roles: { role: string; accounts: string[]; concurrency: number }[] = Array.isArray(status?.fleet?.roles) ? status.fleet.roles : [];
  const managed = roles.filter(r => r.role === 'worker' || r.role === 'reviewer');
  return { managed, paused: managed.length > 0 && managed.every(r => r.concurrency === 0) };
}

/** Pause team sets every worker and reviewer role to zero; Resume team restores each one (the header and Settings › More). */
export function PauseTeamButton({ status, api, refresh, sessionEpoch, setError }: Pick<Dashboard, 'status' | 'api' | 'refresh' | 'sessionEpoch' | 'setError'>) {
  const [pausing, setPausing] = useState(false);
  const { managed: managedRoles, paused: allPaused } = teamPause(status);
  // Only the owner can change the fleet, and only once it has worker or reviewer roles to pause.
  const cannotPause = status?.actor?.role !== 'admin' ? 'Only the owner can pause the team'
    : managedRoles.length === 0 ? 'No workers or reviewers to pause yet' : null;
  const togglePause = async () => {
    if (pausing || cannotPause) return;
    setPausing(true);
    try {
      // Resume restores each role's concurrency from before the pause, remembered in this browser.
      const remembered: Record<string, number> = JSON.parse(localStorage.getItem(pausedConcurrencyKey) ?? '{}');
      if (!allPaused) localStorage.setItem(pausedConcurrencyKey, JSON.stringify(Object.fromEntries(managedRoles.map(r => [r.role, r.concurrency]))));
      await api('agent-registry/apply', {
        roles: managedRoles.map(r => ({ name: r.role, accounts: r.accounts, concurrency: allPaused ? remembered[r.role] || 1 : 0 })),
        reason: allPaused ? 'Resumed team from top bar' : 'Paused team from top bar',
      });
      await refresh(sessionEpoch.current);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPausing(false);
    }
  };
  return <button type="button" className={allPaused ? 'pause-team-btn paused' : 'pause-team-btn'} disabled={pausing || !!cannotPause} title={cannotPause ?? undefined} onClick={() => void togglePause()}>
    {allPaused ? 'Resume team' : 'Pause team'}
  </button>;
}

/** Switch between Night Yard and Daylight (the account menu and Settings › More). */
export function ThemeButton() {
  const theme = useTheme();
  return <button type="button" className="text-button theme-button" aria-label={`Switch theme to ${theme === 'night' ? 'Daylight' : 'Night Yard'}`} title="Night Yard is the default look; Daylight is the light one" onClick={() => setTheme(theme === 'night' ? 'daylight' : 'night')}>{theme === 'night' ? '☀ Daylight' : '☾ Night Yard'}</button>;
}

/**
 * GY-5349: the one sign-in button (the account menu and Settings › More). A stored token signs out. A browser
 * the server left a viewer, holding no token, may sign in for more. A tokenless owner is signed in already, as
 * the owner, and has no session to end, so nothing is offered.
 */
export function SessionButton({ token, status, signOut }: Pick<Dashboard, 'token' | 'status' | 'signOut'>) {
  // GY-5423: the page may open before the status names the viewer, and nothing is offered until it does.
  const action = token ? 'Sign out' : !status || status.actor?.role === 'admin' ? null : 'Sign in';
  return action ? <button type="button" className="text-button" onClick={signOut}>{action}</button> : null;
}

/** GY-3598: the Mainworks product mark from the approved prototype, reading the active theme tokens. */
function MainworksMark() {
  return <svg className="brand-mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="30" height="30" fill="none" aria-hidden="true">
    <rect width="64" height="64" rx="14" fill="var(--surface)"/>
    <path d="M12 50V24L26 34V24L40 34V24L54 34V50Z" stroke="var(--up-next)" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round"/>
    <rect x="19" y="40" width="8" height="6" rx="1.5" fill="var(--blocked)"/>
    <rect x="31" y="40" width="8" height="6" rx="1.5" fill="var(--up-next)" opacity=".45"/>
    <rect x="43" y="40" width="5" height="6" rx="1.5" fill="var(--up-next)" opacity=".45"/>
  </svg>;
}

/** Open a destination: its first page this session may see, with the destination's own address. */
function goTo(dashboard: Dashboard, section: Section) {
  openView(dashboard, firstViewOfSection(dashboard, section).id);
}

/** Open one page by view id, an open work item closed: the first page of a destination opens under the address of that destination, any other page under its own. */
function openView(dashboard: Dashboard, view: string) {
  dashboard.setSelected(null);
  dashboard.setView(view);
  const hash = sections.find(section => firstViewOfSection(dashboard, section.id).id === view)?.id ?? view;
  if (typeof history !== 'undefined' && typeof location !== 'undefined') history.replaceState(null, '', `${location.pathname}${location.search}#${hash}`);
}

/** GY-5362: the destinations a phone's bottom bar leaves to the account menu, so the bar holds five. */
const phoneMenuPlaces: readonly Section[] = ['delivery', 'map'];

/**
 * GY-4953 + GY-4978: the seven destinations (Overview, Work, Goals, Delivery, Map, Lead, Settings),
 * the current one marked. CSS lays it out as a left sidebar on desktop and a fixed bottom bar under 575 px.
 */
export function MainNav(dashboard: Dashboard) {
  const now = Number.isNaN(dashboard.observedAt) ? Date.now() : dashboard.observedAt;
  const owesCount = masterOwes(dashboard.work, now).length;
  // An open work item lives under Work, whichever page it was opened from.
  const current: Section = dashboard.selected ? 'work' : viewFor(dashboard.view).section ?? 'work';
  return <nav className="main-nav" aria-label="Main">
    {sections.map(place => {
      const active = current === place.id;
      return <a key={place.id} href={`#${place.id}`} data-nav={place.id} className={`nav-link${active ? ' active' : ''}${phoneMenuPlaces.includes(place.id) ? ' nav-phone-menu' : ''}`} aria-current={active ? 'page' : undefined} onClick={event => { event.preventDefault(); goTo(dashboard, place.id); }}>
        {place.label}{place.id === 'lead' && owesCount > 0 && <> <span className="nav-badge">{owesCount}</span></>}
      </a>;
    })}
  </nav>;
}

/**
 * GY-3598, GY-4953: the one Mainworks header on every page — product mark and name, repository
 * pill, the Caretaker pill, Pause team, the command palette, Delegate goal and the account menu.
 */
export function MainTopBar(dashboard: Dashboard & { onPalette?: () => void }) {
  const { view, selected, status, work, observedAt, onPalette, signOut } = dashboard;
  const actor = status?.actor;
  const live = liveCommit(status);
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  // GY-5423: the page opens before the first status answers. Until it does nothing is known about the faults (GY-5436): the pill
  // counts none — not even the Lead's blocked items, which the board already lists — says it is checking, never ✓, and the list
  // it opens says the faults were not read yet.
  const unread = !status;
  const { faults, minutesAgo } = caretakerSummary(status, work, now);
  // GY-5657: the shell paints before its first read answers; only a page that has read once can have lost the connection.
  const online = dashboard.connected || !dashboard.lastUpdated;
  const checking = unread && online;
  // GY-5426: until /api/flow has a report — its first computation over a real ledger is slow — the pill keeps the snapshot's figures in the headline's place, never a Reading line.
  const pace = useGoalPace(dashboard.api, dashboard.counts), paceWords = pace === 'loading' ? null : goalPaceWords(pace, now, dashboard.view !== 'home' || !!dashboard.selected);

  const go = (section: Section) => goTo(dashboard, section);
  // The place in view, marked in the menu's places as MainNav marks its links.
  const current: Section = dashboard.selected ? 'work' : viewFor(dashboard.view).section ?? 'work';
  // GY-5468: a tap anywhere outside an open fold of the pill — goal velocity's (GY-5426), or the fault list (CaretakerFaults) — closes it, so it never stays over the page.
  const goalPace = useRef<HTMLDetailsElement>(null);
  useCloseOutside(goalPace);

  return <header className="main-top-bar top-bar">
    <a href="#overview" className="brand-link" onClick={event => { event.preventDefault(); go('overview'); }}>
      <MainworksMark/><span className="brand brand-name">{COMMAND_NAME}</span>
    </a>
    {status?.repository && <div className="repo-pill" title={live ? `Live: ${live}` : status.repository}>
      <p className="project-name" data-title><img className="project-emblem" src="/favicon.svg" alt=""/>{status.repository}</p>
      {live && <span className="repo-sha mono" data-live-sha={live}>{live.slice(0, 8)}</span>}
    </div>}
    <OpenApp status={status}/>
    {/* GY-5223: the Caretaker count is the pill's link: under faults it opens the list of the faults it counts, each a link to the page that shows it. */}
    {/* GY-5436: the same list opens with no fault too. It leads with the faults the Caretaker filed to Mainworks in the last 24 h and where each went, under its heading. */}
    <div key={view} className={checking ? 'caretaker-pill ok' : faults.length > 0 || !online ? 'caretaker-pill faults' : 'caretaker-pill ok'} data-caretaker-faults={unread ? undefined : faults.length} title={unread ? 'Waiting for the first health report' : [!online && 'Offline · retrying', faults[0]?.summary ?? 'Last health pass found no faults'].filter(Boolean).join(' · ')}>
      {/* GY-5426: the pill leads with goal velocity and the reactive share; agents, checks and today's merges open beneath it. Home's own strip carries those.
          Until /api/flow has a report — its first computation over a real ledger is slow — the snapshot's figures stand in the headline's place, never a Reading line. */}
      {paceWords === null
        ? (view !== 'home' || selected) && <><ActivityStrip counts={dashboard.counts} work={work} observedAt={observedAt} status={status} onWork={view === 'work' && !selected}/><span className="pill-sep" aria-hidden="true">·</span></>
        : <>
          {view !== 'home' || selected
            ? <details className="goal-pace" data-goal-pace ref={goalPace}>
              <summary className="goal-pace-line" title="Merges a day toward milestones · share of today's merges that were fixes">{paceWords}</summary>
              <div className="goal-pace-panel"><ActivityStrip counts={dashboard.counts} work={work} observedAt={observedAt} status={status} onWork={view === 'work' && !selected}/></div>
            </details>
            : <span className="goal-pace goal-pace-line" data-goal-pace>{paceWords}</span>}
          <span className="pill-sep" aria-hidden="true">·</span>
        </>}
      <CaretakerFaults status={status} faults={faults} minutesAgo={minutesAgo} connected={online} open={target => openView(dashboard, target)}/>
    </div>
    <PauseTeamButton {...dashboard}/>
    {onPalette && <button type="button" className="palette-button" title="Ctrl K / ⌘ K" aria-label="Command palette (Ctrl K)" onClick={onPalette}><kbd>⌘</kbd><kbd>K</kbd></button>}
    <button type="button" className="delegate-goal" aria-label="Delegate milestone" disabled={actor?.role !== 'admin'} title={actor?.role !== 'admin' ? 'Only the owner can delegate a milestone' : undefined} onClick={() => dashboard.setDelegating(true)}>＋ Delegate<span className="delegate-what"> milestone</span></button>
    <details className="account-menu">
      <summary aria-label="Account menu">☰</summary>
      <div className="account-menu-panel">
        {actor && <span className="signed-in" title="Signed in as">{[actor.displayName, roleName(actor.role)].filter(Boolean).join(' · ')}</span>}
        <ThemeButton/>
        <SessionButton token={dashboard.token} status={status} signOut={signOut}/>
        {/* GY-5362: on a phone the destinations the bottom bar leaves out, and the version line, sit here rather than over the page. */}
        <nav className="menu-places" aria-label="More places">{sections.filter(place => phoneMenuPlaces.includes(place.id)).map(place =>
          <a key={place.id} href={`#${place.id}`} aria-current={current === place.id ? 'page' : undefined} onClick={event => { event.preventDefault(); event.currentTarget.closest('details')!.open = false; go(place.id); }}>{place.label}</a>)}</nav>
        {status && <VersionLabel status={status}/>}
      </div>
    </details>
  </header>;
}

/** GY-3483: a role as the owner names it — Owner, Maintainer or Viewer. */
const roleName = (role: unknown) => role === 'admin' ? 'Owner' : role === 'reader' ? 'Viewer' : 'Maintainer';

/**
 * GY-3310, GY-5202: the version and serving commit each status poll reports, and when it was updated — the deploy time
 * status reports for this commit, else when this page saw the commit change. A change this page saw reads "just now", highlighted.
 */
function VersionLabel({ status }: { status: any }) {
  const commit: string | undefined = status.build?.commit ?? undefined;
  const now = Date.parse(status.now) || Date.now();
  const [seen, setSeen] = useState<{ commit?: string; at?: number }>({ commit });
  if (commit && commit !== seen.commit) setSeen({ commit, at: seen.commit ? now : undefined });
  const version: string | undefined = status.release?.version && !status.release.version.startsWith('unreleased') ? status.release.version : undefined;
  const parts = [version && `v${version}`, commit && commit.slice(0, 7)].filter(Boolean);
  if (!parts.length) return null;
  const deployed = status.serving?.commit === commit ? Date.parse(status.serving?.deployedAt ?? '') : NaN;
  const at = Number.isFinite(deployed) ? deployed : seen.commit === commit ? seen.at : undefined;
  const updated = at === undefined ? null : now - at < 60_000 ? 'Updated just now' : `Updated ${formatAge(at, now)} ago`;
  const fresh = seen.commit === commit && seen.at !== undefined && now - seen.at < 60_000;
  return <span className={fresh ? 'version-label fresh' : 'version-label'} title={[commit, at !== undefined && `Updated ${new Date(at).toLocaleString()}`].filter(Boolean).join('\n')}>
    <span>{PRODUCT_NAME} {parts.join(' · ')}</span>{updated && <>{' '}<span>· {updated}</span></>}
  </span>;
}

/**
 * GY-4762: the page's own header under the one top bar — the current place's sub-page tabs and,
 * on Work, the release line, shipped and going live, and this week's reverts. Nothing here repeats on every page.
 */
export default function PageHeader(dashboard: Dashboard) {
  const { view, setView, status, selected, work, observedAt } = dashboard;
  const section = viewFor(view).section;
  const pages = section ? visibleViews(dashboard).filter(page => page.section === section && !page.inlineOnly) : [];
  const onWork = view === 'work' && !selected;
  const tab = (page: View) => { const term = meaning(page.label); return <button key={page.id} type="button" className={page.id === view ? 'tab active' : 'tab'} aria-current={page.id === view ? 'page' : undefined} onClick={() => setView(page.id)}>{term ? <Term term={term} focusable={false}>{page.label}</Term> : page.label}</button>; };
  return <div className="page-header">
    {status && (view !== 'home' || selected) && <HostUpdateLine status={status}/>}
    {status && onWork && <ReleaseLine status={status}/>}
    {onWork && <ShippedStrip counts={dashboard.counts} work={work} observedAt={observedAt} live={status?.live}/>}
    {status && onWork && <WeekLine status={status} work={work} open={dashboard.setSelected}/>}
    {!selected && pages.length >= 2 && <nav className="tabs" aria-label="Pages in this section">{pages.map(tab)}</nav>}
  </div>;
}

import type { DashboardCounts } from '../src/model/dashboard-snapshot';
import { useCallback, useEffect, useState, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { type Work } from '../src/model';
import { isBoard, type Board } from './groups';
import './style.css';
import './components/top-bar.css';
import type { IntegrationJob } from '../src/coordination';
import type { Dashboard } from './pages/dashboard';
import { MainPage, allRouteIds, oldRouteRedirects, redirects, resolveViewId, route, workGoalFromUrl, workUrl } from './pages';
import type { WorkFilter } from './pages/work';
import PageHeader, { MainNav, MainTopBar } from './components/top-bar';
import { useFeatures } from './features';
import LoginPage, { HUMAN_SESSION_KEY, RECONNECTING, SESSION_ENDED, SIGN_IN_NEEDED, endedSession, pageTitle, readInstall, storedToken, wantsSignIn } from './pages/login';
import { useOpenedWork } from './pages/work-details';
import DelegateGoal from './pages/delegate-goal';
import CreateWork from './pages/create-work';
import { initialView } from './pages/setup';
import { requestedView } from '../src/model/setup-checklist';
const itemLink = (hash: string) => /^#([A-Z][A-Z0-9]*-[A-Z0-9]+)$/.exec(hash)?.[1] ?? null;
import { idempotencyKey } from './idempotency-key';
import { poll } from './poll';
import { useReadOnMerge } from './read-on-merge';
import { PRODUCT_NAME } from '../src/model/product';
import { ShippedToast, finishedGoal } from './fun';
import { applyTheme } from './theme';
import { faultPage, faultVersion } from './beacon';
import KeyboardNav from './keyboard';

applyTheme();

/**
 * The dashboard shell: session state, polling, the header and six-destination navigation generated from the view
 * registry, and the page it selects — or the open work item's page. Pages live under web/pages/.
 */
function App() {
  const [token, setToken] = useState(storedToken);
  const sessionEpoch = useRef(0);
  // Viewing on this machine needs no sign-in; the form shows once an action asks for it or the local read is refused.
  const [signingIn, setSigningIn] = useState(wantsSignIn);
  const [draftToken, setDraftToken] = useState('');
  const [work, setWork] = useState<Work[]>([]);
  // The last snapshot's cursor (GY-3231): a poll asks for what changed since it, and a delta answer
  // keeps the settled summaries it already holds, so a poll carries the open items, not the ledger.
  const snapshotCursor = useRef('');
  const [counts, setCounts] = useState<DashboardCounts>();
  // A mutation refresh supersedes background reads already in flight, including their errors.
  const refreshVersion = useRef(0);
  const keepSnapshot = (items: { work: Work[]; cursor?: string; delta?: boolean; counts?: DashboardCounts }) => {
    snapshotCursor.current = items.cursor ?? '';
    setCounts(items.counts);
    setWork(previous => {
      if (!items.delta) return items.work;
      const fresh = new Set(items.work.map(w => w.id)), number = (w: Work) => Number(w.key.split('-').pop());
      return [...items.work, ...previous.filter(w => (w.summary as unknown) === true && !fresh.has(w.id))].sort((a, b) => number(a) - number(b));
    });
  };
  const [status, setStatus] = useState<any>(null);
  // GY-5423: the first snapshot answered, so the page is open. /api/status is read beside it and fills the header in whenever it answers.
  const [opened, setOpened] = useState(false);
  // GY-5444, GY-5726: the page also opens once the status read accepts the token, so a slow or failed first snapshot
  // (the control plane starting, a loaded host) never holds a signed-in owner on the sign-in screen.
  // GY-5657: a tokenless first read that failed waits on its own status read.
  const [awaitingStatus, setAwaitingStatus] = useState(false);
  useEffect(() => { if (status) { setAwaitingStatus(false); setOpened(true); } }, [status]);
  const [board, setBoard] = useState<Board | null>(null), keepBoard = (value: unknown) => { if (isBoard(value)) setBoard(value); }; // GET /api/board (GY-200): the Work page's groups; the last one read stands through a failed read
  const [error, setError] = useState('');
  const [connected, setConnected] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  // GY-3600, GY-5361: the address names the page, Work status filter and milestone/goal filter; old Now and Shipped routes open Work filtered.
  const [view, setView] = useState(() => resolveViewId(initialView([...allRouteIds, ...Object.keys(redirects)])));
  const [filter, keepFilter] = useState<WorkFilter | null>(() => route(location.hash || '#work', location.search).filter);
  const [goalFilter, keepGoalFilter] = useState<string | null>(() => workGoalFromUrl(location.hash || '#work', location.search));
  const filterRef = useRef(filter); filterRef.current = filter;
  const goalFilterRef = useRef(goalFilter); goalFilterRef.current = goalFilter;
  const setFilter = useCallback((next: WorkFilter | null) => {
    filterRef.current = next;
    history.replaceState(null, '', workUrl(location.pathname, location.search, next, goalFilterRef.current));
    keepFilter(next);
  }, []);
  const setGoalFilter = useCallback((next: string | null) => {
    goalFilterRef.current = next;
    history.replaceState(null, '', workUrl(location.pathname, location.search, filterRef.current, next));
    keepGoalFilter(next);
  }, []);
  useEffect(() => { if (/^#(now|shipped)$/.test(location.hash)) setFilter(filter); }, []);
  const [selected, keepSelected] = useState<string | null>(null);
  const selectedRef = useRef(selected); selectedRef.current = selected;
  const workRef = useRef<Work[]>([]);
  const returnUrl = useRef<string | null>(null);
  const returnScroll = useRef(0);
  const setSelected = useCallback((next: string | null) => {
    if (next && !selectedRef.current) {
      returnScroll.current = typeof window !== 'undefined' ? window.scrollY : 0;
      returnUrl.current = typeof location !== 'undefined' ? `${location.pathname}${location.search}${location.hash}` : null;
      const found = workRef.current.find(w => w.id === next);
      if (found && typeof history !== 'undefined' && typeof location !== 'undefined' && location.hash !== `#${found.key}`) {
        history.pushState({ fromWork: true }, '', `${location.pathname}${location.search}#${found.key}`);
      }
    } else if (!next && selectedRef.current) {
      if (returnUrl.current && typeof history !== 'undefined' && typeof location !== 'undefined' && itemLink(location.hash)) {
        history.replaceState(null, '', returnUrl.current);
      }
    }
    keepSelected(next);
  }, []);
  const [events, setEvents] = useState<any[]>([]);
  // The New work item dialog is open while this holds the goal its item files under ('' for none); GY-5393.
  const [creation, setCreation] = useState<string | null>(null);
  const [delegating, setDelegating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [observedAt, setObservedAt] = useState(Number.NaN);
  const [jobs, setJobs] = useState<IntegrationJob[]>([]);
  const [editingRequirements, setEditingRequirements] = useState(false);
  const [query, setQuery] = useState('');
  const [palette, setPalette] = useState(false);
  // Keep api stable per token so page load effects (Fleet, Slack, Setup) do not restart and discard in-flight reads on every 5 s poll (GY-4482).
  const api = useCallback(async (path: string, data?: unknown, signal?: AbortSignal, etags?: Map<string, string>) => {
    const etag = etags?.get(path);
    const response = await fetch(`/api/${path}`, { method: data === undefined ? 'GET' : 'POST', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(etag ? { 'If-None-Match': etag } : {}), 'X-Mainworks-View': 'dashboard', 'X-Mainworks-Day-Start': String(new Date().setHours(0, 0, 0, 0)), 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey() }, body: data === undefined ? undefined : JSON.stringify(data), signal });
    if (response.status === 304) return null;
    const body = await response.json(); if (response.ok && etags && response.headers.get('ETag')) etags.set(path, response.headers.get('ETag')!); if (!response.ok) throw Object.assign(new Error(!token && response.status === 401 ? SIGN_IN_NEEDED : body.error + (body.issues ? `: ${body.issues.map((i: any) => i.message).join(', ')}` : '')), { status: response.status }); return body;
  }, [token]);
  async function signOut() {
    if (token.startsWith('gyh_')) {
      try {
        const response = await fetch('/api/sign-out', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
        if (!response.ok && response.status !== 401) throw new Error('Unable to sign out. Please retry.');
      } catch { setError('Unable to sign out. Check your connection and retry.'); return; }
    }
    forget();
  }
  /** Drop this browser's stored session and return to the sign-in page, without asking the server. An open item closes first,
   * so its address returns to the page it was opened from and signing back in lands there (GY-5702). */
  function forget() {
    sessionEpoch.current++; snapshotCursor.current = ''; setSigningIn(true); setBusy(false); sessionStorage.removeItem(HUMAN_SESSION_KEY); localStorage.removeItem(HUMAN_SESSION_KEY); setToken(''); setDraftToken(''); setStatus(null); setOpened(false); setAwaitingStatus(false); setBoard(null); setCounts(undefined); setWork([]); setJobs([]); setSelected(null); setView(route(location.hash, location.search).view ?? 'map'); keepGoalFilter(null); setEditingRequirements(false); setObservedAt(Number.NaN); setEvents([]); setCreation(null); setDelegating(false); setConnected(false); setLastUpdated(null); setError('');
  }
  /**
   * The dashboard's first read: the open snapshot and the board together, whose answer opens the page (GY-5423).
   * GY-5444, GY-5726: the status read accepting the token opens the page too; a snapshot that fails (503 while the control
   * plane starts after a deploy) is left to the poll, and a slow one lands when it answers.
   */
  async function firstLoad(signal: AbortSignal) {
    const epoch = sessionEpoch.current, headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-Mainworks-View': 'dashboard', 'X-Mainworks-Day-Start': String(new Date().setHours(0, 0, 0, 0)) };
    const [response, served] = await Promise.all([
      fetch('/api/work-snapshot', { headers, signal }),
      fetch('/api/board', { headers, signal }).then(r => r.ok ? r.json() : null, () => null),
    ]);
    // GY-5423: the same verdict as the sign-in page's status read (web/pages/login.tsx), whichever answers first.
    if (await endedSession(response) || (!token && response.status === 401)) throw Object.assign(new Error(SESSION_ENDED), { unauthorized: true });
    if (!response.ok) { if (epoch === sessionEpoch.current) setAwaitingStatus(true); return; }
    const items = await response.json(); if (signal.aborted || epoch !== sessionEpoch.current) throw new Error('Superseded');
    keepSnapshot(items); keepBoard(served); setJobs(items.jobs ?? []); setObservedAt(Date.parse(items.now)); setOpened(true); setConnected(true); setLastUpdated(new Date().toLocaleTimeString()); setError('');
  }
  async function refresh(epoch: number) { const version = ++refreshVersion.current; const [items, system, served] = await Promise.all([api('work-snapshot'), api('status'), api('board').catch(() => null)]); if (epoch !== sessionEpoch.current || version !== refreshVersion.current) return; keepSnapshot(items); keepBoard(served); setJobs(items.jobs ?? []); setObservedAt(Date.parse(items.now)); setStatus(system); setConnected(true); setLastUpdated(new Date().toLocaleTimeString()); setError(''); }
  // GY-5657: a browser holding no token has nothing to verify, so the shell renders at once and its first read runs beside it.
  useEffect(() => {
    if (token || signingIn || opened) return;
    const controller = new AbortController();
    void firstLoad(controller.signal).catch((error: any) => {
      if (controller.signal.aborted) return;
      if (error?.unauthorized) { setSigningIn(true); return; }
      setAwaitingStatus(true);
    });
    return () => controller.abort();
  }, [token, signingIn, opened]);
  // GY-5657: a tokenless first read that failed (the control plane starting after a deploy, or the network)
  // has nothing else reading /api/status, so the page could never open; read it here, retrying until it answers.
  useEffect(() => {
    if (token || !awaitingStatus) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined, active = true;
    const read = async () => {
      try {
        const response = await fetch('/api/status', { headers: { 'X-Mainworks-View': 'dashboard' }, signal: controller.signal });
        if (await endedSession(response)) { forget(); setError(SESSION_ENDED); return; }
        if (response.status === 401) { setAwaitingStatus(false); setSigningIn(true); return; }
        if (!response.ok) throw new Error(RECONNECTING);
        setStatus(await response.json());
      } catch { if (active) timer = setTimeout(read, 5000); }
    };
    void read();
    return () => { active = false; controller.abort(); clearTimeout(timer); };
  }, [token, awaitingStatus]);
  // The sign-in page verifies the token first (web/pages/login.tsx); polling starts once the page is open.
  const live = opened;
  useEffect(() => {
    if (!live) return;
    const controller = new AbortController(); const epoch = sessionEpoch.current; let active = true;
    const load = async () => {
      const version = refreshVersion.current;
      try {
        const read = async (path: string) => {
          const response = await fetch(`/api/${path}`, { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-Mainworks-View': 'dashboard', 'X-Mainworks-Day-Start': String(new Date().setHours(0, 0, 0, 0)) }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
          // GY-4072: only the server saying the session ended drops it; a refusal shows its reason, anything else reconnects.
          if (await endedSession(response)) throw Object.assign(new Error(SESSION_ENDED), { unauthorized: true });
          // GY-5349: a browser holding no token that the server now refuses (requireBrowserToken turned on) is asked to sign in.
          if (!token && response.status === 401) throw Object.assign(new Error(SIGN_IN_NEEDED), { unauthorized: true });
          if (response.status === 403) throw Object.assign(new Error('refused'), { refusal: (await response.json().catch(() => null))?.error });
          if (!response.ok) throw new Error(RECONNECTING);
          return response.json();
        };
        const [items, system, served] = await Promise.all([read(snapshotCursor.current ? `work-snapshot?since=${encodeURIComponent(snapshotCursor.current)}` : 'work-snapshot'), read('status'), read('board').catch(() => null)]);
        if (active && epoch === sessionEpoch.current && version === refreshVersion.current) { keepSnapshot(items); keepBoard(served); setJobs(items.jobs ?? []); setObservedAt(Date.parse(items.now)); setStatus(system); setConnected(true); setLastUpdated(new Date().toLocaleTimeString()); setError(''); }
      } catch (e: any) {
        if (!active || epoch !== sessionEpoch.current || version !== refreshVersion.current) return;
        if (e.unauthorized) { forget(); setError(e.message); }
        else { setConnected(false); setError(e.refusal ?? RECONNECTING); }
      }
    };
    // A hidden tab's timers are throttled to once a minute, so returning to the tab reads at once.
    const polling = poll(load, 5000), visible = () => { if (document.visibilityState === 'visible') polling.now(); };
    document.addEventListener('visibilitychange', visible);
    return () => { active = false; controller.abort(); polling.stop(); document.removeEventListener('visibilitychange', visible); };
  }, [token, live]);
  // The browser tab names the project it serves (GY-3306): gh · OWNER/REPO from the same status
  // reply the header's project name renders, so an operator's tabs tell installs apart. Mainworks
  // stands until that identity arrives — and returns on sign-out — so a tab is never untitled,
  // undefined, or a stale other project's name.
  // GY-4072: before sign-in the install still names itself, so a password manager keeps one entry per install.
  const [install, setInstall] = useState<string | null>(null);
  useEffect(() => { void readInstall().then(setInstall); }, []);
  const project = typeof status?.repository === 'string' && status.repository ? status.repository : install;
  useEffect(() => { document.title = pageTitle(project); }, [project]);
  // GY-5269: the page reports its own faults (web/beacon.ts) from the page it shows and the commit it runs.
  useEffect(() => { faultPage(selected ? 'item' : view); }, [view, selected]);
  useEffect(() => { faultVersion(status?.build?.commit); }, [status?.build?.commit]);
  const prevSelected = useRef<string | null>(null);
  useEffect(() => {
    setEvents([]); setEditingRequirements(false);
    if (selected) window.scrollTo?.(0, 0);
    else if (prevSelected.current) {
      const y = returnScroll.current;
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => window.scrollTo?.(0, y));
      else window.scrollTo?.(0, y);
    }
    prevSelected.current = selected;
  }, [selected, token]);
  // GY-5243: every page opens from its top, however far down the last one was scrolled, so the side menu starts at the top bar.
  useEffect(() => { returnScroll.current = 0; window.scrollTo?.(0, 0); }, [view]);
  // A read answered while the same item is still open is kept even when a work poll re-ran the effect meanwhile, so a later failed read never leaves history empty.
  useEffect(() => { const epoch = sessionEpoch.current, current = () => selectedRef.current === selected && epoch === sessionEpoch.current; if (selected) void api(`events?work=${selected}&payload=details`).then((rows: any[]) => { if (current()) setEvents(rows.map(row => 'details' in row ? (({ details, ...rest }) => ({ ...rest, payload: { details } }))(row) : row)); }).catch(e => { if (current()) setError(e.message); }); }, [selected, work]);
  // Read newly delivered rows only after the open snapshot reports a delivery during this visit (GY-5576: never beside a read in flight).
  const [visit, setVisit] = useState<{ at: string; delivered?: number } | null>(null), [recentDeliveries, setRecentDeliveries] = useState<Work[]>([]);
  useEffect(() => {
    if (!counts) { setVisit(null); setRecentDeliveries([]); }
    else if (!visit) setVisit({ at: new Date(observedAt).toISOString(), delivered: counts.delivered });
  }, [!counts, visit]);
  useReadOnMerge(api, visit && counts && counts.delivered !== visit.delivered ? `work-snapshot?view=closed&after=${encodeURIComponent(visit.at)}` : null, `${counts?.delivered}`,
    (result: { work: Work[] }) => setRecentDeliveries(result.work), () => {});
  // GY-3268: an item that goes live while the page is open gets a toast naming its builder, and confetti;
  // GY-3601: live means merged and carried by the live commit, when one is known.
  const merged = useRef<Map<string, boolean> | null>(null);
  const celebratedGoals = useRef<Set<string>>(new Set());
  const [shipped, setShipped] = useState<{ item: Work; goal: string | null } | null>(null);
  useEffect(() => {
    const visible = [...work, ...recentDeliveries.filter(w => !work.some(o => o.id === w.id))];
    // GY-5423: the page may open before the status says what is live, so the first reading waits for it.
    if (!status || !visible.length) return;
    const waiting = typeof status?.live?.commit === 'string' && Array.isArray(status.live.waiting) ? new Set<string>(status.live.waiting) : new Set<string>();
    const isLive = (w: Work) => w.stage === 'done' && !!(w.delivery?.mergedAt ?? w.observation?.mergedAt) && !waiting.has(w.key);
    const fresh = merged.current ? visible.filter(w => isLive(w) && merged.current!.get(w.id) === false) : [];
    merged.current = new Map([...(merged.current ?? []), ...visible.map(w => [w.id, isLive(w)] as const)]);
    if (!fresh.length) return;
    const last = fresh.at(-1)!;
    const goal = finishedGoal(last, visible, isLive);
    const celebrate = goal && !celebratedGoals.current.has(goal) ? goal : null;
    if (celebrate) celebratedGoals.current.add(celebrate);
    setShipped({ item: last, goal: celebrate });
  }, [work, recentDeliveries, status]);
  useEffect(() => { if (!shipped) return; const timer = setTimeout(() => setShipped(null), 8000); return () => clearTimeout(timer); }, [shipped]);
  // Every page has an address (GY-3322, GY-3598): following a link to #costs opens Costs under Settings,
  // and old routes like #master redirect to their new place (#lead).
  useEffect(() => {
    const follow = () => {
      const page = requestedView(location.hash, [...allRouteIds, ...Object.keys(redirects)]).view;
      if (page) {
        const target = resolveViewId(page);
        if (oldRouteRedirects[page] && page !== 'settings') {
          history.replaceState(null, '', `${location.pathname}${location.search}#${target}${location.hash.startsWith(`#${page}/`) ? location.hash.slice(1 + page.length) : ''}`);
        }
        keepSelected(null);
        setView(target);
        if (target === 'work') {
          const nextFilter = route(location.hash, location.search).filter ?? (redirects[page] ?? null);
          const nextGoal = workGoalFromUrl(location.hash, location.search);
          filterRef.current = nextFilter;
          goalFilterRef.current = nextGoal;
          keepFilter(nextFilter);
          keepGoalFilter(nextGoal);
          if (redirects[page]) history.replaceState(null, '', workUrl(location.pathname, location.search, nextFilter, nextGoal));
        }
      }
    };
    addEventListener('hashchange', follow);
    // GY-4813: an address change that landed before this listener (a script or a fast click) still opens its page.
    const missed = requestedView(location.hash, [...allRouteIds, ...Object.keys(redirects)]).view;
    if (missed && resolveViewId(missed) !== view) follow();
    return () => removeEventListener('hashchange', follow);
  }, []);
  // GY-3415: #GY-N is an item's address, so the link the master hands an owner opens that item with its Answer.
  const [linked, setLinked] = useState(() => itemLink(location.hash));
  useEffect(() => { const follow = () => setLinked(itemLink(location.hash)); addEventListener('hashchange', follow); return () => removeEventListener('hashchange', follow); }, []);
  useEffect(() => {
    if (!linked || !opened) return;
    const found = work.find(w => w.key === linked);
    if (found) { setSelected(found.id); setLinked(null); return; }
    let active = true;
    void api(`work/${encodeURIComponent(linked)}`).then(item => { if (active) { setSelected(item.id); setLinked(null); } }, error => { if (active) { setError(error.message); setLinked(null); } });
    return () => { active = false; };
  }, [work, linked, opened, api]);
  const [historical, setHistorical] = useState<Work[]>([]);
  // GY-5616: Workers lists the sessions of the last day, so it reads two days of done items by date, never the whole ledger (the hour keeps the read steady between renders).
  const workersSince = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - 2 * 86_400_000).toISOString();
  const historyRead = selected ? 'work-snapshot?view=details' : `work-snapshot?view=closed${view === 'workers' ? `&sessions=recent&after=${encodeURIComponent(workersSince)}` : ''}`;
  // GY-5348: Goals reads its list from the snapshot's per-goal counts and an opened goal's own items, never every done item.
  const needsHistory = Boolean(counts && (selected || palette || ['workers', 'releases', 'needs-you', 'lead'].includes(view)));
  const historyInFlight = useRef<string | null>(null);
  const historyReread = useRef(false);
  const historyRun = useRef(0);
  const [historyTick, setHistoryTick] = useState(0);
  useEffect(() => () => { historyRun.current++; historyInFlight.current = null; historyReread.current = false; }, []);
  useEffect(() => {
    if (!connected) return;
    if (!needsHistory) {
      historyRun.current++;
      historyInFlight.current = null;
      historyReread.current = false;
      setHistorical([]);
      return;
    }
    if (historyInFlight.current === historyRead) {
      historyReread.current = true;
      return;
    }
    const run = ++historyRun.current;
    const epoch = sessionEpoch.current;
    const target = historyRead;
    const loadSelected = Boolean(selected);
    historyInFlight.current = target;
    historyReread.current = false;
    const loadHistory = async () => {
      // GY-5616: a read by date (after=) is one answer, however long the ledger grows; only the whole history is walked page by page.
      if (loadSelected || target.includes('&after=')) {
        const result = await api(target);
        return result.work as Work[];
      }
      const all: Work[] = [];
      let cursor = 0;
      for (;;) {
        const result = await api(`${target}&cursor=${cursor}&pageSize=500`);
        if (run !== historyRun.current || epoch !== sessionEpoch.current) return null;
        if (Array.isArray(result.work)) all.push(...result.work);
        if (!result.hasMore || typeof result.nextCursor !== 'number' || result.nextCursor <= cursor) break;
        cursor = result.nextCursor;
      }
      return all;
    };
    void loadHistory().then(rows => {
      if (run === historyRun.current && epoch === sessionEpoch.current && rows) {
        setHistorical(rows);
      }
    }, error => {
      if (run !== historyRun.current || epoch !== sessionEpoch.current) return;
      // History reads share the polling connection state; a failed read is not a second banner.
      if (error.status >= 500 || error instanceof TypeError) { setConnected(false); setError(RECONNECTING); }
      else setError(error.message);
    }).finally(() => {
      if (run !== historyRun.current) return;
      historyInFlight.current = null;
      if (historyReread.current) {
        historyReread.current = false;
        setHistoryTick(t => t + 1);
      }
    });
  }, [historyRead, needsHistory, connected, api, counts?.delivered, counts?.closed, selected, selected ? observedAt : null, historyTick]);
  const pageWork = selected && historical.length ? historical : [...work, ...historical.filter(w => !work.some(o => o.id === w.id))];
  workRef.current = pageWork;
  const item = useOpenedWork(work, selected, token, api, sessionEpoch, setError, observedAt);
  async function action(id: string, command: string, data: unknown = {}) { const epoch = sessionEpoch.current; setBusy(true); try { await api(`work/${id}/${command}`, data); if (epoch !== sessionEpoch.current) return; await refresh(epoch); } catch (e) { if (epoch === sessionEpoch.current) setError((e as Error).message); } finally { if (epoch === sessionEpoch.current) setBusy(false); } }
  const { features, operatorAgents, operatorAgentsError } = useFeatures(token, !!status, api, status?.actor?.role === 'admin', work.some(w => w.scenarioRequirements?.length > 0));
  const dashboard: Dashboard = { token, work: pageWork, counts, board, status, error, connected, lastUpdated, view, setView, filter, setFilter, goalFilter, setGoalFilter, selected, setSelected,
    creating: creation !== null, setCreating: (open: boolean, goal?: string) => setCreation(open ? goal ?? '' : null), creatingGoal: creation ?? '', delegating, setDelegating, busy, setBusy, observedAt, jobs, query, setQuery, operatorAgents, operatorAgentsError, features, events, editingRequirements, setEditingRequirements, sessionEpoch, api, refresh, action, setError, signOut };
  // GY-5657: no token and no sign-in asked for is the local owner's dashboard, which never holds on a token check.
  if (!opened && (token || signingIn)) return <LoginPage install={install} signingIn={signingIn} setSigningIn={setSigningIn} token={token} error={error} signOut={signOut} forget={forget} setError={setError} sessionEpoch={sessionEpoch} setToken={setToken} draftToken={draftToken} setDraftToken={setDraftToken} host={location.host} onOpened={firstLoad} onStatus={setStatus}/>;
  // One page at a time: one Mainworks top bar across every page; an open item replaces the page it was opened from, and "← Back" returns to it.
  return <div className="shell"><MainTopBar {...dashboard} onPalette={() => setPalette(true)}/>
    <div className="shell-body"><MainNav {...dashboard}/>
    <main className="main">{error && error !== RECONNECTING && <div role="alert" className="notice danger">{error}{error === SIGN_IN_NEEDED && <> <button type="button" onClick={signOut}>Sign in</button></>}</div>}
      {lastUpdated ? <><PageHeader {...dashboard}/><MainPage dashboard={dashboard} item={item}/></> : !error ? <p role="status" className="page-fact">Reading work…</p> : error === RECONNECTING && <p role="status" className="page-fact">{PRODUCT_NAME} is not answering yet; retrying every 5 s.</p>}</main></div>
    {creation !== null && <CreateWork {...dashboard}/>}
    {delegating && <DelegateGoal {...dashboard}/>}
    {shipped && <ShippedToast key={shipped.item.id} item={shipped.item} goal={shipped.goal} onClose={() => setShipped(null)}/>}
    <KeyboardNav dashboard={dashboard} palette={palette} setPalette={setPalette}/>
  </div>;
}
createRoot(document.getElementById('root')!).render(<App/>);

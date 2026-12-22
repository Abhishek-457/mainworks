import './settings.css';
import { useEffect, useState, type ReactNode } from 'react';
import type { Dashboard } from './dashboard';
import WorkersPage from './workers';
import FleetPage, { signInsDue, type ConnectView } from './fleet';
import { formatAge } from '../../src/model/duration';
import CostsPage from './costs';
import { ReleasePage } from './release';
import SetupPage from './setup';
import { SlackPage } from './slack';
import AutomationPage from './automation';
import GuidePage from './guide';
import { DeliveryDefaults } from '../components/delivery-slices';
import { WhereItRuns } from '../components/where-it-runs';
import { CheckInOwner } from '../components/check-in-owner';
import { BrowserAccess } from '../components/browser-access';
import { SreActionSwitch } from '../components/sre-actions';
import { PauseTeamButton, SessionButton, ThemeButton, teamPause } from '../components/top-bar';
import { workersView } from '../workers-view';

export const settingTabs = ['Workers', 'Costs', 'Accounts', 'Delivery', 'More'] as const;
export type SettingTab = typeof settingTabs[number];

/** One row of a Settings tab: its address (the old page's route), a label, a short status, and the page it unfolds. */
export interface SettingRow {
  id: string; label: string; tab: SettingTab;
  /** Who may see it, as the old page allowed; unset is everyone. */
  visible?(dashboard: Dashboard): boolean;
  status?(dashboard: Dashboard): string;
  /** Unfolds a part with no page heading of its own, so the Settings page keeps its fact above it. */
  bare?: boolean;
  render(dashboard: Dashboard): ReactNode;
}

const role = (dashboard: Dashboard) => dashboard.status?.actor?.role;
const owner = (dashboard: Dashboard) => role(dashboard) === 'admin';
const readsFleet = (dashboard: Dashboard) => ['admin', 'coordinator', 'reader', 'slice-lead'].includes(role(dashboard));
const now = (dashboard: Dashboard) => Number.isNaN(dashboard.observedAt) ? Date.now() : dashboard.observedAt;
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** ' · <age>' of the oldest of TIMES, or nothing when none is known. */
const since = (times: (string | undefined)[], d: Dashboard) => { const known = times.filter((at): at is string => !!at && Number.isFinite(Date.parse(at))).sort(); return known.length ? ` · ${formatAge(known[0]!, now(d))}` : ''; };

/**
 * GY-4959: every setting the old Agents, Workers, Costs, Slack, Release, Setup, Environments, Help and
 * Operator automation pages held, as rows of the five Settings tabs. Each row id is the old page's route.
 */
export const settingRows: readonly SettingRow[] = [
  { id: 'workers', label: 'Agent sessions', tab: 'Workers',
    status: d => `${workersView(d.work, new Date(now(d))).running.filter(row => !row.stale).length} open`,
    render: d => <WorkersPage {...d}/> },
  { id: 'fleet', label: 'Fleet and hosts', tab: 'Workers', visible: readsFleet,
    status: d => {
      const away: { at?: string }[] = (d.status?.hosts ?? []).filter((host: { away?: unknown }) => host.away === true);
      if (away.length) return `${count(away.length, 'host')} away${since(away.map(host => host.at), d)}`;
      const roles: { blocked?: unknown }[] = d.status?.fleet?.roles ?? [], blocked = roles.filter(entry => entry.blocked).length;
      return blocked ? `${blocked} blocked` : count(roles.length, 'role');
    },
    render: d => <FleetPage api={d.api} status={d.status} observedAt={d.observedAt} part="fleet"/> },
  { id: 'costs', label: 'Spend and usage', tab: 'Costs', status: () => 'By provider', render: d => <CostsPage api={d.api} observedAt={d.observedAt}/> },
  { id: 'agents', label: 'Provider accounts', tab: 'Accounts', visible: readsFleet,
    status: d => {
      const connects: ConnectView[] = d.status?.connects ?? [], due = signInsDue(d.status?.fleet, connects);
      return due ? `${count(due, 'sign-in')} due${since(connects.filter(connect => connect.state === 'waiting-login' || connect.state === 'failed').map(connect => connect.updatedAt), d)}` : count(d.status?.fleet?.accounts?.length ?? 0, 'account');
    },
    render: d => <FleetPage api={d.api} status={d.status} observedAt={d.observedAt} part="accounts"/> },
  // GY-4901: a test stage before production, with who may approve.
  { id: 'release', label: 'Release settings', tab: 'Delivery', visible: owner, render: d => <ReleasePage api={d.api} observedAt={d.observedAt}/> },
  // The project's effective delivery defaults and declared applications (GY-1901), with where the app runs (GY-3434).
  { id: 'environments', label: 'Environments', tab: 'Delivery', visible: readsFleet, status: () => 'Where it runs',
    render: d => <><DeliveryDefaults status={d.status}/><WhereItRuns status={d.status} now={now(d)}/></> },
  { id: 'setup', label: 'Setup', tab: 'More', visible: owner, render: d => <SetupPage status={d.status} api={d.api} setView={d.setView}/> },
  // Who commits are authored by (GY-3850) and browser sign-in settings (GY-5350); only the owner changes them.
  { id: 'access', label: 'Access for people', tab: 'More', visible: readsFleet, bare: true, render: d => <><CheckInOwner api={d.api} status={d.status}/><BrowserAccess api={d.api} status={d.status}/></> },
  // GY-4073: connect the factory's Slack app, step by step.
  { id: 'slack', label: 'Slack', tab: 'More', visible: owner, render: d => <SlackPage api={d.api} observedAt={d.observedAt}/> },
  { id: 'automation', label: 'Operator automation', tab: 'More', visible: d => owner(d) && d.features.automation !== false,
    render: d => <AutomationPage operatorAgents={d.operatorAgents} operatorAgentsError={d.operatorAgentsError}/> },
  // Help (GY-3295) can bring back the day-one checklist (GY-4066), so it opens Home itself.
  { id: 'guide', label: 'Help', tab: 'More', render: d => <GuidePage setView={d.setView}/> },
  // GY-5034: the owner's off switch for SRE actions.
  { id: 'sre', label: 'SRE actions', tab: 'More', visible: owner, bare: true, render: d => <SreActionSwitch api={d.api}/> },
  { id: 'pause', label: 'Pause team', tab: 'More', bare: true, status: d => teamPause(d.status).paused ? 'Paused' : 'Running', render: d => <div className="panel"><PauseTeamButton {...d}/></div> },
  { id: 'look', label: 'Theme and account', tab: 'More', bare: true, render: d => <div className="panel settings-actions"><ThemeButton/><SessionButton {...d}/></div> },
];

/** Show ADDRESS in the location bar without a page load. */
const address = (id: string) => { if (typeof history !== 'undefined') history.replaceState(null, '', `${location.pathname}${location.search}#${id}`); };

/**
 * GY-4959 (docs/design/factory-ui): Settings — five tabs, each a short list of rows with a short status.
 * A row unfolds the page it stands for, one at a time; its address is the old page's route, so links
 * and the Caretaker pill still open the right place.
 */
export default function SettingsPage(dashboard: Dashboard) {
  const { view, setView } = dashboard;
  const rows = settingRows.filter(entry => !entry.visible || entry.visible(dashboard));
  const opened = rows.find(entry => entry.id === view);
  const [tab, setTab] = useState<SettingTab>(() => settingRows.find(entry => entry.id === view)?.tab ?? 'Workers');
  useEffect(() => { const asked = settingRows.find(entry => entry.id === view); if (asked) setTab(asked.tab); }, [view]);
  const show = (id: string) => { setView(id); address(id); };
  // The tab in view is the opened row's own, at once (before the chosen tab above follows the address), else the chosen tab.
  const shownTab = opened?.tab ?? tab;
  const shown = rows.filter(entry => entry.tab === shownTab);
  // GY-5362: a tab of one setting is that setting's page, shown at once under its own heading: no row to unfold.
  const single = shown.length === 1 && !shown[0]!.bare ? shown[0]! : null;
  const alone = (name: SettingTab) => { const entries = rows.filter(entry => entry.tab === name); return entries.length === 1 && !entries[0]!.bare ? entries[0]! : null; };
  return <section className="settings-page" aria-label="Settings">
    {/* The shared heading; an unfolded page brings its own fact, so Settings states one only when none is open. */}
    <div className="page-heading"><div><h1>Settings</h1>{!single && (!opened || opened.bare) && <p className="page-fact">{`${rows.length} settings in ${settingTabs.length} tabs`}</p>}</div></div>
    <div className="tabs settings-tabs" role="tablist" aria-label="Settings view">
      {settingTabs.map(name => <button key={name} type="button" role="tab" aria-selected={name === shownTab} className={name === shownTab ? 'tab active' : 'tab'}
        onClick={() => { const one = alone(name); if (one) return show(one.id); setTab(name); if (opened && opened.tab !== name) show('settings'); }}>{name}</button>)}
    </div>
    <div role="tabpanel" aria-label={shownTab} className="settings-rows">
      {single && <div className="settings-body" data-setting={single.id}>{single.render(dashboard)}</div>}
      {!single && shown.map(entry => <details key={entry.id} className="panel settings-row" data-setting={entry.id} open={opened?.id === entry.id}
        onToggle={event => { const open = event.currentTarget.open; if (open && opened?.id !== entry.id) show(entry.id); else if (!open && opened?.id === entry.id) show('settings'); }}>
        <summary><span className="settings-label">{entry.label}</span><span className="settings-status">{entry.status?.(dashboard)}</span></summary>
        {opened?.id === entry.id && <div className="settings-body">{entry.render(dashboard)}</div>}
      </details>)}
      {!shown.length && <p className="muted">Nothing here for your role.</p>}
    </div>
  </section>;
}

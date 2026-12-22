import { useEffect, useState } from 'react';
import Dialog from './dialog';
import type { Dashboard } from './pages/dashboard';
import { useTheme, toggleTheme } from './theme';

/**
 * Keyboard-first navigation (GY-3272, GY-5360): ⌘/Ctrl K opens the command palette (all seven
 * destinations and actions ranked ahead of work items, click or Enter to run, keeping any open
 * item intact until a command executes), / focuses Work search, j/k walk the Work rows and Enter
 * opens the one under the cursor, g-key chords jump to pages, and ? shows this sheet. The keys
 * stay out of the way: nothing fires while a dialog or a field has the focus.
 */

/** The one list the sheet shows and the palette's Go commands name. */
const shortcuts: [keys: string, does: string][] = [
  ['⌘/Ctrl K', 'Command palette'],
  ['/', 'Focus Work search'],
  ['j / k', 'Move through the Work rows'],
  ['Enter', 'Open the row under the cursor'],
  ['g o', 'Go to Overview'],
  ['g w', 'Go to Work'],
  ['g g', 'Go to Milestones'],
  ['g d', 'Go to Delivery'],
  ['g p', 'Go to Map'],
  ['g m', 'Go to Lead'],
  ['g ,', 'Go to Settings'],
  ['g s', 'Go to Setup'],
  ['?', 'Show this sheet'],
  ['Esc', 'Close'],
];

interface Command { key: string; title: string; hint: string; run(): void }

/** The palette over the open dashboard: all seven destinations and actions ranked before work items. */
function commandsOf(dashboard: Dashboard, theme: string): Command[] {
  const admin = dashboard.status?.actor?.role === 'admin';
  const go = (view: string) => { dashboard.setSelected(null); dashboard.setView(view); };
  return [
    { key: 'g o', title: 'Overview', hint: 'Go', run: () => go('home') },
    { key: 'g w', title: 'Work', hint: 'Go', run: () => go('work') },
    { key: 'g g', title: 'Milestones', hint: 'Go', run: () => go('milestones') },
    { key: 'g d', title: 'Delivery', hint: 'Go', run: () => go('releases') },
    { key: 'g p', title: 'Map', hint: 'Go', run: () => go('map') },
    { key: 'g m', title: 'Lead', hint: 'Go', run: () => go('lead') },
    { key: 'g ,', title: 'Settings', hint: 'Go', run: () => go('settings') },
    ...(admin ? [{ key: 'g s', title: 'Setup', hint: 'Go', run: () => go('setup') }] : []),
    ...(admin ? [{ key: '', title: 'Delegate milestone', hint: 'New milestone', run: () => dashboard.setDelegating(true) }] : []),
    ...(admin ? [{ key: '', title: 'File a milestone', hint: 'New work item', run: () => dashboard.setCreating(true) }] : []),
    { key: '', title: theme === 'night' ? 'Switch to Daylight' : 'Switch to Night Yard', hint: 'Theme', run: toggleTheme },
    ...dashboard.work.map(item => ({ key: item.key, title: item.title, hint: 'Open item', run: () => dashboard.setSelected(item.id) })),
  ];
}

/** One command row; chosen reads as selected for the keyboard and for a screen reader. */
function Choice({ command, chosen, onChoose, onRun }: { command: Command; chosen: boolean; onChoose(): void; onRun(): void }) {
  return <li role="option" aria-selected={chosen} className={chosen ? 'palette-choice on' : 'palette-choice'} onClick={onRun} onMouseEnter={onChoose}>
    {command.key && <span className="mono palette-key">{command.key}</span>}{command.title}<small>{command.hint}</small>
  </li>;
}

function CommandPalette({ dashboard, onClose }: { dashboard: Dashboard; onClose(): void }) {
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState(0);
  const theme = useTheme();
  const commands = commandsOf(dashboard, theme);
  const needle = query.trim().toLowerCase();
  const matches = commands.filter(command => `${command.key} ${command.title}`.toLowerCase().includes(needle));
  const shown = matches.slice(0, 9);
  const active = Math.min(chosen, Math.max(0, shown.length - 1));
  const run = (index: number) => { const command = shown[index]; if (!command) return; onClose(); command.run(); };
  return <Dialog onClose={onClose}><section className="modal palette" role="dialog" aria-modal="true" aria-label="Command palette">
    <input aria-label="Search commands" placeholder="Jump to an item or a command…" value={query}
      onChange={event => { setQuery(event.target.value); setChosen(0); }}
      onKeyDown={event => {
        if (event.key === 'ArrowDown') { event.preventDefault(); setChosen(value => Math.min(shown.length - 1, value + 1)); }
        if (event.key === 'ArrowUp') { event.preventDefault(); setChosen(value => Math.max(0, value - 1)); }
        if (event.key === 'Enter') { event.preventDefault(); run(active); }
      }}/>
    {shown.length
      ? <ul role="listbox" aria-label="Matches">{shown.map((command, index) => <Choice key={`${command.key}:${command.title}`} command={command} chosen={index === active} onChoose={() => setChosen(index)} onRun={() => run(index)}/>)}</ul>
      : <p className="muted">Nothing matches “{query.trim()}”.</p>}
    <p className="muted palette-hint">↑↓ choose · Enter or click run · Esc close</p>
  </section></Dialog>;
}

/** The ? sheet: every shortcut on one small dialog. */
function ShortcutSheet({ onClose }: { onClose(): void }) {
  return <Dialog onClose={onClose}><section className="modal shortcuts" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
    <button className="close" aria-label="Close shortcuts" onClick={onClose}>×</button>
    <h2>Keyboard shortcuts</h2>
    <ul>{shortcuts.map(([keys, does]) => <li key={keys}><kbd>{keys}</kbd><span>{does}</span></li>)}</ul>
  </section></Dialog>;
}

/** The rows j/k walk, in the order the page draws them. */
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-row]')].filter(row => row.getClientRects().length > 0);
const clearCursor = () => document.querySelectorAll('[data-row].kb-cursor').forEach(row => row.classList.remove('kb-cursor'));

/**
 * The latest dashboard and dialogs, so the key listener below — attached once, when the dashboard
 * bundle loads — always reads the state it should. Writing it during render keeps the keys ahead
 * of React's effect scheduling: a key pressed the instant the page paints still lands.
 */
const current: { dashboard?: Dashboard; setPalette?(open: boolean): void; setSheet?(open: boolean): void } = {};
/**
 * A bare 'g' arms the g-key page jumps for the next key alone. No clock: a loaded machine can take
 * seconds to deliver the second key, and a timed window dropped the jump (GY-5096).
 */
let afterG = false;
let pendingSearchFocus = false;

const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || !!target.closest('input, textarea, select, [role="dialog"]'));

if (typeof document !== 'undefined') document.addEventListener('keydown', (event: KeyboardEvent) => {
  const { dashboard, setPalette, setSheet } = current;
  if (!dashboard || !setPalette || !setSheet) return;
  const { setSelected, setView, status } = dashboard;
  const chord = afterG; afterG = false;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); if (!document.querySelector('[role="dialog"]')) setPalette(true); return; }
  if (typing(event.target) || document.querySelector('[role="dialog"]')) return;
  const go = (view: string) => { setSelected(null); setView(view); };
  if (chord) {
    if (event.key === 'o') { event.preventDefault(); go('home'); return; }
    if (event.key === 'w') { event.preventDefault(); go('work'); return; }
    if (event.key === 'g') { event.preventDefault(); go('milestones'); return; }
    if (event.key === 'd') { event.preventDefault(); go('releases'); return; }
    if (event.key === 'p') { event.preventDefault(); go('map'); return; }
    if (event.key === 'm' || event.key === 'l') { event.preventDefault(); go('lead'); return; }
    if (event.key === ',') { event.preventDefault(); go('settings'); return; }
    if (event.key === 's' && status?.actor?.role === 'admin') { event.preventDefault(); go('setup'); return; }
  }
  const move = (delta: number) => {
    const list = rows(); if (!list.length) return;
    const at = list.findIndex(row => row.classList.contains('kb-cursor'));
    const next = at < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.min(list.length - 1, Math.max(0, at + delta));
    clearCursor(); list[next].classList.add('kb-cursor'); list[next].scrollIntoView({ block: 'nearest' });
  };
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search work"]');
    if (input) input.focus();
    else { pendingSearchFocus = true; go('work'); }
    return;
  }
  if (event.key === 'j') { move(1); return; }
  if (event.key === 'k') { move(-1); return; }
  if (event.key === 'Enter') {
    const row = document.querySelector<HTMLElement>('[data-row].kb-cursor');
    if (row) { event.preventDefault(); (row.querySelector<HTMLElement>('[data-col="task"] a') ?? row).click(); }
    return;
  }
  if (event.key === 'Escape') { clearCursor(); return; }
  if (event.key === '?') { event.preventDefault(); setSheet(true); return; }
  if (event.key === 'g' && !event.ctrlKey && !event.metaKey && !event.altKey) { afterG = true; return; }
});

/**
 * The global keys: ⌘/Ctrl K, /, j/k, Enter, g-key nav chords and ?, with the palette and the sheet
 * as this component's own two dialogs. Nothing fires while a dialog is open or a field has the focus.
 */
export default function KeyboardNav({ dashboard, palette, setPalette }: { dashboard: Dashboard; palette: boolean; setPalette(open: boolean): void }) {
  const [sheet, setSheet] = useState(false);
  const { view, selected } = dashboard;
  current.dashboard = dashboard; current.setPalette = setPalette; current.setSheet = setSheet;
  useEffect(() => {
    clearCursor();
    if (pendingSearchFocus && view === 'work' && !selected) {
      pendingSearchFocus = false;
      document.querySelector<HTMLInputElement>('input[aria-label="Search work"]')?.focus();
    }
  }, [view, selected]);
  return <>
    {palette && <CommandPalette dashboard={dashboard} onClose={() => setPalette(false)}/>}
    {sheet && <ShortcutSheet onClose={() => setSheet(false)}/>}
  </>;
}

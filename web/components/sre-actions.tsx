import { useEffect, useState } from 'react';
import type { Dashboard } from '../pages/dashboard';
import type { SreAction, SreActionsView } from '../../src/server/routes/sre-actions';
import { formatAge } from '../../src/model/duration';

const number = (value: number | null) => value === null ? '…' : String(Number(value.toFixed(2)));
/** GY-5078: the change from before to after, signed, once both are known. */
const change = (before: number | null, after: number | null) => before === null || after === null ? '' : ` (${after >= before ? '+' : '−'}${number(Math.abs(after - before))})`;

/** GY-5034: one SRE action in one line — what changed, why, the number it expects to move, before, after and the change. */
export function sreActionLine(action: SreAction) {
  if (action.kind === 'switch') return `SRE actions turned ${action.to} by the owner`;
  return `${action.setting} ${action.from} → ${action.to} · ${action.reason} · ${action.metric} ${number(action.before)} → ${number(action.after)}${change(action.before, action.after)}`;
}

/** GY-5170: the brief line the Conversation shows — what changed and the number it expects to move, before, after and the change; the reason stays in History. */
export function sreActionBrief(action: SreAction) {
  if (action.kind === 'switch') return sreActionLine(action);
  return `${action.setting} ${action.from} → ${action.to} · ${action.metric} ${number(action.before)} → ${number(action.after)}${change(action.before, action.after)}`;
}

/**
 * GY-5034: the Lead page's list of SRE actions, newest first, and whether they are off. History shows
 * the full lines; the Conversation (`brief`, GY-5170) shows wrapping brief lines with the count and its
 * Show more on the heading, so five rows and the count fit beside the composer on a phone.
 */
export function SreActionList({ view, now, brief = false }: { view: SreActionsView | null; now: number; brief?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  if (!view) return null;
  const shown = expanded ? view.actions : view.actions.slice(0, 5);
  const toggle = view.actions.length > 5 && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${view.actions.length - 5} more`}</button>;
  return <section className={brief ? 'lead-sre' : 'panel'} aria-label="SRE actions" data-sre-actions>
    {brief
      ? <div className="lead-sre-head"><h2>SRE actions <span className="count">{view.actions.length}</span></h2>{toggle}</div>
      : <h2>SRE actions <span className="count">{view.actions.length}</span></h2>}
    {!view.enabled && <p className="amber" data-sre-off>{brief ? 'Off: the owner turns them on in Settings › More.' : 'SRE actions are off: none is recorded or applied until the owner turns them on in Settings › More.'}</p>}
    {view.actions.length > 0
      ? <><ul className="lead-rows">{shown.map(action => <li key={action.id} data-kind={action.kind}>{brief
          ? <span title={sreActionLine(action)}>{sreActionBrief(action)} <span className="muted">· {formatAge(action.at, now)}</span></span>
          : <><span title={sreActionLine(action)}>{sreActionLine(action)}</span><span className="muted">{formatAge(action.at, now)}</span></>}</li>)}</ul>
        {!brief && toggle}</>
      : <p className="muted">No SRE actions yet; each setting the SRE changes shows here.</p>}
  </section>;
}

/** GY-5034: Settings › More — the owner's off switch for SRE actions; each flip is recorded. */
export function SreActionSwitch({ api }: Pick<Dashboard, 'api'>) {
  const [view, setView] = useState<SreActionsView | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { void api('sre-actions').then(setView, (e: Error) => setError(e.message)); }, []);
  const flip = (enabled: boolean) => void api('sre-actions/switch', { enabled }).then((next: SreActionsView) => { setView(next); setError(''); }, (e: Error) => setError(e.message));
  return <div className="panel" data-sre-switch>
    <label><input type="checkbox" disabled={!view} checked={view?.enabled ?? false} onChange={event => flip(event.target.checked)}/> Allow SRE actions</label>
    <p className="muted">Off, no SRE action is recorded or applied. Each change is listed on the Lead page.</p>
    {error && <p role="alert" className="amber">{error}</p>}
  </div>;
}

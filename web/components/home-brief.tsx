import type { DashboardCounts } from '../../src/model/dashboard-snapshot';
import { useEffect, useState } from 'react';
import { type Work } from '../../src/model';
import { formatDuration } from '../../src/model/duration';
import { mergedAt } from '../groups';
import { useReadOnMerge } from '../read-on-merge';

/**
 * GY-3671: what changed since this person last looked, plus a box for messaging the Lead. Overview keeps this activity behind Details.
 */
interface Props { counts?: DashboardCounts; work: Work[]; status: any; now: number; api(path: string, data?: unknown): Promise<any> }

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A Lead decision since the last look: a closure or a rework, with its reason. */
const decisions = (work: Work[], since: number) => [
  ...work.flatMap(w => w.closure && w.closure.kind !== 'delivered-observation' && Date.parse(w.closure.at) > since ? [{ at: w.closure.at, text: `The Lead closed “${w.title}”: ${w.closure.reason}`, ask: `Why did you close “${w.title}”?`, other: `Instead of closing “${w.title}”, ` }] : []),
  ...work.flatMap(w => w.lastRework && Date.parse(w.lastRework.at) > since ? [{ at: w.lastRework.at, text: `The Lead sent “${w.title}” back: ${w.lastRework.reason}`, ask: `Why did you send “${w.title}” back?`, other: `Instead of sending “${w.title}” back, ` }] : []),
].sort((a, b) => b.at.localeCompare(a.at));

export default function HomeBrief({ work: openWork, counts, status, now, api }: Props) {
  const [closed, setClosed] = useState<Work[] | null>(null);
  const work = [...openWork, ...(closed ?? []).filter(w => !openWork.some(o => o.id === w.id))];
  const [since, setSince] = useState<number | null | undefined>(undefined), [failed, setFailed] = useState(false);
  // Only the operator may message the Lead from here; a teammate steers from the Lead page.
  const operator = status?.actor?.role === 'admin';
  const [draft, setDraft] = useState(''), [sent, setSent] = useState('');
  // One visit: the answer is when this person last looked, and now becomes their last look.
  useEffect(() => { void api('home-visit').then(body => setSince(typeof body?.since === 'string' ? Date.parse(body.since) : null), () => setFailed(true)); }, []);
  useReadOnMerge(api, since && counts ? `work-snapshot?view=closed&after=${encodeURIComponent(new Date(since).toISOString())}` : null, `${counts?.delivered}:${counts?.closed}`,
    (result: { work: Work[] }) => setClosed(result.work), () => setFailed(true));
  const waiting = typeof status?.live?.commit === 'string' && Array.isArray(status.live.waiting) ? new Set<string>(status.live.waiting) : null;
  const fresh = since ? work.filter(w => w.stage === 'done' && !w.closure && !!(w.delivery?.mergedAt ?? w.observation?.mergedAt) && mergedAt(w) > since) : [];
  const live = fresh.filter(w => waiting && !waiting.has(w.key)), releasing = fresh.filter(w => !waiting || waiting.has(w.key));
  const led = since ? decisions(work, since) : [];
  const spend = since ? work.flatMap(w => (w.humanRequests ?? []).filter(r => r.kind === 'money-or-accounts' && r.answer?.outcome === 'provided' && Date.parse(r.answer.at) > since)).length : 0;
  const bullets = [...(live.length ? [{ text: `Live: ${live.slice(0, 3).map(w => w.title).join(', ')}${live.length > 3 ? ` and ${live.length - 3} more` : ''}.` }] : []), ...led.map(d => ({ text: d.text, decision: d }))].slice(0, 3);
  async function send() {
    try { await api('master/messages', { text: draft }); setSent('Sent to the Lead.'); setDraft(''); } catch (e) { setSent((e as Error).message); }
  }
  return <>
    {since !== undefined && <section className="panel since-looked" aria-label="Since you last looked" data-since={since ?? 'first'}>
      <h2>Since you last looked{since ? <small className="muted"> · {formatDuration((now - since) / 60000)} ago</small> : null}</h2>
      {since !== null && counts && closed === null ? (!failed && <p className="muted">Reading recent changes…</p>) : since === null ? <p className="muted">This is your first look. Next time this shows what changed.</p> : <>
        <p data-since-counts>{live.length} went live · {releasing.length} in release · {plural(led.length, 'Lead decision')} · {plural(spend, 'spend approval')}</p>
        {bullets.length > 0 && <ul>{bullets.map(b => <li key={b.text}>{b.text}{operator && 'decision' in b && <> <button type="button" className="text-button" onClick={() => setDraft(b.decision.ask)}>Ask why</button> · <button type="button" className="text-button" onClick={() => setDraft(b.decision.other)}>Do it differently</button></>}</li>)}</ul>}
      </>}
    </section>}
    {failed && <p className="muted" role="alert">Could not load recent activity. Reload to try again.</p>}
    {operator && <form className="panel tell-lead" aria-label="Tell the Lead" onSubmit={event => { event.preventDefault(); if (draft.trim()) void send(); }}>
      <label htmlFor="tell-lead">Tell the Lead</label>
      <div className="tell-lead-row"><textarea id="tell-lead" rows={2} value={draft} onChange={event => { setDraft(event.target.value); setSent(''); }} placeholder="What should the team do next?"/>
        <button type="submit" disabled={!draft.trim()}>Send</button></div>
      {sent && <p className="muted" role="status">{sent}</p>}
    </form>}
  </>;
}

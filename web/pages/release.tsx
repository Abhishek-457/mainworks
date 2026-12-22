import './release.css';
import { useEffect, useState } from 'react';
import type { Dashboard } from './dashboard';
import { PageHeader, PageSection } from '../components/page-layout';
import type { ReleaseStageMove, ReleaseStageView } from '../../src/server/routes/release-stage';

const short = (commit: string) => commit.slice(0, 12);
const ago = (at: string, now: number) => { const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000)); return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`; };
const names = (list: string[]) => list.length > 1 ? `${list.slice(0, -1).join(', ')} or ${list.at(-1)}` : list[0] ?? 'nobody';

/** The plain-words headline: what the stages run and the one thing that waits. */
function fact(view: ReleaseStageView | null) {
  if (!view) return 'Reading the release setup…';
  if (!view.settings.enabled) return 'Test stage off: each verified commit goes straight to production.';
  if (view.waiting) return `${short(view.waiting.commit)} is on test and waits for approval.`;
  return view.test ? 'Test and live run the same commit.' : 'Test stage on: the next verified commit goes to test.';
}

/**
 * GY-4901: Settings › Release. The owner turns a test stage on, enters the test and live addresses and
 * names who may approve; the page then shows what runs on test and on live, what waits, and one
 * Approve button for a named approver.
 */
export function ReleasePage({ api, observedAt }: Pick<Dashboard, 'api' | 'observedAt'>) {
  const [view, setView] = useState<ReleaseStageView | null>(null);
  const [line, setLine] = useState<{ text: string; ok: boolean } | null>(null);
  const [form, setForm] = useState<{ enabled: boolean; testUrl: string; liveUrl: string; approvers: string } | null>(null);
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  // A plane without the Release record (an older release) answers no settings: the page says so instead of failing.
  const show = (next: ReleaseStageView) => { if (!next?.settings) { setLine({ text: 'The control plane has no Release settings yet; update Mainworks.', ok: false }); return; } setView(next); setForm(current => current ?? { ...next.settings, approvers: next.settings.approvers.join(', ') }); };
  useEffect(() => {
    const load = () => api('release-stage').then(show, (error: Error) => setLine({ text: error.message, ok: false }));
    void load(); const timer = setInterval(() => void load(), 5_000); return () => clearInterval(timer);
  }, [api]);
  const act = (path: string, body: unknown, ok: string) => api(path, body).then((next: ReleaseStageView) => { show(next); setLine({ text: ok, ok: true }); }, (error: Error) => setLine({ text: error.message, ok: false }));
  const save = () => act('release-stage/settings', { enabled: form!.enabled, testUrl: form!.testUrl.trim(), liveUrl: form!.liveUrl.trim(),
    approvers: form!.approvers.split(',').map(name => name.trim()).filter(Boolean) }, form!.enabled ? 'Saved. The next verified commit goes to the test stage.' : 'Saved. Each verified commit goes straight to production.');
  const stage = (label: string, move: ReleaseStageMove | null, url: string) => <p aria-label={label}>
    <strong>{label}:</strong> {move ? <><span className="mono">{short(move.commit)}</span>, deployed {ago(move.at, now)}</> : 'nothing yet'} · <a href={url} target="_blank" rel="noreferrer">{url}</a></p>;
  const waiting = view?.waiting;
  return <section aria-label="Release" className="release-page">
    <PageHeader title="Release" fact={fact(view)}>Let people try a build on a test stage before it reaches production.</PageHeader>
    {line && <p role={line.ok ? 'status' : 'alert'} aria-label="Release result" className={line.ok ? undefined : 'amber'}>{line.text}</p>}
    {view?.settings.enabled && <PageSection title="Now" label="Now">
      {view.faults.map(fault => <p key={fault} role="alert" className="amber">{fault}</p>)}
      {stage('On test', view.test, view.settings.testUrl)}
      {stage('On live', view.live, view.settings.liveUrl)}
      <p aria-label="Waiting">{!waiting ? <><strong>Waiting:</strong> nothing.</>
        : waiting.approval ? <><strong>Waiting:</strong> <span className="mono">{short(waiting.commit)}</span> approved by {waiting.approval.by}; going live within a minute.</>
        : view.canApprove ? <><strong>Waiting:</strong> <span className="mono">{short(waiting.commit)}</span> for your approval. <button type="button" onClick={() => void act('release-stage/approve', { commit: waiting.commit }, 'Approved. It goes live within a minute.')}>Approve</button></>
        : <><strong>Waiting:</strong> <span className="mono">{short(waiting.commit)}</span> for {names(view.settings.approvers)} to approve.</>}</p>
      {!!view.history.length && <details><summary>History</summary><ul className="release-history">
        {view.history.map(entry => <li key={`${entry.kind}-${entry.commit}-${entry.at}`}>{new Date(entry.at).toLocaleString()} · {entry.kind === 'approve' ? 'Approved' : entry.kind === 'test' ? 'Test moved to' : 'Live moved to'} <span className="mono">{short(entry.commit)}</span> by {entry.by}: {entry.why}</li>)}
      </ul></details>}
    </PageSection>}
    {form && <PageSection title="Setup" label="Release setup">
      <form className="release-form" onSubmit={event => { event.preventDefault(); void save(); }}>
        <label className="inline"><input type="checkbox" checked={form.enabled} onChange={event => setForm({ ...form, enabled: event.target.checked })}/> Test stage before production</label>
        <label>Test address<input type="url" placeholder="https://test.example.com" value={form.testUrl} onChange={event => setForm({ ...form, testUrl: event.target.value })}/></label>
        <label>Live address<input type="url" placeholder="https://example.com" value={form.liveUrl} onChange={event => setForm({ ...form, liveUrl: event.target.value })}/></label>
        <label>Who may approve: names, separated by commas<input value={form.approvers} onChange={event => setForm({ ...form, approvers: event.target.value })}/></label>
        <p className="muted">Each address answers /version with the commit it runs, so a mismatch shows here.</p>
        <button type="submit">Save</button>
      </form>
    </PageSection>}
  </section>;
}

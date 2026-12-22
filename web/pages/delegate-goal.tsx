import './goals.css';
import { useState } from 'react';
import Dialog from '../dialog';
import type { Dashboard } from './dashboard';

const priorities = ['P0 · Urgent', 'P1 · High', 'P2 · Normal', 'P3 · Low'];
/** The steps every filed item already takes; the preview names them, it plans nothing new. */
const steps = ['The Lead writes the checks', 'A builder builds it', 'An independent review', 'Merge', 'Verified live'];

/**
 * GY-4956: Delegate goal. The owner states an outcome, its success criterion and a priority, sees the
 * plan, and on confirm files it through the existing work route under their own session. The outcome is the goal and
 * the item's title; the success criterion is its why, which the Goals page reads back as the goal's target.
 */
export default function DelegateGoal({ busy, setBusy, setDelegating, setView, api, refresh, sessionEpoch }: Dashboard) {
  const [draft, setDraft] = useState<{ outcome: string; criterion: string; priority: number } | null>(null);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState('');
  const close = () => setDelegating(false);
  const confirm = async () => {
    const epoch = sessionEpoch.current; setBusy(true); setError('');
    try {
      await api('work', { title: draft!.outcome, goal: draft!.outcome, priority: draft!.priority, why: draft!.criterion,
        simplest: 'The Lead plans the smallest change that meets the success criterion.',
        criteria: [], dependencies: [], policy: { review: true, checks: ['test', 'typecheck'] } });
      if (epoch !== sessionEpoch.current) return; close(); setView('milestones'); await refresh(epoch);
    } catch (e) { if (epoch === sessionEpoch.current) setError((e as Error).message); } finally { if (epoch === sessionEpoch.current) setBusy(false); }
  };
  return <Dialog onClose={close}><section className="modal" role="dialog" aria-modal="true" aria-label="Delegate milestone"><button className="close" aria-label="Close form" onClick={close}>×</button><h2>Delegate milestone</h2>
    {!preview || !draft ? <form onSubmit={e => { e.preventDefault(); const f = new FormData(e.currentTarget); setError(''); setDraft({ outcome: String(f.get('outcome')).trim(), criterion: String(f.get('criterion')).trim(), priority: Number(f.get('priority')) }); setPreview(true); }}>
      <label>Outcome<input name="outcome" required maxLength={120} defaultValue={draft?.outcome} placeholder="What should be true for users?"/></label>
      <label>Success criterion<textarea name="criterion" required maxLength={300} rows={3} defaultValue={draft?.criterion} placeholder="How we know it worked"/></label>
      <label>Priority<select name="priority" defaultValue={draft?.priority ?? 2}>{priorities.map((label, n) => <option key={n} value={n}>{label}</option>)}</select></label>
      <button>Preview plan</button>
    </form> : <section className="goal-plan" aria-label="Plan">
      <dl className="goal-facts"><dt>Outcome</dt><dd>{draft.outcome}</dd><dt>Success criterion</dt><dd>{draft.criterion}</dd><dt>Priority</dt><dd>{priorities[draft.priority]}</dd></dl>
      <ol className="goal-steps">{steps.map(step => <li key={step}>{step}</li>)}</ol>
      {error && <p role="alert" className="amber">{error}</p>}
      <div className="goal-plan-actions"><button type="button" disabled={busy} aria-busy={busy} onClick={() => void confirm()}>{busy ? 'Delegating…' : 'Delegate'}</button><button type="button" className="text-button" onClick={() => { setError(''); setPreview(false); }}>Edit</button></div>
    </section>}
  </section></Dialog>;
}

import './scenarios.css';
import { useEffect, useState, useRef } from 'react';
import Dialog from './dialog';
import Term from './components/term';
import { EmptyState } from './components/page-layout';
import { formatAge } from '../src/model/duration';
import type { CaseLibrary, LibraryCase, Scenario } from '../src/scenarios';

type Draft = Omit<Scenario, 'revision' | 'hash' | 'createdAt' | 'createdBy'> & { expectedRevision: number };
/** GY-3559: a repository case records each step as JSON; the library shows it as one plain line, its name or what it does. */
function stepLine(line: string): string {
  if (!line.startsWith('{')) return line;
  try {
    const step = JSON.parse(line);
    return step.name ?? (step.kind === 'http' ? `${step.method} ${step.path}` : step.kind === 'command' ? `Run ${step.run}` : step.kind === 'agent' ? `Agent: ${step.goal}` : [step.action, step.role, step.text ?? step.label ?? step.path].filter(Boolean).join(' '));
  } catch { return line; }
}
const empty: Draft ={ id: '', title: '', purpose: '', setup: [], steps: [], expected: [], environment: 'staging', runner: 'Playwright', testPath: '', expectedRevision: 0 };
/** GY-5030: one case, collapsed to a short row (version, environment, latest run and its age); its definition renders only when opened. GY-4957: a Delivery row. */
function CaseCard({ s, single, canEdit, edit }: { s: LibraryCase; single: boolean; canEdit: boolean; edit: (s: LibraryCase) => void }) {
  const [open, setOpen] = useState(single);
  useEffect(() => { if (single) setOpen(true); }, [single]);
  const latest = s.runs.latest;
  return <details className="delivery-row" data-scenario={s.id} open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><strong>{s.title}</strong><span>{s.revision ? `v${s.revision} · ` : ''}{s.environment} · {latest ? `${latest.result} ${formatAge(latest.at, Date.now())} ago` : 'never run'}{s.runs.flaky ? ' · flaky' : ''}</span></summary>
    {open && <article className="panel scenario-card"><div className="card-top"><span><Term term="end-to-end test">e2e:</Term>{s.id}</span><span>{s.source === 'repository' ? 'on main' : 'defined here'}</span></div><p>{s.purpose}</p><div className="scenario-columns"><div><h3>Setup</h3><ul>{s.setup.map((line, i) => <li key={i}>{line}</li>)}</ul><h3>Steps</h3><ol>{s.steps.map((line, i) => <li key={i}>{stepLine(line)}</li>)}</ol>{s.steps.some(line => line.startsWith('{')) && <details className="raw-steps"><summary>Raw</summary><pre>{s.steps.join('\n')}</pre></details>}</div><div><h3>Expected results</h3><ul>{s.expected.map((line, i) => <li key={i}>{line}</li>)}</ul><h3>Executable test</h3><p>{s.runner}</p><code>{s.testPath}</code></div></div>
    <p className="muted">{s.runs.count} {s.runs.count === 1 ? 'run' : 'runs'} recorded{s.runs.flakyReason ? ` · ${s.runs.flakyReason}` : ''}</p>
    <details><summary>Version history · {s.revisions.length} version(s)</summary>{s.revisions.map(x => <div className="criterion" key={x.revision}><strong>v{x.revision} · {new Date(x.createdAt).toLocaleString()} · {x.createdBy}</strong><p>{x.purpose}</p><p>Expected: {x.expected.join('; ')}</p><code>{x.hash}</code></div>)}</details>{canEdit && <button type="button" className="text-button" onClick={() => edit(s)}>Publish a new version ↗</button>}</article>}
  </details>;
}

export default function ScenarioLibrary({ api, canEdit }: { api: (path: string, data?: unknown) => Promise<any>; canEdit: boolean }) {
  const [library, setLibrary] = useState<CaseLibrary>({ commit: null, cases: [], invalid: [] });
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<typeof empty | null>(null);
  const [loadError, setLoadError] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const request = useRef(0);
  const load = async () => {
    const version = ++request.current; setLoading(true); setLoadError('');
    try { const read = await api('scenarios/library'); if (version === request.current) { setLibrary(read); setLoaded(true); } }
    catch (e) { if (version === request.current) setLoadError((e as Error).message); }
    finally { if (version === request.current) setLoading(false); }
  };
  useEffect(() => { void load(); return () => { request.current++; }; }, []);
  const latest = library.cases;
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = words.length ? latest.filter(s => { const text = [s.id, s.title, s.purpose, ...(s.tags ?? [])].join(' ').toLowerCase(); return words.every(word => text.includes(word)); }) : latest;
  function open(next: typeof empty | null) { setFormError(''); setDraft(next); }
  function edit(s: LibraryCase) { open({ id: s.id, title: s.title, purpose: s.purpose, setup: s.setup, steps: s.steps, expected: s.expected, environment: s.environment, runner: s.runner, testPath: s.testPath, expectedRevision: s.revisions[0]?.revision ?? 0 }); }
  const add = canEdit && <button type="button" onClick={() => open(empty)}>＋ New test case</button>;
  return <>
    {loadError && <div role="alert" className="notice danger">{loadError} <button type="button" disabled={loading} onClick={() => void load()}>Retry loading test cases</button>{loaded && (latest.length ? <p>Previously loaded definitions are shown; they may be stale.</p> : <p>The library could not be re-read; its current contents are unknown.</p>)}</div>}
    {library.invalid.length > 0 && <details className="notice"><summary>{library.invalid.length} case {library.invalid.length === 1 ? 'file' : 'files'} could not be read; fix {library.invalid.length === 1 ? 'it' : 'them'} on main.</summary><ul>{library.invalid.map(entry => <li key={entry.file}><code>{entry.file}</code>: {entry.error}</li>)}</ul></details>}
    {loading && <p role="status">Loading test cases…</p>}{!loaded ? (!loading && <p>Test cases could not be loaded. Retry to observe the library.</p>) : !latest.length && !loading ? (loadError ? <p>Test cases could not be re-read. Retry to observe the library.</p> : <EmptyState title="No test cases yet." action={add || undefined}/>) : <>
    {add && <div className="delivery-actions">{add}</div>}
    <div className="search"><input type="search" aria-label="Search test cases" placeholder="Search id, title or tag" value={query} onChange={event => { setQuery(event.target.value); setExpanded(false); }}/></div>
    {words.length > 0 && <p className="muted" role="status">{shown.length} of {latest.length} match.</p>}
    <div className="scenario-list">{shown.slice(0, expanded ? shown.length : 5).map(s => <CaseCard key={s.id} s={s} single={shown.length === 1} canEdit={canEdit} edit={edit}/>)}</div>
    {shown.length > 5 && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${shown.length - 5} more`}</button>}</>}
    {draft && <Dialog onClose={() => open(null)}><section className="modal" role="dialog" aria-modal="true" aria-label="Define E2E test case"><button className="close" aria-label="Close form" onClick={() => open(null)}>×</button><h2>{draft.expectedRevision ? `Publish version ${draft.expectedRevision + 1}` : <>Define an <Term term="end-to-end test">E2E</Term> <Term term="test case">test case</Term></>}</h2><form onSubmit={async e => { e.preventDefault(); const f = new FormData(e.currentTarget); const lines = (name: string) => String(f.get(name)).split('\n').map(s => s.trim()).filter(Boolean); setBusy(true); setFormError(''); try { await api('scenarios', { id: f.get('id'), title: f.get('title'), purpose: f.get('purpose'), setup: lines('setup'), steps: lines('steps'), expected: lines('expected'), environment: f.get('environment'), runner: f.get('runner'), testPath: f.get('testPath'), expectedRevision: draft.expectedRevision }); open(null); await load(); } catch (e) { setFormError((e as Error).message); } finally { setBusy(false); } }}><label>Stable ID<input name="id" defaultValue={draft.id} readOnly={!!draft.expectedRevision} required pattern="[a-z0-9][a-z0-9._-]*" placeholder="confirmed-booking-sends-sms"/></label><label>Title<input name="title" defaultValue={draft.title} required/></label><label>Purpose<textarea name="purpose" defaultValue={draft.purpose} required rows={2}/></label><label>Setup — one condition per line<textarea name="setup" defaultValue={draft.setup.join('\n')} rows={2}/></label><label>Steps — one action per line<textarea name="steps" defaultValue={draft.steps.join('\n')} required rows={3}/></label><label>Expected results — one assertion per line<textarea name="expected" defaultValue={draft.expected.join('\n')} required rows={3}/></label><label>Target environment<input name="environment" defaultValue={draft.environment} required/></label><label>Runner<input name="runner" defaultValue={draft.runner} required/></label><label>Test file in Git<input name="testPath" defaultValue={draft.testPath} placeholder="tests/e2e/booking-sms.spec.ts" required/></label><p className="muted">Publishing preserves previous versions. Existing work keeps its pinned requirement.</p>{formError && <p className="amber" role="alert">{formError}</p>}<button disabled={busy}>{busy ? 'Publishing…' : 'Publish test case'}</button></form></section></Dialog>}
  </>;
}

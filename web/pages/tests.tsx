import './tests.css';
import { useEffect, useRef, useState } from 'react';
import Term from '../components/term';
import type { CaseRun, TrackedCase } from '../../src/scenarios';
import type { CoverageSummary, FeatureCoverage } from '../../src/test-coverage';
import type { RunScreenshotMeta } from '../../src/model/test-cases';
import type { JudgedProof, ProofLink } from '../../src/test-runs';
import { matrixColumns, type MatrixCell, type MatrixColumn } from '../../src/test-matrix';
import type { EnvironmentRow } from '../../src/app-environments';
import { EmptyState, MoreDetails, Paged, PageHeader } from '../components/page-layout';

/** Each result in words and a mark; a skip is its own state and never reads as a pass. */
const resultLabel: Record<string, { mark: string; word: string; tone: string }> = {
  pass: { mark: '✓', word: 'passed', tone: 'pass' }, fail: { mark: '×', word: 'failed', tone: 'fail' }, skipped: { mark: '◌', word: 'skipped', tone: 'skipped' },
  'not-run': { mark: '○', word: 'not run yet', tone: 'none' }, 'no-pr': { mark: '○', word: 'no pull request yet', tone: 'none' }, never: { mark: '○', word: 'never run', tone: 'none' },
  'not-written': { mark: '○', word: 'not written yet', tone: 'none' },
};
export const Result = ({ result }: { result: string }) => { const r = resultLabel[result] ?? resultLabel.never; return <span className={`case-result result-${r.tone}`}>{r.mark} {r.word}</span>; };
const day = (at: string) => new Date(at).toLocaleString();
const Commit = ({ sha }: { sha: string }) => <Term term="commit"><span className="mono">{sha.slice(0, 8)}</span></Term>;
const Pr = ({ pr }: { pr: number | null }) => pr ? <> · <Term term="pull request">PR</Term> #{pr}</> : null;
/** One captured PNG screenshot for a completed test run, fetched with the session token when expanded (GY-4732). */
function RunScreenshot({ shot, token }: { shot: RunScreenshotMeta; token?: string }) {
  const [src, setSrc] = useState<string | null>(null), [status, setStatus] = useState(0);
  useEffect(() => {
    let url: string | null = null, active = true;
    void fetch(shot.url, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined)
      .then(response => { if (!response.ok) throw new Error(String(response.status)); return response.blob(); })
      .then(blob => { if (active) setSrc(url = URL.createObjectURL(blob)); }, (error: Error) => { if (active) setStatus(/^\d+$/.test(error.message) ? Number(error.message) : -1); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [shot.url, token]);
  return <figure className="run-screenshot">
    {src
      ? <><a href={src} target="_blank" rel="noopener noreferrer"><img className="artifact-preview run-screenshot-thumb" src={src} alt={`Screenshot ${shot.name}`}/></a>
        <figcaption className="mono">{shot.name}</figcaption></>
      : status === 404
        ? <small className="muted">{shot.name} is no longer kept: a run keeps its screenshots for 30 days. Run the case again to capture it.</small>
        : status
          ? <small className="muted">{shot.name} could not be loaded{status > 0 ? ` (HTTP ${status})` : ''}. Close and reopen this section to try again.</small>
          : <small className="muted">Loading {shot.name}…</small>}
  </figure>;
}

/**
 * Expandable per-step output and screenshot thumbnails for a completed test run (GY-4732). The Tests
 * summary lists steps without their output (GY-5366), so opening the fold reads this one run in full.
 */
function RunEvidence({ run, token, api }: { run: CaseRun; token?: string; api: (path: string) => Promise<any> }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<CaseRun | null>(null);
  const [error, setError] = useState('');
  const screenshots = run.screenshots ?? [], steps = full?.steps ?? run.steps ?? [];
  const toggle = (opened: boolean) => {
    setOpen(opened);
    if (!opened || full || !steps.some(step => !step.output)) return;
    setError('');
    api(`tests/${encodeURIComponent(run.scenarioId)}/runs?before=${run.seq + 1}&limit=1`).then(page => setFull(page.runs[0] ?? null), e => setError((e as Error).message));
  };
  if (!steps.length && !screenshots.length) return null;
  const parts = [
    steps.length ? `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}` : '',
    screenshots.length ? `${screenshots.length} ${screenshots.length === 1 ? 'screenshot' : 'screenshots'}` : steps.length ? 'no screenshots' : '',
  ].filter(Boolean).join(' · ');
  return <details className="run-evidence" onToggle={event => toggle(event.currentTarget.open)}>
    <summary>Evidence &amp; Screenshots{parts ? ` · ${parts}` : ''}</summary>
    {open && screenshots.length > 0 && <div className="run-screenshots">
      {screenshots.map(shot => <RunScreenshot key={shot.url} shot={shot} token={token}/>)}
    </div>}
    {steps.length > 0 && <ol className="run-steps">
      {steps.map(step => <li key={`${step.index}-${step.name}`} className="run-step">
        <div className="run-step-head">
          <span className={`case-result result-${step.outcome === 'pass' ? 'pass' : 'fail'}`}>{step.outcome === 'pass' ? '✓' : '×'}</span>
          {' '}<strong>{step.index + 1}. {step.name}</strong>
          {' '}<span className="muted mono">({step.kind})</span>
          {step.verdict ? <span className="muted"> · {step.verdict}</span> : null}
        </div>
        {step.output?.length ? <pre className="run-step-output">{step.output.join('\n')}</pre> : null}
      </li>)}
    </ol>}
    {error && <p role="alert" className="amber">{error}</p>}
  </details>;
}

/** Where a run came from: its commit, pull request, item and its lane's own run identity. */
const RunLine = ({ run, token, api }: { run: CaseRun; token?: string; api: (path: string) => Promise<any> }) => <>
  {run.e2e ? <E2eRunLine run={run} e2e={run.e2e}/> : <>
    <Result result={run.result}/> <Commit sha={run.sha}/><Pr pr={run.pr}/> · {run.workKey}
    {' · '}{run.run.url
      ? <a href={run.run.url} target="_blank" rel="noopener noreferrer">{run.run.kind} run {run.run.id.slice(0, 12)}{run.run.attempt ? ` attempt ${String(run.run.attempt).slice(0, 8)}` : ''} ↗</a>
      : <>{run.run.kind} run {run.run.id.slice(0, 12)}{run.run.attempt ? ` attempt ${String(run.run.attempt).slice(0, 8)}` : ''}</>}
    {run.scenarioRevision ? ` · v${run.scenarioRevision}` : ''} · {run.executed} executed / {run.skipped} skipped · {run.producer} · {day(run.at)}{run.withdrawn ? <strong className="amber"> · withdrawn</strong> : null}</>}
  <RunEvidence run={run} token={token} api={api}/></>;
/** A `mainworks e2e run` of a repository case: the target it ran against, how long it took, and the step that failed. */
const E2eRunLine = ({ run, e2e }: { run: CaseRun; e2e: NonNullable<CaseRun['e2e']> }) => <>
  <Result result={run.result}/> {run.sha === 'unknown' ? 'unreported commit' : <Commit sha={run.sha}/>} on {run.environment}
  {' · '}e2e run {run.run.id.slice(0, 40)} · {e2e.baseUrl}{run.scenarioRevision ? ` · v${run.scenarioRevision}` : ''} · {(e2e.durationMs / 1000).toFixed(1)} s · {run.producer} · {day(run.at)}
  {e2e.failingStep && <><br/><small className="fail">failed at step {e2e.failingStep.index + 1} {e2e.failingStep.name}: {e2e.failingStep.reason}</small></>}</>;
/** How many items link a case, newest first: the latest few shown, the rest folded away (GY-3194). */
const linkedShown = 3;
/** An item a proof belongs to as a row shows it (GY-5617): its key, id and stage, and for a manual proof the ids of the criteria naming it; its title and the criteria's words are read when a case is opened. */
type Linked = { key: string; id: string; stage: string; criteria: string[] };
/** A case or proof with its items joined from the list's `items`. */
type ListedCase = Omit<TrackedCase, 'links'> & { links: Linked[] };
type ListedProof = JudgedProof & { link: Linked };
/** A case as the matrix reads it: its cells and category, never its items. */
type MatrixCase = Omit<TrackedCase, 'links'>;
type OpenItem = ((id: string) => void) | undefined;
const itemHref = (link: { key: string; id: string }, openItem: OpenItem) => ({ href: `#${link.key}`, onClick: (event: { preventDefault(): void }) => { if (openItem) { event.preventDefault(); openItem(link.id); } } });
/** One item a proof belongs to (GY-3278): its key, linking to the item, and the criteria that name the proof. */
const Link = ({ link, openItem }: { link: Linked; openItem: OpenItem }) => <div className="proof-item">
  <a {...itemHref(link, openItem)}><span className="mono">{link.key}</span></a>{link.criteria.length ? <> <small className="proof-criterion">{link.criteria.join(', ')}</small></> : null}</div>;
const LinkedWork = ({ links, openItem }: { links: Linked[]; openItem?: OpenItem }) => {
  if (!links.length) return <span className="muted">none</span>;
  const newest = [...links].reverse(), rest = newest.slice(linkedShown);
  return <>{links.length > 1 && <>{links.length} items</>}
    {newest.slice(0, linkedShown).map(link => <Link key={link.key} link={link} openItem={openItem}/>)}
    {rest.length > 0 && <details><summary>and {rest.length} more {rest.length === 1 ? 'item' : 'items'}</summary>{rest.map(link => <Link key={link.key} link={link} openItem={openItem}/>)}</details>}</>;
};
/** The items that need an opened case, each with its title and the criteria in their own words (GY-5617). */
export const CaseItems = ({ links, openItem }: { links: ProofLink[]; openItem: OpenItem }) => <details className="case-items"><summary>What needs it · {links.length} {links.length === 1 ? 'item' : 'items'}</summary>
  <ul>{[...links].reverse().map(link => <li key={link.key}><a {...itemHref(link, openItem)}><span className="mono">{link.key}</span> {link.title}</a>
    {link.criteria.map(criterion => <small key={criterion.id} className="proof-criterion">{criterion.id}: {criterion.text}</small>)}</li>)}</ul></details>;
/** What a manual proof's item asks, in its own words (GY-5617): its title and the criteria naming the proof, read from work/ID when the row is opened. */
export const ProofWording = ({ link, work }: { link: Linked; work: { title: string; criteria: { id: string; text: string }[] } }) => <p className="proof-criterion">
  {work.title}{work.criteria.filter(criterion => link.criteria.includes(criterion.id)).map(criterion => <small key={criterion.id} className="proof-criterion">{criterion.id}: {criterion.text}</small>)}</p>;
function ProofItem({ link, api }: { link: Linked; api: Api }) {
  const [work, setWork] = useState<{ title: string; criteria: { id: string; text: string }[] } | null>(null);
  const [error, setError] = useState('');
  const [opened, setOpened] = useState(false);
  const read = async () => { try { setWork(await api(`work/${encodeURIComponent(link.id)}`)); setError(''); } catch (e) { setError((e as Error).message); } };
  return <details onToggle={event => { if (event.currentTarget.open && !work) { setOpened(true); void read(); } }}><summary>What it asks</summary>
    {work ? <ProofWording link={link} work={work}/> : error ? <p role="alert" className="amber">This item could not be read ({error}). Close and reopen to try again.</p> : opened ? <p role="status" className="muted">Loading…</p> : null}</details>;
}
const percent = (rate: number) => `${Math.round(rate * 100)}%`;

/**
 * Where a case's file stands (GY-3278). Only a case whose item merged without its file on main is
 * an alarm; one whose items are not merged yet is simply not written yet, and is folded away.
 */
const merged = (link: Linked) => link.stage === 'done';
const missingOnMain = (entry: ListedCase) => entry.onMain === false && entry.links.some(merged);
const notBuilt = (entry: ListedCase) => entry.onMain === false && !entry.links.some(merged) && !entry.latest;
/** Failing first (a failed run, or a merged item's missing case file), then the flaky ones, then passing, then the rest (GY-5617). */
const caseRank = (entry: ListedCase) => entry.latest?.result === 'fail' || missingOnMain(entry) ? 0 : entry.flaky ? 1 : entry.latest?.result === 'pass' ? 2 : 3;
const proofRank = (proof: JudgedProof) => proof.record?.result === 'fail' ? 0 : proof.record ? 1 : 2;
const inBacklog = (links: Linked[]) => links.length > 0 && links.every(link => link.stage === 'backlog');

type Filter = 'all' | 'fail' | 'flaky' | 'never';
const filters: { id: Filter; label: string; keep: (entry: ListedCase) => boolean; keepProof: (proof: JudgedProof) => boolean }[] = [
  { id: 'all', label: 'All', keep: () => true, keepProof: () => true },
  { id: 'fail', label: 'Failing', keep: entry => caseRank(entry) === 0, keepProof: proof => proofRank(proof) === 0 },
  { id: 'flaky', label: 'Flaky', keep: entry => entry.flaky, keepProof: () => false },
  { id: 'never', label: 'Never run', keep: entry => !entry.latest, keepProof: proof => !proof.record },
];
type TestsData = { window: number; cases: TrackedCase[]; manual?: JudgedProof[]; items?: Record<string, { id: string; stage: string }>; environments?: EnvironmentRow[]; coverage?: CoverageSummary };

const lastWords: Record<string, string> = { passed: 'passed', failed: 'failed', waiting: 'waiting for capacity', fault: 'environment fault, retried' };
/**
 * GY-3296: where the app under test runs — one line per environment with where it runs, when it is
 * used and its last run; the lifecycle, waits and cleanup folded. The tests themselves always run on
 * this host. Since GY-3485 the whole block sits in the page's Details fold.
 */
function WhereTestsRun({ environments, compact = false }: { environments: EnvironmentRow[]; compact?: boolean }) {
  const named = environments.filter(row => row.lifecycle);
  const last = environments.map(row => row.last?.at).filter((at): at is string => !!at).sort().at(-1);
  return <details className={compact ? 'delivery-row' : 'panel more-details'}><summary>{compact ? <><strong>Where tests run</strong><span>{environments.length} {environments.length === 1 ? 'host' : 'hosts'} · {last ? ago(last) : '—'}</span></> : 'Details'}</summary><section className="where-tests-run" aria-label="Where tests run"><h3>Where tests run</h3>
    <p className="muted">Where the app under test runs. The test runner itself always runs on this host.</p>
    <ul>{environments.map(row => <li key={row.name} data-environment={row.name}><strong className="mono">{row.name}</strong> · {row.where} · {row.when} · last run{' '}
      {row.last ? <><span className={row.last.outcome === 'passed' ? 'pass' : row.last.outcome === 'failed' ? 'fail' : 'amber'}>{lastWords[row.last.outcome] ?? row.last.outcome}</span> {ago(row.last.at)}{row.last.ms !== null ? ` in ${Math.round(row.last.ms / 1000)} s` : ''}</> : 'never'}</li>)}</ul>
    <details><summary>Lifecycle, waits and cleanup</summary>
      <p>Each batch gate starts one instance of a named environment for the commit it tests with its up command, runs the cases that name it against the URL up prints, then removes it with down. A full environment or a provider fault waits and retries on the next cycle: it never fails or reverts a change. A failed check against a running environment is a real test failure. After a restart the loop removes instances it no longer runs.</p>
      {named.length > 0 && <ul>{named.map(row => <li key={row.name} data-environment-detail={row.name}><strong className="mono">{row.name}</strong>: at most {row.limit} at once, {row.inUse} in use · up <code>{row.lifecycle!.up}</code> · down <code>{row.lifecycle!.down}</code>{row.lifecycle!.list ? <> · list <code>{row.lifecycle!.list}</code></> : null}
        {row.last?.commit && <><br/><small>last on <Commit sha={row.last.commit}/>{row.last.runId ? ` · run ${row.last.runId}` : ''}{row.last.url ? ` · ${row.last.url}` : ''}</small></>}
        {row.last?.detail && <><br/><small className="amber">{row.last.detail}</small></>}</li>)}</ul>}
    </details></section></details>;
}

type Api = (path: string) => Promise<any>;
/** One page of a case's runs from tests/ID/runs: the runs, the sequence the next page starts before, and what the case checks. */
type RunPage = { purpose: string | null; links?: ProofLink[]; runs: CaseRun[]; next: number | null };
/**
 * A case's History fold (GY-5617). The list carries no run, so the fold reads its first page of 50
 * from the ledger when it opens, from a click or from a matrix cell that opened it, and each older
 * page on request.
 */
function RunHistory({ id, count, opened = false, api, token, openItem }: { id: string; count: number; opened?: boolean; api: Api; token?: string; openItem: OpenItem }) {
  const [open, setOpen] = useState(opened);
  const [page, setPage] = useState<RunPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const read = async (before: number | null) => {
    setBusy(true);
    try {
      const next: RunPage = await api(`tests/${encodeURIComponent(id)}/runs?limit=50${before === null ? '' : `&before=${before}`}`);
      setPage(current => current ? { ...current, runs: [...current.runs, ...next.runs] } : next);
      setError('');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  useEffect(() => { if (open && !page && !busy) void read(null); }, [open]);
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><a href={`#case-${id}`}>History</a> · {count} {count === 1 ? 'run' : 'runs'}</summary>
    {page && !page.runs.length && <p className="muted">No run yet.</p>}
    {page?.purpose && <p className="muted">{page.purpose}</p>}
    {page?.links?.length ? <CaseItems links={page.links} openItem={openItem}/> : null}
    {page && page.runs.length > 0 && <ul className="run-history">{page.runs.map(run => <li key={run.seq}><RunLine run={run} token={token} api={api}/></li>)}</ul>}
    {busy && !page && <p role="status" className="muted">Loading runs…</p>}
    {error && <p role="alert" className="amber">{page ? `Older runs could not be read (${error}). Show older runs tries again.` : `This case's runs could not be read (${error}). Close and reopen History to try again.`}</p>}
    {page?.next != null && <button type="button" className="text-button" disabled={busy} onClick={() => void read(page.next)}>Show older runs</button>}
  </details>;
}

/**
 * The Tests page (GY-162): every end-to-end test case with its latest trusted result, when its
 * definition last changed, how often it has failed and whether it is flaky; and (GY-3278) each
 * proof's item and criterion, failing rows first, then the flaky ones, the proofs of unbuilt items
 * folded, and every manual and closed-question proof with its state. GY-5617: the list carries no
 * run and shows 50 cases at a time; a case's runs are read from tests/ID/runs when it is opened.
 * The page itself writes nothing.
 */
export default function TestsPage({ api, token, canEdit, setView, openItem, compact = false }: { api: (path: string) => Promise<any>; token?: string; canEdit: boolean; setView?: (view: string) => void; openItem?: (id: string) => void; compact?: boolean }) {
  const [data, setData] = useState<TestsData | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<Filter>('all');
  const [item, setItem] = useState('');
  const [view, setTestsView] = useState<TestsViewMode>('matrix');
  const [matrix, setMatrix] = useState<MatrixFilter>(allPlaces);
  const [selectedFeature, setSelectedFeature] = useState<string | null>(null);
  const request = useRef(0);
  const load = async () => {
    const version = ++request.current; setLoading(true); setError('');
    try { const next = await api('tests'); if (version === request.current) setData(next); }
    catch (e) { if (version === request.current) setError((e as Error).message); }
    finally { if (version === request.current) setLoading(false); }
  };
  useEffect(() => { void load(); return () => { request.current++; }; }, []);
  return <TestsView compact={compact} data={data} error={error} loading={loading} filter={filter} setFilter={setFilter} item={item} setItem={setItem} view={view} setTestsView={setTestsView} matrix={matrix} setMatrix={setMatrix} selectedFeature={selectedFeature} setSelectedFeature={setSelectedFeature} retry={() => void load()} api={api} token={token} canEdit={canEdit} setView={setView} openItem={openItem}/>;
}

/** One case's row. */
function CaseRow({ entry, opened = false, api, token, openItem }: { entry: ListedCase; opened?: boolean; api: Api; token?: string; openItem: OpenItem }) {
  const stage = entry.links.every(link => link.stage === 'backlog') ? 'in backlog' : 'in progress';
  return <tr data-case={entry.id}>
    <th scope="row" id={`case-${entry.id}`}><span className="mono"><Term term="end-to-end test">e2e:</Term>{entry.id}</span>{entry.title}
      {missingOnMain(entry) && <strong className="case-alarm"> Case file missing on main: {entry.links.filter(merged).map(link => link.key).join(', ')} merged without e2e/cases/{entry.id}.json</strong>}
      {entry.onMain === false && !missingOnMain(entry) && <span className="case-pending"> Case file not written yet — item {stage}</span>}
      {entry.e2e && <><br/><small className="muted">E2E case · {entry.testPath} · targets {entry.e2e.target} · {entry.e2e.required ? <strong>required</strong> : 'optional, never blocks a release'}{entry.e2e.tags.length ? ` · ${entry.e2e.tags.join(', ')}` : ''}</small></>}
      {entry.flaky && <strong className="flaky-flag" title={entry.flakyReason ?? ''}> · flaky: {entry.flakyReason}</strong>}
      <RunHistory id={entry.id} count={entry.runs} opened={opened} api={api} token={token} openItem={openItem}/></th>
    <td><LinkedWork links={entry.links} openItem={openItem}/></td>
    <td>{entry.latest ? <><Result result={entry.latest.result}/><br/><small><Commit sha={entry.latest.sha}/><Pr pr={entry.latest.pr}/>{entry.latest.environment ? <> on {entry.latest.environment}</> : null} · {day(entry.latest.at)}</small>{entry.staleRevision && <><br/><small className="amber">measured v{entry.latest.scenarioRevision}; the case is now v{entry.revision}</small></>}</> : <Result result={entry.onMain === false ? 'not-written' : 'never'}/>}</td>
    <td>{entry.passRate === undefined || entry.passRate === null ? '—' : <>{percent(entry.passRate)} of {entry.judged} runs</>}</td>
    <td>{entry.changed ? <>v{entry.revision} · {day(entry.changed.at)}<br/><small>by {entry.changed.by}</small></> : '—'}</td>
    <td>{entry.failures ? <>{entry.failures}<br/><small>last {day(entry.lastFailure!.at)} on <Commit sha={entry.lastFailure!.sha}/></small></> : 'none'}</td>
  </tr>;
}
const CaseTable = ({ cases, label, opened, api, token, openItem }: { cases: ListedCase[]; label: string; opened?: string | null; api: Api; token?: string; openItem: OpenItem }) =>
  <table className="sessions-table test-cases" aria-label={label}><thead><tr><th scope="col">Case</th><th scope="col">Item and criterion</th><th scope="col">Latest result</th><th scope="col">Pass rate</th><th scope="col">Last change</th><th scope="col">Failures</th></tr></thead>
    <tbody>{cases.map(entry => <CaseRow key={entry.id} entry={entry} opened={entry.id === opened} api={api} token={token} openItem={openItem}/>)}</tbody></table>;
/** A manual or closed-question proof's state: who recorded it and when, or that it is still waiting. */
const ProofState = ({ proof }: { proof: ListedProof }) => proof.record
  ? <><Result result={proof.record.result}/><br/><small>{proof.proof.startsWith('manual:') ? 'attested' : 'answered'} by {proof.record.producer} · {day(proof.record.at)}</small></>
  : <span className="case-result result-none">○ waiting{proof.proof.startsWith('manual:') ? ' for an attestation' : ' for an answer'}</span>;
const ProofTable = ({ proofs, label, openItem, api }: { proofs: ListedProof[]; label: string; openItem: OpenItem; api: Api }) =>
  <table className="sessions-table test-cases" aria-label={label}><thead><tr><th scope="col">Proof</th><th scope="col">Item and criterion</th><th scope="col">State</th></tr></thead>
    <tbody>{proofs.map(proof => <tr key={`${proof.link.key} ${proof.proof}`} data-proof={proof.proof}><th scope="row"><span className="mono">{proof.proof}</span></th><td><Link link={proof.link} openItem={openItem}/><ProofItem link={proof.link} api={api}/></td><td><ProofState proof={proof}/></td></tr>)}</tbody></table>;
const folded = (count: number) => `${count} ${count === 1 ? 'proof' : 'proofs'} of items not built yet`;

type TestsViewMode = 'matrix' | 'cases';
export interface MatrixFilter { failing: boolean; category: string; column: MatrixColumn | 'all'; required?: 'all' | 'required' | 'optional' }
const allPlaces: MatrixFilter = { failing: false, category: 'all', column: 'all', required: 'all' };
const places: Record<MatrixColumn, { label: string; place: string }> = {
  trial: { label: 'Trial', place: 'the latest merge trial that ran it' }, main: { label: 'Main', place: 'the batch gate on main' },
  served: { label: 'Served', place: 'runs against the release this install serves' }, nightly: { label: 'Nightly', place: 'the daily full run' },
};
const ago = (at: string) => {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60_000));
  return minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} d ago`;
};
const categoryOf = (entry: MatrixCase) => entry.category ?? 'other';
/** A case's state over the shown places: failing when any failed, passing when any passed, else not run. */
const caseState = (entry: MatrixCase, columns: readonly MatrixColumn[]) => columns.some(column => entry.matrix?.[column]?.result === 'fail') ? 'fail'
  : columns.some(column => entry.matrix?.[column]?.result === 'pass') ? 'pass' : 'none';
const count = (cells: (MatrixCell | undefined)[], result: MatrixCell['result']) => cells.filter(cell => cell?.result === result).length;
const tally = (cells: (MatrixCell | undefined)[]) =>
  [`${count(cells, 'pass')} passed`, `${count(cells, 'fail')} failed`, ...count(cells, 'skipped') ? [`${count(cells, 'skipped')} skipped`] : []].join(' · ');
function Cell({ id, column, cell, openItem, showHistory }: { id: string; column: MatrixColumn; cell: MatrixCell | undefined; openItem: OpenItem; showHistory?(id: string): void }) {
  if (!cell) return <td data-column={column} className="matrix-cell result-none" title="not run here">—</td>;
  const r = resultLabel[cell.result], label = <>{r.mark} {r.word}</>, link = cell.link;
  return <td data-column={column} className={`matrix-cell result-${r.tone}`} title={cell.detail ?? undefined}>
    {link && 'url' in link ? <a href={link.url} target="_blank" rel="noopener noreferrer">{label}</a>
      : link ? <a href={`#${link.key}`} onClick={event => { if (openItem) { event.preventDefault(); openItem(link.item); } }}>{label}</a>
      // A run with no output of its own kept elsewhere opens the case's run history, where its failing step is.
      : showHistory && (column === 'trial' || column === 'served') ? <a href={`#case-${id}`} onClick={event => { event.preventDefault(); showHistory(id); }}>{label}</a> : label}
    <small> {ago(cell.at)}</small></td>;
}
const Chip = ({ on, onClick, children }: { on: boolean; onClick(): void; children: React.ReactNode }) =>
  <button type="button" className={on ? 'chip active' : 'chip'} aria-pressed={on} onClick={onClick}>{children}</button>;

/** Categories by place (GY-3278 AC-4): each cell coloured by its worst case, with its counts, a dot where no case of the category runs there; a click filters the matrix to it. */
function CoverageGrid({ cases, categories, columns, filter, setFilter }: { cases: MatrixCase[]; categories: string[]; columns: readonly MatrixColumn[]; filter: MatrixFilter; setFilter(filter: MatrixFilter): void }) {
  return <table className="sessions-table coverage-grid" aria-label="Coverage by category">
    <thead><tr><th scope="col">Category</th>{columns.map(column => <th key={column} scope="col">{places[column].label}</th>)}</tr></thead>
    <tbody>{categories.map(category => <tr key={category}><th scope="row">{category}</th>{columns.map(column => {
      const cells = cases.filter(entry => categoryOf(entry) === category).map(entry => entry.matrix?.[column]).filter(Boolean);
      const worst = !cells.length ? 'none' : count(cells, 'fail') ? 'fail' : count(cells, 'skipped') ? 'skipped' : 'pass';
      const words = cells.length ? tally(cells) : 'no case runs here';
      return <td key={column} data-grid={`${category}:${column}`} className={`result-${worst}`}>
        <button type="button" className="text-button" title={`${category} in ${places[column].label}: ${words}`} onClick={() => setFilter({ ...filter, category, column })}>
          {cells.length ? <>{count(cells, 'pass')} ✓ {count(cells, 'fail')} ×{count(cells, 'skipped') ? ` ${count(cells, 'skipped')} ◌` : ''}</> : '·'}</button></td>;
    })}</tr>)}</tbody></table>;
}

/** How many never-run cases are listed above the groups; the rest wait behind one line (GY-4829). */
const neverListed = 10;
/** The line that unfolds those rest, under the groups' own toggle: never a category, which is one word. */
const restKey = 'more not run yet';
const inState = (members: MatrixCase[], state: ReturnType<typeof caseState>, columns: readonly MatrixColumn[]) => members.filter(entry => caseState(entry, columns) === state).length;
/** A group's line: its passing and failing cases, and its never-run ones when it has any. */
const groupCounts = (members: MatrixCase[], columns: readonly MatrixColumn[]) =>
  [`${inState(members, 'pass', columns)} passing`, `${inState(members, 'fail', columns)} failing`, ...inState(members, 'none', columns) ? [`${inState(members, 'none', columns)} not run`] : []].join(' · ');
/** One line that unfolds what follows it: a group, or the never-run cases past the first few. */
const Fold = ({ name, label, counts, width, open, toggle }: { name: string; label: string; counts?: string; width: number; open: boolean; toggle(name: string): void }) =>
  <tr className="matrix-group"><th scope="rowgroup" colSpan={width}><button type="button" className="text-button" aria-expanded={open} onClick={() => toggle(name)}>{open ? '▾' : '▸'} {label}</button>{counts ? <> <span className="muted">{counts}</span></> : null}</th></tr>;

/**
 * The environment matrix (GY-3278 AC-3), the page's default view: each E2E case by category, and
 * its latest result in each place it runs, in delivery order. A place with no record of the case
 * reads '—', neutrally, and a place where no case ran is not shown (GY-3485).
 * GY-4829: the list fits one screen. The failing cases, then the never-run ones, are listed first;
 * every group is one collapsed line with its counts that expands on click, and the search box
 * narrows the list to the cases whose name matches, folded or not.
 */
export function MatrixView({ cases, filter, setFilter, query, setQuery, expanded, toggle, openItem, showHistory, viewChips, focused = false }: { cases: MatrixCase[]; filter: MatrixFilter; setFilter(filter: MatrixFilter): void; focused?: boolean;
  query: string; setQuery(query: string): void; expanded: ReadonlySet<string>; toggle(name: string): void; openItem: OpenItem; showHistory?(id: string): void; viewChips?: React.ReactNode }) {
  const ran = matrixColumns.filter(column => cases.some(entry => entry.matrix?.[column]));
  const columns = filter.column === 'all' ? ran : [filter.column];
  const required = filter.required ?? 'all';
  const kept = cases.filter(entry => required === 'all' || (required === 'required') === !!entry.e2e?.required);
  const categories = [...new Set(cases.map(categoryOf))].sort(), grouped = categories.length > 1;
  const inCategory = kept.filter(entry => filter.category === 'all' || categoryOf(entry) === filter.category);
  const states = inCategory.map(entry => caseState(entry, columns));
  const search = query.trim().toLowerCase();
  const state = (entry: MatrixCase) => caseState(entry, columns);
  const rows = inCategory.filter(entry => (!filter.failing || state(entry) === 'fail') && (!search || `${entry.id} ${entry.title ?? ''}`.toLowerCase().includes(search)));
  const failing = rows.filter(entry => state(entry) === 'fail'), never = rows.filter(entry => state(entry) === 'none'), passing = rows.filter(entry => state(entry) === 'pass');
  const rest = never.slice(neverListed);
  const groups = [...new Set(passing.map(categoryOf))].sort();
  const row = (entry: MatrixCase) => <tr key={entry.id} data-case={entry.id}><th scope="row"><span className="mono">{entry.id}</span>{entry.title ? <small>{entry.title}</small> : null}</th>
    {columns.map(column => <Cell key={column} id={entry.id} column={column} cell={entry.matrix?.[column]} openItem={openItem} showHistory={showHistory}/>)}</tr>;
  // A search, a category picked from the coverage grid, or a feature tile (GY-4771) is a request for those cases: they show open. Everything else is one line until clicked.
  const open = (name: string) => focused || !!search || filter.category !== 'all' || expanded.has(name);
  return <>
    <p className="matrix-summary" data-summary="">{inCategory.length} {inCategory.length === 1 ? 'case' : 'cases'} · {inCategory.filter(entry => entry.e2e?.required).length} required · {states.filter(state => state === 'pass').length} passing · {states.filter(state => state === 'fail').length} failing · {states.filter(state => state === 'none').length} not run{filter.column === 'all' ? '' : ` in ${places[filter.column].label}`}</p>
    <div className="case-filters" role="group" aria-label="Filter the matrix">{viewChips}
      <Chip on={filter.failing} onClick={() => setFilter({ ...filter, failing: !filter.failing })}>Only failing</Chip>
      {(['required', 'optional'] as const).map(value => <Chip key={value} on={required === value} onClick={() => setFilter({ ...filter, required: required === value ? 'all' : value })}>{value === 'required' ? 'Required' : 'Optional'}</Chip>)}
      {(filter.category !== 'all' || filter.column !== 'all') && <Chip on onClick={() => setFilter({ ...filter, category: 'all', column: 'all' })}>{filter.category === 'all' ? 'Every category' : filter.category} in {filter.column === 'all' ? 'every place' : places[filter.column].label} ×</Chip>}
      <input type="search" aria-label="Search cases" placeholder="Search cases" value={query} onChange={event => setQuery(event.target.value)}/></div>
    {rows.length ? <table className="sessions-table compact-table test-matrix" aria-label="Where each case runs">
      <thead><tr><th scope="col">Case</th>{columns.map(column => <th key={column} scope="col" title={places[column].place}>{places[column].label}</th>)}</tr>
        <tr className="matrix-totals"><th scope="row">{rows.length === inCategory.length ? 'All cases' : 'Shown cases'}</th>{columns.map(column => <td key={column} data-column={column}>{tally(rows.map(entry => entry.matrix?.[column]))}</td>)}</tr></thead>
      {(failing.length > 0 || never.length > 0) && <tbody className="matrix-attention">{[...failing, ...never.slice(0, neverListed)].map(row)}</tbody>}
      {rest.length > 0 && <tbody className="matrix-rest"><Fold name={restKey} label={`${rest.length} more not run yet`} open={open(restKey)} toggle={toggle} width={columns.length + 1}/>{open(restKey) && rest.map(row)}</tbody>}
      {groups.map(category => <tbody key={category} data-category={category}><Fold name={category} label={category} counts={groupCounts(rows.filter(entry => categoryOf(entry) === category), columns)} open={open(category)} toggle={toggle} width={columns.length + 1}/>
        {open(category) && passing.filter(entry => categoryOf(entry) === category).map(row)}</tbody>)}
    </table> : <p className="muted">No test case matches {search ? 'this search' : 'this filter'}.</p>}
    {grouped && <CoverageGrid cases={kept} categories={categories} columns={ran} filter={filter} setFilter={setFilter}/>}
    <details className="matrix-help"><summary>How this works</summary><p>Trial is the merge trial, which runs an item's bound cases against its candidate merged onto main before it lands. Main is the batch gate, which runs the merged batch's cases on main's tip before anything serves it, and Served is a <code>mainworks e2e run</code> against the release this install serves. Nightly is the daily full run of every case on the last verified commit, which never blocks a merge.</p></details>
  </>;
}
function Matrix(props: Omit<Parameters<typeof MatrixView>[0], 'expanded' | 'toggle' | 'query' | 'setQuery'>) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState('');
  return <MatrixView {...props} query={query} setQuery={setQuery} expanded={expanded} toggle={name => setExpanded(current => { const next = new Set(current); if (!next.delete(name)) next.add(name); return next; })}/>;
}

const featureTone = (feature: FeatureCoverage) =>
  feature.uncovered || feature.failing > 0 ? 'fail' : feature.stale > 0 || (feature.unrun > 0 && feature.passing === 0) ? 'stale' : 'pass';

const featureSummaryText = (feature: FeatureCoverage) => {
  if (feature.uncovered) return 'Uncovered';
  const parts: string[] = [];
  if (feature.passing > 0) parts.push(`${feature.passing} passing`);
  if (feature.failing > 0) parts.push(`${feature.failing} failing`);
  if (feature.stale > 0) parts.push(`${feature.stale} stale`);
  if (feature.unrun > 0) parts.push(`${feature.unrun} unrun`);
  return `${feature.caseCount} ${feature.caseCount === 1 ? 'case' : 'cases'} · ${parts.join(' · ')}`;
};

/**
 * GY-4771: Product E2E coverage map above the case list — Contract Outcomes strip, Freshness bar,
 * and clickable Feature Coverage tiles that filter the cases below.
 */
function CoverageOverview({ coverage, selectedFeature, onSelectFeature }: { coverage: CoverageSummary; selectedFeature: string | null; onSelectFeature(name: string | null): void }) {
  const { features, outcomes, freshness, blindSpots } = coverage;
  if (!features.length && !outcomes.length) return null;
  const totalFreshness = freshness.fresh + freshness.recent + freshness.stale + freshness.failingOrNever;
  const passingOutcomes = outcomes.filter(outcome => outcome.status === 'pass').length;
  const coveredFeatures = features.filter(feature => !feature.uncovered).length;
  return <section className="coverage-overview panel" aria-label="Coverage overview">
    {outcomes.length > 0 && <div className="outcomes-strip" role="region" aria-label="Contract outcomes">
      <div className="coverage-heading"><strong>Contract outcomes</strong> <span className="muted">{passingOutcomes}/{outcomes.length} passing</span></div>
      <div className="outcomes-list">{outcomes.map(outcome => {
        const mark = outcome.status === 'pass' ? '✓' : outcome.status === 'fail' ? '×' : '○';
        const tone = outcome.status === 'pass' ? 'pass' : outcome.status === 'fail' ? 'fail' : 'none';
        return <span key={outcome.id} data-outcome={outcome.id} className={`outcome-pill result-${tone}`} title={`${outcome.passing} passing, ${outcome.failing} failing, ${outcome.unrun} unrun`}>
          <span aria-hidden="true">{mark}</span> {outcome.title}
        </span>;
      })}</div>
    </div>}
    {totalFreshness > 0 && <div className="freshness-bar" role="region" aria-label="Coverage freshness">
      <div className="coverage-heading"><strong>Freshness</strong> <span className="muted">{freshness.fresh} &lt;24h · {freshness.recent} 1–7d · {freshness.stale} stale &gt;7d · {freshness.failingOrNever} failing or never</span></div>
      <div className="freshness-track" aria-hidden="true">
        {freshness.fresh > 0 && <span className="freshness-seg seg-fresh" data-freshness="fresh" style={{ flexGrow: freshness.fresh }}/>}
        {freshness.recent > 0 && <span className="freshness-seg seg-recent" data-freshness="recent" style={{ flexGrow: freshness.recent }}/>}
        {freshness.stale > 0 && <span className="freshness-seg seg-stale" data-freshness="stale" style={{ flexGrow: freshness.stale }}/>}
        {freshness.failingOrNever > 0 && <span className="freshness-seg seg-fail" data-freshness="failingOrNever" style={{ flexGrow: freshness.failingOrNever }}/>}
      </div>
    </div>}
    {features.length > 0 && <div className="feature-coverage" role="region" aria-label="Feature coverage">
      <div className="coverage-heading"><strong>Feature coverage</strong> <span className="muted">{coveredFeatures}/{features.length} covered{blindSpots.length > 0 ? ` · ${blindSpots.length} blind ${blindSpots.length === 1 ? 'spot' : 'spots'}` : ''}</span></div>
      <div className="feature-tiles">{features.map(feature => {
        const active = selectedFeature === feature.name;
        const tone = featureTone(feature);
        return <button key={feature.name} type="button" data-feature={feature.name} aria-pressed={active}
          className={`feature-tile tone-${tone}${active ? ' active' : ''}`}
          onClick={() => onSelectFeature(active ? null : feature.name)}>
          <span className="feature-tile-top"><span className="feature-name">{feature.name}</span><span className="feature-depth">{feature.proofDepth}</span></span>
          <span className={`feature-status${feature.uncovered ? ' result-fail' : ''}`}>{featureSummaryText(feature)}</span>
        </button>;
      })}</div>
    </div>}
  </section>;
}

/** The page as rendered from one read, so it can be drawn and tested without the network. */
export function TestsView({ compact = false, data, error, loading, filter, setFilter, item = '', setItem = () => {}, view = 'matrix', setTestsView = () => {}, matrix = allPlaces, setMatrix = () => {}, selectedFeature = null, setSelectedFeature = () => {}, retry, api, token, canEdit, setView, openItem }: { data: TestsData | null; error: string; loading: boolean; filter: Filter; setFilter(filter: Filter): void; item?: string; setItem?(item: string): void;
  view?: TestsViewMode; setTestsView?(view: TestsViewMode): void; matrix?: MatrixFilter; setMatrix?(filter: MatrixFilter): void; selectedFeature?: string | null; setSelectedFeature?(feature: string | null): void; retry(): void; api: (path: string) => Promise<any>; token?: string; canEdit: boolean; setView?: (view: string) => void; openItem?: (id: string) => void; compact?: boolean }) {
  // GY-5617: the list names each item by key; its id and stage are joined here from the list's one table of items.
  const items = data?.items ?? {}, linked = (key: string, criteria: string[]): Linked => ({ key, id: items[key]?.id ?? '', stage: items[key]?.stage ?? '', criteria });
  const cases: ListedCase[] = (data?.cases ?? []).map(entry => ({ ...entry, links: entry.links.map(key => linked(key, [])) }));
  const manual: ListedProof[] = (data?.manual ?? []).map(proof => ({ ...proof, link: linked(proof.key, proof.criteria) }));
  const activeFeature = selectedFeature ? data?.coverage?.features.find(f => f.name === selectedFeature) ?? null : null;
  const featureCaseIds = activeFeature ? new Set(activeFeature.cases) : null;
  const inFeature = (entry: ListedCase) => !featureCaseIds || featureCaseIds.has(entry.id);
  const query = item.trim().toLowerCase();
  const forItem = (links: Linked[]) => !query || links.some(link => link.key.toLowerCase().includes(query));
  const active = filters.find(f => f.id === filter)!;
  // GY-5617: a matrix cell opens its case's runs. The list narrows to that case with its History open, behind a chip that brings the list back.
  const [requested, setRequested] = useState<string | null>(null);
  const showHistory = (id: string) => { setFilter('all'); setItem(''); setRequested(id); setTestsView('cases'); };
  const switchView = (next: TestsViewMode) => { setRequested(null); setTestsView(next); };
  const shown = cases.filter(entry => (!requested || entry.id === requested) && inFeature(entry) && active.keep(entry) && forItem(entry.links)).sort((a, b) => caseRank(a) - caseRank(b));
  const proofs = manual.filter(proof => active.keepProof(proof) && forItem([proof.link])).sort((a, b) => proofRank(a) - proofRank(b));
  const [visible, unbuilt] = [shown.filter(entry => !notBuilt(entry)), shown.filter(notBuilt)];
  const [visibleProofs, unbuiltProofs] = [proofs.filter(proof => proof.record || !inBacklog([proof.link])), proofs.filter(proof => !proof.record && inBacklog([proof.link]))];
  const count = (id: Filter) => { const f = filters.find(entry => entry.id === id)!; return cases.filter(entry => inFeature(entry) && f.keep(entry)).length + manual.filter(f.keepProof).length; };
  // GY-3559: the headline counts failing cases exactly as the matrix summary does, over the same cases.
  const allMatrixCases = cases.filter(entry => !notBuilt(entry));
  const matrixCases = allMatrixCases.filter(inFeature);
  const total = cases.length + manual.length, failing = allMatrixCases.filter(entry => caseState(entry, matrixColumns) === 'fail').length, flaky = count('flaky');
  const viewChips = <>
    {([['matrix', 'Where each case runs'], ['cases', 'By item and criterion']] as const).map(([id, label]) =>
      <button key={id} type="button" className={view === id ? 'chip active' : 'chip'} aria-pressed={view === id} onClick={() => switchView(id)}>{label}</button>)}
    {activeFeature && <button type="button" className="chip active" aria-pressed={true} onClick={() => setSelectedFeature(null)}>Feature: {activeFeature.name} ×</button>}
    {requested && <button type="button" className="chip active" aria-pressed={true} onClick={() => setRequested(null)}>Case: {requested} ×</button>}
  </>;
  const latestAt = cases.map(entry => entry.latest?.at).filter((at): at is string => !!at).sort().at(-1);
  const content = <>
    {compact && canEdit && setView && <button type="button" onClick={() => setView('scenarios')}>Define test cases</button>}
    {data?.coverage && <CoverageOverview coverage={data.coverage} selectedFeature={selectedFeature} onSelectFeature={setSelectedFeature}/>}
    {data && !cases.length && !manual.length && <EmptyState title="No test cases yet.">{canEdit && setView ? 'Add the first one with Define test cases; its runs show here.' : 'Cases show here once the owner adds the first one.'}<MoreDetails summary="From the repository">Add a case as <code>e2e/cases/ID.json</code>; <code>mainworks e2e run</code> records its runs here.</MoreDetails></EmptyState>}
    {view === 'matrix' && (cases.length > 0 || manual.length > 0) && <Matrix cases={matrixCases} focused={!!activeFeature} filter={matrix} setFilter={setMatrix} openItem={openItem} showHistory={showHistory} viewChips={viewChips}/>}
    {view === 'cases' && (cases.length > 0 || manual.length > 0) && <>
      <div className="case-filters" role="group" aria-label="Filter test cases">{viewChips}{filters.map(f => <button key={f.id} type="button" className={filter === f.id ? 'chip active' : 'chip'} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label} <span className="count">{count(f.id)}</span></button>)}
        <input type="search" aria-label="Filter by item" placeholder="Filter by item key" value={item} onChange={event => setItem(event.target.value)}/></div>
      <p className="muted">Failing first, then flaky. Flaky: passed and failed on the same commit, or changed result twice or more in its last {data!.window} runs. Pass rate is over those runs. Skipped runs count as neither. E2E cases live in <code>e2e/cases/</code>; <code>mainworks e2e run</code> records their runs.</p>
      {visible.length > 0 && <Paged key={`${filter}:${item}:${activeFeature?.name ?? ''}`} total={visible.length}>{limit => <CaseTable cases={visible.slice(0, limit)} label="Test cases" opened={requested} api={api} token={token} openItem={openItem}/>}</Paged>}
      {unbuilt.length > 0 && <details className="unbuilt-proofs"><summary>{folded(unbuilt.length)}</summary><Paged key={`${filter}:${item}:${activeFeature?.name ?? ''}`} total={unbuilt.length}>{limit => <CaseTable cases={unbuilt.slice(0, limit)} label="Test cases of items not built yet" api={api} token={token} openItem={openItem}/>}</Paged></details>}
      {!shown.length && <p className="muted">No test case matches this filter.</p>}
      {!compact && manual.length > 0 && <section className="panel" aria-label="Manual and judged proofs"><h2>Manual and judged proofs</h2>
        {visibleProofs.length > 0 && <ProofTable proofs={visibleProofs} label="Manual and judged proofs" openItem={openItem} api={api}/>}
        {unbuiltProofs.length > 0 && <details className="unbuilt-proofs"><summary>{folded(unbuiltProofs.length)}</summary><ProofTable proofs={unbuiltProofs} label="Manual proofs of items not built yet" openItem={openItem} api={api}/></details>}
        {!proofs.length && <p className="muted">No manual proof matches this filter.</p>}</section>}
    </>}
  </>;
  return <section className="tests-page" aria-label="Tests">
    {!compact && <PageHeader title="Tests" fact={data ? total ? `${failing ? `${failing} failing` : 'Nothing failing'}${flaky ? ` · ${flaky} flaky` : ''} · ${total} ${total === 1 ? 'proof' : 'proofs'} tracked.` : 'Nothing is tested yet.' : error ? 'Tests could not be read.' : 'Reading tests…'}
      actions={canEdit && setView && <button type="button" onClick={() => setView('scenarios')}>Define test cases</button>}/> }
    {error && <div role="alert" className="notice danger">{error} <button type="button" disabled={loading} onClick={retry}>Retry loading tests</button>{data ? <p>Previously loaded results are shown; they may be stale.</p> : null}</div>}
    {loading && !data && <p role="status">Loading tests…</p>}
    {compact ? <details className="delivery-row"><summary><strong>Latest test runs</strong><span>{data ? failing ? `${failing} failing` : `${total} proofs` : error ? 'Unavailable' : 'Loading'} · {latestAt ? ago(latestAt) : '—'}</span></summary>{content}</details> : content}
    {data?.environments?.length ? <WhereTestsRun compact={compact} environments={data.environments}/> : null}
    {compact && <details className="delivery-row"><summary><strong>Manual and judged proofs</strong><span>{data ? `${manual.length} proofs` : error ? 'Unavailable' : 'Loading'} · —</span></summary>{manual.length ? <ProofTable proofs={manual} label="Manual and judged proofs" openItem={openItem} api={api}/> : <p>No proofs yet.</p>}</details>}
  </section>;
}

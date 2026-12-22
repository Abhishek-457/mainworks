import './goals.css';
import { useEffect, useState, type ReactNode } from 'react';
import { referenceStateWords, type GoalReference, type ReferenceDecision } from '../../src/model/goal-reference';
import type { Work } from '../../src/model';
import { formatAge, formatDuration } from '../../src/model/duration';
import { plainStage, serveView } from '../../src/model/plain-stage';
import { flowTarget, reworkCauses } from '../../src/flow-numbers';
import type { FlowReport } from '../../src/server/flow';
import { flowReport } from '../flow';
import { useReadOnMerge } from '../read-on-merge';
import { evidenceProves } from '../../src/model/mechanical-proofs';
import { postDeployProof, postDeployProofPrefix } from '../../src/model/post-merge-proofs';
import { releaseView, verifiedLive, type ReleaseView } from '../../src/model/release';
import { goalAnchor, goalEvidence, goalItems, goalReviewLine, goalReviewOn, goalReviewStands } from '../../src/model/goal-review';
import { seamLines } from '../../src/model/goal-seam';
import { EmptyState, MoreDetails, PageHeader } from '../components/page-layout';
import StatusBadge from '../components/status-badge';
import { Agent } from '../fun';
import { ProductScreenshot } from './work-details';
import type { Dashboard } from './dashboard';

/** Default rows before a list expands; any longer list shows this many and a count. */
const preview = 5;
/** The most items a goal panel lists once expanded; Open in Work shows them all. */
const panelCap = 20;

/** A short list: five rows, then a count that expands to the rest. */
function ShortList({ items, label, render }: { items: string[]; label: string; render: (id: string) => ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? items : items.slice(0, preview);
  return <section className="panel goal-rows" aria-label={label}>
    <ul>{shown.map(render)}</ul>
    {items.length > preview && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${items.length - preview} more`}</button>}
  </section>;
}

/**
 * GY-4953, GY-4956: the Goals destination. Each open goal is one row: its name and how many of its
 * changes are verified live. A row opens the goal: its target, verified live and the outcome check as
 * two separate facts, its reference design when it carries one (GY-5107), and its items with their
 * status.
 */
export default function GoalsPage(dashboard: Dashboard) {
  const { counts, status, setDelegating } = dashboard;
  const [open, setOpen] = useState<string | null>(null);
  // GY-5243: a goal opens from its top, however far down the list its row was; so does the list it returns to.
  useEffect(() => { window.scrollTo?.(0, 0); }, [open]);
  // GY-5348: the list is the snapshot's per-goal summary, which the server counts over every item, so the page
  // never downloads the done ones. GY-5214: delivered needs the review's verdict and every item verified live;
  // every other goal the week keeps is open (src/model/goal-review.ts).
  if (!counts) return <PageHeader title="Milestones" fact="Loading milestones…"/>;
  const listed = Object.entries(counts.goals).sort(([a], [b]) => a.localeCompare(b));
  const goals = listed.filter(([, goal]) => goal.state === 'open').map(([name]) => name);
  const delivered = listed.filter(([, goal]) => goal.state === 'delivered').map(([name]) => name);
  if (open && counts.goals[open]?.state) return <GoalPanel key={open} dashboard={dashboard} goal={open} tally={counts.goals[open]} onBack={() => setOpen(null)}/>;
  const admin = status?.actor?.role === 'admin';
  const row = (goal: string) => { const { verifiedLive: verified = 0, total, review } = counts.goals[goal]!;
    return <li key={goal}><button type="button" className="goal-row" data-goal={goal} onClick={() => setOpen(goal)}>
      <span className="goal-name">{goal}<span className="track" aria-hidden="true"><b style={{ width: `${total ? verified / total * 100 : 0}%` }}/></span></span>
      <span className="muted">{review && review !== 'Delivered' ? review : `${verified}/${total} verified live`} ›</span>
    </button></li>; };
  return <>
    <PageHeader title="Milestones" fact={`${goals.length} open · ${delivered.length} delivered`}/>
    {goals.length ? <ShortList items={goals} label="Open milestones" render={row}/>
      : <EmptyState title="No open milestones." action={admin && <button type="button" onClick={() => setDelegating(true)}>Delegate milestone</button>}/>}
    {delivered.length > 0 && <><h2 className="goal-heading">Delivered</h2><ShortList items={delivered} label="Delivered milestones" render={row}/></>}
  </>;
}

/** GY-5220: the most checks each state of a goal's outcome line names before it counts the rest. */
const namedChecks = 3;

/**
 * The outcome check of a goal whose target names no flow number. While an item stating the target as
 * one of its criteria is still open, that criterion decides: failing when a trusted check of it failed
 * on the current head, else pending. Every other goal is read by its items' delivery (`deliveryCheck`),
 * so Met means the same for each: every item is live and each post-deploy check passed. Verified live is
 * the separate delivery fact. GY-5427: and Met only once a passing goal review ran after the outcome last
 * changed and named a reading taken after the last item went live (GY-5430; `line`, the goal's review line, reads
 * Delivered); else Failing on its shortfalls, or Not yet reviewed.
 */
export function outcomeCheck(items: Work[], target: string | null, release: ReleaseView, line: string | null): string {
  const wanted = target?.trim().toLowerCase();
  const carrying = wanted ? items.filter(w => w.criteria.some(ac => ac.text.trim().toLowerCase() === wanted)) : [];
  if (carrying.some(w => w.stage !== 'done')) {
    const failing = carrying.some(w => w.criteria.filter(ac => ac.text.trim().toLowerCase() === wanted).some(ac => ac.proofs.some(proof =>
      w.evidence?.findLast(e => e.proof === proof && e.trusted && e.sha === w.candidate?.sha)?.result === 'fail')));
    return failing ? 'Failing' : 'Pending';
  }
  const delivery = deliveryCheck(items, release);
  if (delivery !== 'Met' || line === 'Delivered') return delivery;
  return line?.endsWith('found') ? 'Failing' : 'Not yet reviewed';
}

/**
 * GY-5220: a goal is read by its items' delivery: Met once every item is live and each post-deploy check
 * passed, else how many items are live and which checks are failing or pending. The newest trusted record
 * of a check on its item decides; a declared check with none stands pending. Not measured only while the
 * goal has no item.
 */
export function deliveryCheck(items: Work[], release: ReleaseView): string {
  if (!items.length) return 'Not measured';
  const live = items.filter(w => verifiedLive(w, release.environment, release)).length;
  const owed = new Map<string, 'Failing' | 'Pending'>();
  for (const w of items) for (const proof of new Set(w.criteria.flatMap(ac => ac.proofs).filter(postDeployProof))) {
    const newest = w.evidence?.findLast(e => e.proof === proof && e.trusted && !e.revocation && e.policyRevision === w.policyRevision);
    if (newest && evidenceProves(proof, newest)) continue;
    if (owed.get(proof) !== 'Failing') owed.set(proof, newest ? 'Failing' : 'Pending');
  }
  if (live === items.length && !owed.size) return 'Met';
  const named = (state: 'Failing' | 'Pending') => {
    const checks = [...owed].filter(([, how]) => how === state).map(([proof]) => proof.slice(postDeployProofPrefix.length));
    return checks.length ? `${state}: ${checks.slice(0, namedChecks).join(', ')}${checks.length > namedChecks ? ` + ${checks.length - namedChecks} more` : ''}` : null;
  };
  return [`${live} of ${items.length} live`, named('Failing'), named('Pending')].filter(Boolean).join(' · ');
}

/** GY-5177: the windows a flow outcome reads, the shorter first. */
const outcomeWindows = ['6h', '24h'] as const, windowWords = ['6 h', '24 h'] as const;

/** GY-5538: a flow outcome as the goal page shows it. */
export interface FlowOutcome {
  verdict: 'Met' | 'Failing' | 'Pending';
  /** The measure as the owner reads it, such as 'First-pass yield'. */
  name: string;
  /** Each window's figure with its unit, such as '48.6% over 6 h'; a dash where no attempt ended. */
  figures: string[];
  /** Such as 'target 70%' or 'target under 1.5'. */
  target: string;
  /** Per window, each cause that sent work back with its count, largest first (equal counts keep the flow's order), such as 'Product review 9'; empty where nothing did. */
  sentBack: string[][];
}

/**
 * GY-5177: a target naming a flow measure reads its 6 h and 24 h values; Met while both meet it, pending while a window has none.
 * GY-5538: the line names the measure, its unit and the target, and each window lists what sent work back. Null when the target
 * names no measure or no report is read.
 */
export function flowOutcome(target: string | null, flow: FlowReport | null): FlowOutcome | null {
  const bound = target ? flowTarget(target) : null;
  if (!bound || !flow) return null;
  const windows = outcomeWindows.map(key => flow[key]);
  const values = windows.map(window => bound.read(window) ?? null);
  const meets = (value: number | null) => value !== null && (bound.below ? value < bound.value : value >= bound.value);
  const shown = (value: number | null) => value === null ? '—' : `${Math.round(value * 10) / 10}${bound.unit}`;
  const verdict = values.includes(null) ? 'Pending' : values.every(meets) ? 'Met' : 'Failing';
  const cap = (text: string) => text[0].toUpperCase() + text.slice(1);
  return { verdict, name: cap(bound.name), figures: windows.map((_window, index) => `${shown(values[index])} over ${windowWords[index]}`),
    target: `target ${bound.below ? 'under ' : ''}${bound.value}${bound.unit}`,
    sentBack: windows.map(window => reworkCauses.filter(cause => window.rework[cause] > 0).sort((a, b) => window.rework[b] - window.rework[a]).map(cause => `${cap(cause)} ${window.rework[cause]}`)) };
}

/** GY-5538: the verdict's group: the dashboard's failing and success colours; a measure still being read is moving. */
const verdictGroup = { Failing: 'blocked', Met: 'shipped', Pending: 'moving' } as const;

/** GY-5538: the parts of a line, each kept whole when the line wraps, its separator travelling with it. */
function Kept({ parts }: { parts: string[] }) {
  return parts.flatMap((part, index) => [
    ...(index > 0 ? [' '] : []),
    <span key={index} className="goal-figure">{part}{index < parts.length - 1 && ' ·'}</span>,
  ]);
}

/** GY-5538: the outcome of a target naming a flow measure: its verdict as the one status badge beside its line, and under it what sent work back. */
export function FlowOutcomeCheck({ outcome }: { outcome: FlowOutcome }) {
  return <>
    <dt>Outcome check</dt>
    <dd data-fact="outcome"><StatusBadge group={verdictGroup[outcome.verdict]}>{outcome.verdict}</StatusBadge> <span data-figures>{outcome.name} <Kept parts={[...outcome.figures, outcome.target]}/></span></dd>
    <dt>Sent back</dt>
    <dd data-fact="sent-back">{outcome.sentBack.every(list => !list.length) ? 'No rework'
      : outcome.sentBack.map((list, index) => <span key={index} className="goal-window" data-window={outcomeWindows[index]}>{windowWords[index]}: {list.length ? <Kept parts={list}/> : 'No rework'}</span>)}</dd>
  </>;
}

function GoalPanel({ dashboard, goal, tally, onBack }: { dashboard: Dashboard; goal: string; tally: { shipped: number; total: number; verifiedLive?: number; review?: string | null }; onBack(): void }) {
  const { status, observedAt, api, setSelected, setQuery, setView } = dashboard;
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  // GY-5348: the goal's own done items, read again when a delivery lands; the open ones are the snapshot's.
  // GY-5455: and when the goal's review line moves (a review started, or its verdict landed), so the page open says so.
  const [done, setDone] = useState<Work[] | null>(null);
  useReadOnMerge(api, `work-snapshot?view=closed&goal=${encodeURIComponent(goal)}`, `${dashboard.counts?.delivered}:${dashboard.counts?.closed}:${tally.review}`,
    (result: { work: Work[] }) => setDone(result.work), error => dashboard.setError(error.message));
  const work = [...dashboard.work, ...(done ?? []).filter(w => !dashboard.work.some(o => o.id === w.id))];
  const release = releaseView(status), serve = serveView(status);
  // The goal's items and its first — the item Delegate goal filed, titled as the goal — are the loop's own (src/model/goal-review.ts).
  const items = goalItems(work, goal), first = goalAnchor(items);
  // GY-5107: the goal's reference design, read again with each poll, so a decision the Lead records from chat shows here as it would from this page.
  const [reference, setReference] = useState<GoalReference | null>(null);
  useEffect(() => {
    let active = true;
    void api(`goal-references?goal=${encodeURIComponent(goal)}`).then((result: { references: GoalReference[] }) => { if (active) setReference(result.references[0] ?? null); }, () => {});
    return () => { active = false; };
  }, [goal, api, observedAt]);
  const [target, setTarget] = useState<string | null>(null);
  const [seam, setSeam] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  // GY-5427: the anchor is read once the goal's done items are in, so Target is the goal's own outcome, not an open item's why.
  const ready = done !== null;
  useEffect(() => {
    if (!ready || !first) return;
    let active = true;
    void api(`work/${encodeURIComponent(first.key)}`).then((item: Work) => {
      if (active) { setTarget(item.why?.trim() || null); setSeam(item.goalSeam?.trim() || null); }
    }, () => {});
    return () => { active = false; };
  }, [ready, first?.key, first?.whyAt, api]);
  // GY-5177: the flow numbers, for a target that names one of them. GY-5456: a read never waits for the server's first report, so a failed one is read again until it has it.
  const [flow, setFlow] = useState<FlowReport | null>(null);
  useEffect(() => {
    let active = true, again: ReturnType<typeof setTimeout>;
    const read = () => flowReport(api).then((value: FlowReport) => { if (active) setFlow(value); }, () => { if (active) again = setTimeout(read, 5_000); });
    read();
    return () => { active = false; clearTimeout(again); };
  }, [api]);
  const line = goalReviewLine(work, goal, release), reviewed = goalReviewOn(work, goal);
  const evidence = goalEvidence(work, goal);
  // GY-5538: a flow outcome renders its own verdict and what sent work back; every other target is read by its items' delivery.
  const measured = flowOutcome(target, flow);
  const outcome = outcomeCheck(items, target, release, line);
  const open = items.filter(w => w.stage !== 'done');
  const merged = (w: Work) => w.delivery?.mergedAt ?? w.stageEnteredAt ?? '';
  const ordered = [...open, ...items.filter(w => w.stage === 'done').sort((a, b) => merged(b).localeCompare(merged(a)))].slice(0, panelCap);
  const listed = expanded ? ordered : ordered.slice(0, preview);
  const openInWork = () => { setQuery(goal); setView('work'); };
  if (!done) return <PageHeader title={goal} fact="Loading milestone…" actions={<button type="button" className="text-button" onClick={onBack}>← All milestones</button>}/>;
  return <>
    <PageHeader title={goal} fact={`${open.length} open · ${tally.shipped} merged`} actions={<button type="button" className="text-button" onClick={onBack}>← All milestones</button>}/>
    <section className="panel goal-panel" aria-label="Milestone">
      <dl className="goal-facts">
        <dt>Target</dt><dd>{target ?? 'Not set'}</dd>
        <dt>Verified live</dt><dd data-fact="verified">{tally.verifiedLive ?? 0} of {tally.total} changes</dd>
        {measured ? <FlowOutcomeCheck outcome={measured}/> : <><dt>Outcome check</dt><dd data-fact="outcome">{outcome}</dd></>}
        {evidence && <dd className="goal-evidence muted" data-fact="outcome-evidence" title={evidence.reading}>Read {formatAge(evidence.at, now)} ago: {evidence.reading}</dd>}
      </dl>
    </section>
    {seam && <GoalSeam seam={seam}/>}
    {reference && <ReferencePanel goal={goal} reference={reference} admin={status?.actor?.role === 'admin'} now={now} api={api} onDecided={setReference}/>}
    {(reviewed ?? first) && (reviewed?.goalReview || line) && <GoalReviewPanel dashboard={{ ...dashboard, work }} carrier={(reviewed ?? first)!} line={line} stands={goalReviewStands(work, goal)}/>}
    <section className="panel goal-rows" aria-label="Milestone items"><ul>{listed.map(w => {
      const since = Date.parse(w.stageEnteredAt ?? w.updatedAt);
      return <li key={w.id}><button type="button" className="goal-row" data-item={w.key} onClick={() => setSelected(w.id)}>
        <span className="goal-name">{w.title}</span>
        <span className="muted">{plainStage(w, now, release, serve)}{Number.isFinite(since) && ` · ${formatDuration((now - since) / 60000)}`}</span>
      </button></li>; })}</ul>
      {ordered.length > preview && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${ordered.length - preview} more`}</button>}
      <button type="button" className="text-button" onClick={openInWork}>Open in Work ›</button>
    </section>
    <MoreDetails summary="Details">
      <p>{first && `Filed as ${first.key} · `}{listed.length} of {tally.total} items listed</p>
      {evidence && <p data-fact="outcome-reading">Outcome reading, taken {evidence.at}{evidence.served && ` on build ${evidence.served.slice(0, 12)}`}: {evidence.reading}</p>}
    </MoreDetails>
  </>;
}

/** GY-5234: the goal's seam spec — where its code goes, what to reuse, what is out of scope — one line per row, as its reviewers check it. */
export function GoalSeam({ seam }: { seam: string }) {
  return <section className="panel goal-seam" aria-label="Seam spec">
    <h2>Seam spec</h2>
    <ul>{seamLines(seam).map((line, index) => <li key={index}>{line}</li>)}</ul>
  </section>;
}

/**
 * GY-5107: the goal's reference design — the picture the owner approves and product reviews judge
 * against — in a frame, with its state, Approve and Request changes, and the history of decisions.
 */
function ReferencePanel({ goal, reference, admin, now, api, onDecided }: { goal: string; reference: GoalReference; admin: boolean; now: number; api: Dashboard['api']; onDecided(reference: GoalReference): void }) {
  const [note, setNote] = useState(''), [busy, setBusy] = useState(false), [failure, setFailure] = useState('');
  const latest = reference.history.at(-1);
  const decide = async (decision: ReferenceDecision) => {
    setBusy(true); setFailure('');
    try { onDecided(await api('goal-references', { goal, decision, note: note.trim() })); setNote(''); }
    catch (error) { setFailure((error as Error).message); }
    finally { setBusy(false); }
  };
  return <section className="panel goal-reference" aria-label="Reference design">
    <div className="goal-reference-head">
      <h2>Reference design</h2>
      <span className="badge" data-reference-state={reference.state}>{referenceStateWords[reference.state]}</span>
    </div>
    <iframe className="goal-reference-frame" title={`Reference design for ${goal}`} sandbox="allow-scripts" src={`/reference/${reference.path.split('/').pop()}`}/>
    {reference.state === 'draft' && latest && <p className="muted">The reference was edited after its last decision, so it waits for a new one.</p>}
    {admin && <form className="goal-reference-decide" onSubmit={event => { event.preventDefault(); if (!busy) void decide('approved'); }}>
      <input value={note} onChange={event => setNote(event.target.value)} placeholder="What is right or wrong with it" aria-label="Note"/>
      <button type="submit" disabled={busy}>Approve</button>
      <button type="button" disabled={busy || !note.trim()} onClick={() => void decide('changes-requested')}>Request changes</button>
    </form>}
    {failure && <p role="alert" className="danger">{failure}</p>}
    {reference.history.length > 0 && <ol className="goal-reference-history" aria-label="Reference history">
      {reference.history.map(entry => <li key={entry.at} data-reference-decision={entry.decision}><strong>{referenceStateWords[entry.decision]}</strong>{entry.note && ` · ${entry.note}`} · <Agent id={entry.by}/> · {formatAge(entry.at, now)} ago</li>)}
    </ol>}
  </section>;
}

/** GY-5104: the goal review on the live install — its verdict and each shortfall with the item it filed; `carrier` is the item keeping it. GY-5618: each finding is one compact row — its item's state, its text, a thumbnail of its own screenshot; fixed findings and every screenshot fold away. */
export function GoalReviewPanel({ dashboard, carrier, line, stands }: { dashboard: Dashboard; carrier: Work; line: string | null; stands: boolean }) {
  const { token, work, setSelected, api } = dashboard;
  const review = carrier.goalReview;
  const found = review?.shortfalls.length ?? 0;
  // A finding's item may be filed under another goal, so one the page has not loaded is read on its own; until then it shows only its key.
  const [read, setRead] = useState<Record<string, Work>>({});
  const missing = (review?.shortfalls ?? []).flatMap(s => s.key && !work.some(w => w.key === s.key) ? [s.key] : []).join(' ');
  useEffect(() => {
    let active = true;
    for (const key of missing ? missing.split(' ') : []) void api(`work/${encodeURIComponent(key)}`).then((item: Work) => { if (active) setRead(was => ({ ...was, [key]: item })); }, () => {});
    return () => { active = false; };
  }, [missing, api, dashboard.observedAt]);
  // GY-5427: a review of an earlier outcome; GY-5430: or one that named no reading taken since the last item went live.
  const earlier = line === 'Not yet reviewed' && !stands, unread = line === 'Not yet reviewed' && stands;
  const rows = (review?.shortfalls ?? []).map((shortfall, index) => {
    const filed = shortfall.key ? work.find(w => w.key === shortfall.key) ?? read[shortfall.key] : undefined;
    const fixed = filed?.stage === 'done';
    return { fixed, known: !!filed, row: <li key={`${index}:${shortfall.text}`} className="goal-finding">
      <ProductScreenshot key={`${review!.at}:${shortfall.screenshot}`} item={carrier} name={shortfall.screenshot} token={token} label="Milestone review screenshot" thumb/>
      <div>
        {shortfall.key && <button type="button" className="text-button" data-item={shortfall.key} disabled={!filed} onClick={() => filed && setSelected(filed.id)}>{filed ? `${fixed ? 'Fixed' : 'Open'} · ` : ''}{shortfall.key}</button>}
        <span>{shortfall.text}</span>
      </div>
    </li> };
  });
  const open = rows.filter(r => !r.fixed), fixed = rows.filter(r => r.fixed);
  // The line counts the same open/fixed split the rows show; a finding whose item has not loaded counts as neither.
  const tally = [`${found} shortfall${found === 1 ? '' : 's'} found`, ...open.some(r => r.known) ? [`${open.filter(r => r.known).length} open`] : [], ...fixed.length ? [`${fixed.length} fixed`] : []].join(' · ');
  const findings = <>
    {open.length > 0 && <ul className="goal-shortfalls">{open.map(r => r.row)}</ul>}
    {fixed.length > 0 && <MoreDetails summary={`${fixed.length} fixed`}><ul className="goal-shortfalls">{fixed.map(r => r.row)}</ul></MoreDetails>}
    {review && review.screenshots.length > 0 && <MoreDetails summary="All screenshots"><div className="goal-screenshots">{review.screenshots.map(name => <ProductScreenshot key={`${review.at}:${name}`} item={carrier} name={name} token={token} label="Milestone review screenshot" thumb/>)}</div></MoreDetails>}
  </>;
  // GY-5427: a review of an earlier outcome stands for none; its findings fold into Details.
  return <section className="panel goal-review" aria-label="Milestone review">
    <h2>Milestone review</h2>
    <p data-fact="goal-review">{line === 'Milestone review could not run' ? 'Milestone review could not run · it runs again within the hour' : earlier ? 'Its last review judged an earlier outcome' : unread ? 'Its last review named no reading taken since the last change went live' : found && (!line || line.endsWith('found')) ? tally : line ?? 'Reviewed again once every item is live'}</p>
    {review?.state === 'could-not-run' && review.reason && <MoreDetails summary="Why it could not run"><p className="mono">{review.reason}</p></MoreDetails>}
    {earlier ? (found > 0 || !!review?.screenshots.length) && <MoreDetails summary="Review of the earlier outcome">{findings}</MoreDetails> : findings}
  </section>;
}

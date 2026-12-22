import './master.css';
import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import type { Dashboard } from './dashboard';
import { isClosed, type Work } from '../../src/model';
import { blockerSince } from '../../src/model/work';
import { itemHumanOnlyRows, parkedOnHuman, humanOnlyRefusal, openHumanOnly, recommendedFirst, type HumanRequestRow } from '../../src/model/human-request';
import { formatAge, durationMinutes, formatDuration } from '../../src/model/duration';
import { humanAsk } from '../../src/model/human-ask';
import { idempotencyKey } from '../idempotency-key';
import LiveTerminal, { type TerminalHandle } from '../components/live-terminal';
import { MoreDetails, PageHeader } from '../components/page-layout';
import ProductPage from './product';
import { SreActionList } from '../components/sre-actions';
import type { SreActionsView } from '../../src/server/routes/sre-actions';
import { leadLoadText, reactiveSplitText, type LeadLoad } from '../../src/flow-numbers';
import { flowReport } from '../flow';
import { deliveredEntries, queuedLines, readQueue, shownHistory, writeQueue, type QueuedMessage } from '../lead-queue';
import { goalOrder, leadFeed, ledgerKinds, typedWords, type FeedDecision, type FeedRepair, type LeadEntry, type HeldRow, type LedgerRow, type NotMovingRow, type RegistryRow, type TypedLine } from '../lead-feed';

type Message = { id: number; from: string; to?: string; source?: string; thread: string; text: string; at: string; replies: { id: number; by: string; text: string; at: string }[] };
type Entry = { id: number; who: string; text: string; at: string };
type MasterTab = 'conversation' | 'live' | 'history' | 'product' | 'messages';

// The page answers to #lead and to its old address #master (GY-3598), each with its tab after a slash;
// the old Product page's #product opens the Product tab (GY-4958).
export function masterTabFromHash(hash: string): MasterTab {
  if (hash === '#product') return 'product';
  return (/^#(?:master|lead)\/(live|history|product|messages)$/.exec(hash)?.[1] as MasterTab | undefined) ?? 'conversation';
}

/** GY-3345: messages between this Lead and other installs' Leads, one thread per conversation, oldest entry first. */
export function messageThreads(messages: Message[]) {
  const threads = new Map<string, { peer: string; entries: Entry[] }>();
  for (const message of messages) {
    const from = message.source ?? message.from;
    const thread = threads.get(message.thread) ?? { peer: message.to ?? from, entries: [] };
    thread.entries.push({ id: message.id, who: message.to ? 'Lead' : from, text: message.text, at: message.at },
      ...message.replies.map(reply => ({ id: reply.id, who: 'Lead', text: reply.text, at: reply.at })));
    threads.set(message.thread, thread);
  }
  return [...threads.values()].map(thread => ({ ...thread, entries: thread.entries.sort((a, b) => a.id - b.id) }))
    .sort((a, b) => b.entries.at(-1)!.id - a.entries.at(-1)!.id);
}

/**
 * GY-3394: the blockers the Lead owes — every standing worker blocker that is not the owner's,
 * longest wait first, with how long each has stood. The same reading `master status` carries as
 * attention: a blocker is the Lead's however long it waits, never the owner's.
 */
const isHeldWithReason = (item: Pick<Work, 'hold' | 'holdReason'>) => Boolean(item.hold && item.holdReason?.trim());

export function masterOwes(work: Work[], now: number) {
  return work.filter(item => item.stage !== 'done' && !isClosed(item) && !isHeldWithReason(item) && item.blocker && !parkedOnHuman(item))
    .map(item => ({ id: item.id, key: item.key, title: item.title, blocker: item.blocker!, since: blockerSince(item) }))
    .sort((a, b) => (b.since ?? 0) - (a.since ?? 0));
}

/** The Lead's live session as its terminal last reported it: null until the plane answers. */
type Pane = { session: { state: string; since?: string | null; pane?: string | null } | null; mode: string; reason: string };

/** The status line's one reading of the Lead's session: what it is doing, and for how long. */
export function leadStatus(pane: Pane, now: number): { words: string; age: string | null; state: string } {
  const { session } = pane;
  if (pane.mode === 'refused') return { words: pane.reason || 'Not available: sign in, and check the session still has a pane.', age: null, state: 'refused' };
  const state = session?.state ?? null;
  const read = leadWords(session, now);
  return { ...read, state: state === null || state === 'reconnecting' ? 'connecting' : state };
}
function leadWords(session: { state: string; since?: string | null } | null, now: number): { words: string; age: string | null } {
  const state = session?.state ?? null;
  if (state === null || state === 'connecting' || state === 'reconnecting') return { words: 'Lead is connecting…', age: null };
  if (state === 'working') return { words: 'Lead is working', age: ageSince(session!.since, now) };
  if (state === 'idle') return { words: 'Lead is waiting for work', age: ageSince(session!.since, now) };
  if (state === 'absent') return { words: 'Lead is restarting…', age: null };
  return { words: `Lead's session: ${state}`, age: ageSince(session?.since ?? null, now) };
}
const ageSince = (since: string | null | undefined, now: number) => since && Number.isFinite(Date.parse(since)) ? formatAge(since, now) : null;

/** GY-4822: how long the page waits for a Lead session before it says the Lead is not attached. */
export const leadUnattachedAfterMs = 15_000;
/**
 * GY-4822: no Lead session reaches the page — no answer at all, or a pane that is gone. A refusal keeps
 * its cause, and so does a reading that names its own (a limited account).
 */
export function leadMissing(pane: Pane): boolean {
  if (pane.mode === 'refused' || pane.session?.pane) return false;
  const state = pane.session?.state;
  return state === undefined || state === 'connecting' || state === 'reconnecting' || state === 'absent';
}
/** GY-5172: how recently the loop must have named the Lead's pane for the page to call the Lead running. */
export const leadRunningWithinMs = 2 * 60_000;
/**
 * GY-5172: the status line before the page's terminal answers. The loop names the Lead's pane on every
 * read, so a pane named moments ago means the Lead is running; the terminal's reading replaces this
 * once it arrives. Null when the loop has not named a pane lately.
 */
export function runningStatus(lastAttached: string | null | undefined, now: number): { words: string; age: null; state: 'running' } | null {
  const since = lastAttached ? now - Date.parse(lastAttached) : Number.NaN;
  return since <= leadRunningWithinMs ? { words: 'Lead is running', age: null, state: 'running' } : null;
}
/**
 * GY-4822: the status line once no Lead session has reached the page for 15 s: the Lead is not attached
 * here, and when it last was, as the loop last named a pane. Never seen attached names no time.
 */
export function unattachedStatus(lastAttached: string | null | undefined, now: number): { words: string; age: string | null; state: 'unattached' } {
  const minutes = lastAttached ? durationMinutes(lastAttached, now) : null;
  return { words: 'Lead is not attached here', age: minutes === null ? null : minutes < 1 ? 'last attached just now' : `last attached ${formatDuration(minutes)} ago`, state: 'unattached' };
}

/** GY-5320: one plain short line for the Lead's last plan review, keeping internal keys and prompt prose inside Details. */
export function planReviewSummary(cause: string): string {
  const lines = cause.split('\n').map(line => line.trim()).filter(Boolean);
  if (!lines.length) return 'Plan reviewed';
  const summarize = (line: string) => {
    const done = /^(?:Milestone|Goal) "([^"]+)" is done\b/.exec(line);
    if (done) return `Milestone "${done[1]}" finished`;
    const stalled = /^(?:Milestone|Goal) "([^"]+)" has (\d+) open item\(s\) and none could move\b/.exec(line);
    if (stalled) return `Milestone "${stalled[1]}" stalled (${stalled[2]} open)`;
    const reactive = /^Reactive fixes are (\d+) of (\d+) merges in the last 24 hours \((\d+)%/.exec(line);
    if (reactive) return `Reactive fixes ${reactive[3]}% (${reactive[1]} of ${reactive[2]})`;
    // GY-5640: the first sentence whole; it wraps at word boundaries, never cut mid-word.
    return line.split(/\. Review the plan:|\.\s+/)[0]!.replace(/\.$/, '').trim();
  };
  const head = summarize(lines[0]!);
  return lines.length > 1 ? `${head} (+${lines.length - 1} more)` : head;
}
function planReviewAge(at: string, now: number): string {
  const minutes = durationMinutes(at, now);
  if (minutes === null) return '';
  return minutes < 1 ? 'just now' : `${formatDuration(minutes)} ago`;
}

/**
 * The Lead page (GY-3211, GY-3602): a conversation with the Lead. Its replies are cards acted on
 * where they stand — approvals answered, decisions undone or questioned, incidents and filings
 * linked to their Task — and the live terminal is one click away on the Live session tab. The
 * terminal stays mounted behind the tabs, so the session state line and the message box, which
 * types into the pane as people always have, follow the same stream the terminal shows. Blockers
 * the Lead owes stay above it (GY-3394); Needs you carries only the owner's three decisions.
 */
export default function MasterPage({ work, observedAt, token, api, setSelected, status, action, busy }: Pick<Dashboard, 'work' | 'observedAt' | 'token' | 'api' | 'setSelected' | 'action' | 'busy'> & { status?: Dashboard['status'] }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesLoaded, setMessagesLoaded] = useState(false);
  const [typed, setTyped] = useState<TypedLine[]>([]);
  const [ledger, setLedger] = useState<LedgerRow[]>([]);
  const [ledgerLoaded, setLedgerLoaded] = useState(false);
  const [registry, setRegistry] = useState<RegistryRow[]>([]);
  const [notMoving, setNotMoving] = useState<NotMovingRow[]>([]);
  const [heldFromApi, setHeldFromApi] = useState<HeldRow[]>([]);
  const [sre, setSre] = useState<SreActionsView | null>(null);
  const [load, setLoad] = useState<{ '6h'?: LeadLoad | null; '24h'?: LeadLoad | null } | null>(null);
  // GY-5596: the fixes merged in 6 and 24 hours, by source; a window with none is left out.
  const [fixes, setFixes] = useState<string[]>([]);
  const [tab, setTab] = useState<MasterTab>(() => masterTabFromHash(typeof location === 'undefined' ? '' : location.hash));
  const [draft, setDraft] = useState('');
  const [boxNote, setBoxNote] = useState('');
  const [pane, setPane] = useState<Pane>({ session: null, mode: 'connecting', reason: '' });
  // GY-4822: what was sent while no Lead session was attached, kept in this browser across reloads.
  const [queue, setQueue] = useState<QueuedMessage[]>(() => readQueue());
  const tabRefs = useRef<Partial<Record<MasterTab, HTMLButtonElement | null>>>({});
  const terminal = useRef<TerminalHandle | null>(null);
  const feed = useRef<HTMLOListElement>(null);
  const box = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onHash = () => setTab(masterTabFromHash(location.hash));
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  const refreshTyped = () => { void api('typed-input').then(body => setTyped(body.typed ?? []), () => {}); };
  const read = () => {
    refreshTyped();
    // GY-5574: the Lead machine's load against its cores over 6 and 24 hours, from the flow numbers. GY-5585: a report without a window reads as none (the page never faults on it).
    void flowReport(api).then(flow => {
      setLoad({ '6h': flow['6h']?.leadLoad, '24h': flow['24h']?.leadLoad });
      setFixes((['6h', '24h'] as const).flatMap(window => reactiveSplitText(flow[window]) ?? []));
    }, () => {});
    // `view=rows` answers with the bare event array (src/events-history.ts), not an envelope.
    void api(`events?kind=${ledgerKinds.join(',')}&payload=details&order=desc&limit=60&view=rows`).then(body => { setLedger(Array.isArray(body) ? body : []); setLedgerLoaded(true); }, () => {});
    void api('sre-actions').then(body => setSre(Array.isArray(body?.actions) ? body : null), () => {});
    void api('agent-registry/history?limit=60').then(body => setRegistry(Array.isArray(body) ? body : []), () => setRegistry([]));
    void api('not-moving').then(body => {
      setNotMoving(Array.isArray(body?.notMoving) ? body.notMoving : []);
      setHeldFromApi(Array.isArray(body?.held) ? body.held : []);
    }, () => {});
    return api('master/messages').then(body => { setMessages(body.messages ?? []); setMessagesLoaded(true); }, () => { setMessagesLoaded(true); });
  };
  useEffect(() => {
    const poll = () => { void read(); };
    poll(); const timer = setInterval(poll, 15_000);
    return () => { clearInterval(timer); };
  }, [token]);
  const threads = messageThreads(messages);
  const showMessagesTab = threads.length > 0 || (tab === 'messages' && !messagesLoaded);
  const tabs: { id: MasterTab; label: string }[] = [
    { id: 'conversation', label: 'Conversation' },
    { id: 'live', label: 'Live session' },
    { id: 'history', label: 'History' },
    { id: 'product', label: 'Product' },
    ...(showMessagesTab ? [{ id: 'messages' as const, label: 'Messages' }] : []),
  ];
  const activeTab: MasterTab = tab === 'messages' && !showMessagesTab ? 'conversation' : tab;
  const selectTab = (next: MasterTab) => {
    setTab(next);
    const hash = next === 'conversation' ? '#master' : `#master/${next}`;
    if (location.hash !== hash) history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);
  };
  const onTabKeyDown = (event: KeyboardEvent, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const next = tabs[nextIndex]!.id;
    selectTab(next);
    tabRefs.current[next]?.focus();
  };
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  const owes = masterOwes(work, now);
  // GY-4000 AC-5: Not moving replaces Blocked; merge standing blockers once, carrying each blocker reason.
  // GY-4046: items held with a reason are excluded from Not moving and shown as Held with their reason.
  const workByKey = new Map(work.map(item => [item.key, item]));
  const heldByKey = new Map<string, HeldRow & { id?: string }>();
  for (const row of heldFromApi) {
    const item = workByKey.get(row.key);
    heldByKey.set(row.key, { ...row, id: item?.id });
  }
  for (const item of work) {
    if (item.stage === 'done' || isClosed(item) || !isHeldWithReason(item) || heldByKey.has(item.key)) continue;
    heldByKey.set(item.key, { id: item.id, key: item.key, title: item.title, stage: item.stage, ageMs: 0, reason: item.holdReason!.trim() });
  }
  const held = [...heldByKey.values()].sort((a, b) => b.ageMs - a.ageMs || a.key.localeCompare(b.key));
  const heldKeys = new Set(held.map(entry => entry.key));
  const stalledByKey = new Map<string, NotMovingRow & { id?: string }>();
  for (const row of notMoving) {
    const item = workByKey.get(row.key);
    if (heldKeys.has(row.key) || (item && isHeldWithReason(item))) continue;
    stalledByKey.set(row.key, { ...row, id: item?.id, blocker: item ? (item.blocker ?? undefined) : row.blocker });
  }
  for (const entry of owes) {
    if (stalledByKey.has(entry.key) || heldKeys.has(entry.key)) continue;
    const item = workByKey.get(entry.key);
    stalledByKey.set(entry.key, { id: entry.id, key: entry.key, title: entry.title, stage: item?.stage ?? 'ready', ageMs: entry.since !== null ? Math.max(0, now - entry.since) : 0, owner: 'nobody', blocker: entry.blocker });
  }
  const stalled = [...stalledByKey.values()].sort((a, b) => b.ageMs - a.ageMs || a.key.localeCompare(b.key));
  const stalledKeys = new Set(stalled.map(entry => entry.key));
  const goals = goalOrder(work.filter(item => !stalledKeys.has(item.key) && !heldKeys.has(item.key)));
  // Who this session is, as the conversation judges it: the operator may act on anything, and everyone else watches.
  const actor = status?.actor ?? null;
  const operator = !!actor && actor.role === 'admin' && actor.sessionKind === 'human';
  const maySteer = operator;
  const watchNote = 'You are watching: people who can steer the Lead may message and act.';
  const refusalFor = (row: HumanRequestRow) => humanOnlyRefusal(row.rule, actor ?? {});
  /** A pasted screenshot goes to the Lead as an attachment, as pasting into the terminal does. */
  const attach = (files: File[]) => {
    if (!terminal.current) { setBoxNote('Not sent: the Lead pane is still loading; try again in a moment.'); return; }
    setBoxNote('Sending the image to the Lead…');
    void terminal.current.attach(files).then(sent => setBoxNote(sent ? 'Image sent to the Lead.' : 'Not sent: ' + (pane.reason || 'this session cannot type into the Lead.')));
  };
  const pasteImage = (event: ClipboardEvent) => {
    const files = [...(event.clipboardData?.files ?? [])].filter(file => file.type.startsWith('image/'));
    if (!files.length) return;
    event.preventDefault();
    attach(files);
  };
  // GY-4345: a machine whose helper cannot self-update is named in attention, with the Lead's host lines; its Needs-you row is the owner's.
  const requests = itemHumanOnlyRows([...(status?.humanOnly ?? openHumanOnly(work.map(item => ({ work: item })), now))].sort((a, b) => b.waitedMs - a.waitedMs));
  const incidents = Array.isArray(status?.production?.incidents) ? status.production.incidents : [];
  // GY-4822: after 15 s without a Lead session, connecting gives way to the truth.
  const missing = leadMissing(pane);
  const [unattachedLong, setUnattachedLong] = useState(false);
  useEffect(() => {
    setUnattachedLong(false);
    if (!missing) return;
    const timer = setTimeout(() => setUnattachedLong(true), leadUnattachedAfterMs);
    return () => clearTimeout(timer);
  }, [missing]);
  // The signed-in person's own queued lines; another account on this browser never sends them.
  const mine = queue.filter(entry => entry.who === actor?.id);
  const canType = pane.mode === 'control' && !!pane.session?.pane;
  const latestQueue = useRef(mine), latestTyped = useRef(typed);
  latestQueue.current = mine; latestTyped.current = typed;
  // The Lead attached: the lines that waited go into its pane, oldest first, a breath apart as a person
  // types them (four pastes in one instant can merge in a pane's program). A line the pane does not
  // take stays queued for the next attach.
  useEffect(() => {
    if (!canType) return;
    let live = true;
    const lines = deliveredEntries(latestQueue.current.filter(entry => !entry.delivered), latestTyped.current);
    lines.forEach((entry, index) => setTimeout(() => {
      if (!live || !terminal.current?.typeLine(entry.text)) return;
      setQueue(current => writeQueue(current.map(queued => queued.id === entry.id ? entry : queued)));
    }, index * 500));
    if (lines.length) setTimeout(() => { if (live) refreshTyped(); }, lines.length * 500 + 900);
    return () => { live = false; };
  }, [canType]);
  const entries = leadFeed({ typed: [...shownHistory(typed, mine), ...queuedLines(mine)], requests, ledger, registry, incidents: incidents as never, work });
  // GY-5421: the feed opens at the top of the Lead's latest card, else of the newest entry — never at the tail of a message taller than the feed.
  // GY-5478: that card opens the feed under a newer plan review too, so the chat beneath it is never what 'Latest update' shows first.
  useEffect(() => {
    const target = feed.current?.querySelector('[data-opens-feed]') ?? feed.current?.lastElementChild;
    if (feed.current && target) feed.current.scrollTop += target.getBoundingClientRect().top - feed.current.getBoundingClientRect().top;
  }, [entries.length, activeTab, ledgerLoaded]);
  useEffect(() => { if (activeTab === 'live') terminal.current?.focus(); }, [activeTab]);
  const prefill = (text: string) => { setDraft(text); box.current?.focus(); };
  const send = () => {
    const line = draft.trim();
    if (!line) return;
    setDraft('');
    // With no Lead session to type into, the line waits as queued: never lost, and never reading as sent.
    if (terminal.current?.typeLine(line)) { setBoxNote(''); setTimeout(refreshTyped, 900); }
    else setQueue(current => writeQueue([...current, { id: idempotencyKey(), who: actor?.id, text: line, at: new Date().toISOString() }]));
  };
  const undo = async (entry: FeedDecision) => {
    if (!entry.undo || busy) return;
    if (entry.undo.target === 'work') await action(entry.undo.workId, entry.undo.command, entry.undo.data);
    else await api('agent-registry/roles', entry.undo.body).then(() => setBoxNote(''), (error: unknown) => setBoxNote(`Not undone: ${error instanceof Error ? error.message : error}`));
    void read();
  };
  const running = missing && pane.session?.state !== 'absent' ? runningStatus(status?.setup?.leadAttachedAt, now) : null;
  const line = missing && unattachedLong ? unattachedStatus(status?.setup?.leadAttachedAt, now) : running ?? leadStatus(pane, now);
  const rawReview = status?.setup?.lastReview;
  const lastReview = rawReview && typeof rawReview.at === 'string' && typeof rawReview.cause === 'string' && rawReview.cause.trim()
    ? { at: rawReview.at as string, cause: rawReview.cause as string }
    : null;
  const reviewAge = lastReview ? planReviewAge(lastReview.at, now) : '';
  const conversation = entries.filter(entry => entry.kind !== 'approval');
  const approvals = entries.flatMap(entry => entry.kind === 'approval' ? [entry] : []);
  const recovery = conversation.filter(entry => entry.kind !== 'message').reverse();
  // GY-5421: the latest update is the Lead's own newest card or plan review, whichever is newer; never a typed line.
  // Until the Lead's events load it says so. A latest card is marked where it stands in the feed and the feed opens at it, so it shows once.
  // GY-5478: the Lead's newest card opens the feed whichever of the two is newer.
  const latest = recovery[0];
  const reviewIsLatest = ledgerLoaded && !!lastReview && (!latest || Date.parse(lastReview.at) >= latest.at);
  const latestCard = ledgerLoaded ? latest : undefined;
  /** One collapsed line with its count; open, each row is the item's title and a short status with its age. */
  const summaryList = (label: string, attribute: 'data-not-moving' | 'data-held', rows: { key: string; title: string; stage: string; ageMs: number; id?: string }[], state: (row: { stage: string }) => string) =>
    rows.length > 0 && <details className="lead-summary" {...{ [attribute]: '' }} aria-label={label}>
      <summary>{label} ({rows.length})</summary>
      <ul className="lead-rows">
        {rows.map(row => <li key={row.key}>
          {row.id ? <button type="button" className="text-button" onClick={() => setSelected(row.id!)}>{row.title}</button> : <span>{row.title}</span>}
          <span className="muted">{`${state(row)} · ${formatDuration(row.ageMs / 60_000)}`}</span>
        </li>)}
      </ul>
    </details>;
  const planReview = lastReview && <details className="lead-summary lead-plan-review" data-plan-review data-latest-update={reviewIsLatest ? '' : undefined} aria-label="Plan review">
    <summary>Plan review{reviewAge && <> · {reviewAge}</>} · {planReviewSummary(lastReview.cause)}</summary>
    <div className="lead-plan-review-cause">
      {lastReview.cause.split('\n').filter(Boolean).map((text, index) => <p key={index}>{text}</p>)}
    </div>
  </details>;
  const card = (entry: LeadEntry) => <>
    {entry.kind === 'message' && <div className="lead-message"><span className="lead-name">{entry.who}{entry.mark && <span className="lead-mark" data-lead-mark={entry.mark}>{entry.mark}</span>}</span><p>{entry.text}</p></div>}
    {entry.kind === 'approval' && <article className="lead-card approval">
      <div className="lead-kind">Needs your approval · {decisionNoun(entry.row)}</div>
      <h3>{humanAsk(entry.row.request)}</h3>
      {entry.row.request.recommendation && <p className="lead-why">Recommended: {entry.row.request.recommendation}</p>}
      <p className="muted">Waiting {formatAge(entry.row.request.at, now)}</p>
      {refusalFor(entry.row) ? <>
        <div className="lead-actions">{(choicesOf(entry.row).length ? choicesOf(entry.row) : [{ label: 'Answer', body: {} as Record<string, unknown> }]).map(choice => <button key={choice.label} type="button" disabled title={refusalFor(entry.row)!}>{choice.label}</button>)}</div>
        <p className="muted">{refusalFor(entry.row)}</p>
      </> : choicesOf(entry.row).length ? <div className="lead-actions">{choicesOf(entry.row).map(choice => <button key={choice.label} type="button" disabled={busy}
          onClick={() => choice.input === 'none' ? void action(entry.row.id, entry.row.answer.post.command, choice.body) : setSelected(entry.row.id)}>{choice.label}</button>)}</div>
        : <div className="lead-actions"><button type="button" disabled={busy} onClick={() => setSelected(entry.row.id)}>Answer in your own words</button></div>}
    </article>}
    {entry.kind === 'decision' && <article className="lead-card decision">
      <div className="lead-kind">Decision</div>
      <p className="lead-what">{entry.what}</p>
      {entry.why && <MoreDetails className="lead-why" summary="Why">{entry.why}</MoreDetails>}
      <div className="lead-actions">
        <button type="button" disabled={!maySteer || busy} title={!maySteer ? watchNote : undefined} onClick={() => prefill(`Why: ${entry.what}`)}>Ask why</button>
        <button type="button" disabled={!maySteer || busy} title={!maySteer ? watchNote : undefined} onClick={() => prefill(`Do it differently: ${entry.what}`)}>Do it differently</button>
        {entry.undo && <button type="button" disabled={busy || !maySteer} title={!maySteer ? watchNote : undefined} onClick={() => void undo(entry)}>Undo</button>}
      </div>
    </article>}
    {entry.kind === 'incident' && <article className="lead-card incident">
      <div className="lead-kind">Incident</div>
      <p className="lead-what">{entry.incident.key} {entry.incident.status === 'failed' ? 'failed to deploy' : 'is not live yet'}</p>
      <p className="lead-why">{entry.incident.reason}</p>
      <p className="muted">The Lead keeps the release line moving; you are not needed.</p>
      <div className="lead-actions"><button type="button" onClick={() => setSelected(entry.incident.workId)}>Open the Task</button></div>
    </article>}
    {entry.kind === 'task' && <article className="lead-card task">
      <div className="lead-kind">Filed</div>
      <p className="lead-what"><button type="button" className="text-button" onClick={() => setSelected(entry.item.id)}>{entry.item.title}</button></p>
    </article>}
    {entry.kind === 'repair' && <article className="lead-card repair" data-repair-verdict={entry.verdict}>
      <div className="lead-kind">Host repair · {entry.verdict === 'passed' ? 'Passed' : 'Failed'}</div>
      <p className="lead-what">{repairWhat(entry)} — {entry.step === 'deploy-restart' ? 'deploy restart' : entry.step === 'trial-image' ? 'trial image build' : entry.step} {entry.verdict === 'passed' ? 'cleared' : 'still fails, escalated to operator'}</p>
      <MoreDetails className="lead-why" summary="Details">
        <p className="muted">{entry.repairKind} on {entry.step} · Requested by {entry.requestedBy}</p>
        <p><code>{entry.command}</code></p>
        {entry.reason && <p>{entry.reason}</p>}
        {entry.outputTail && <pre className="repair-output">{entry.outputTail}</pre>}
      </MoreDetails>
    </article>}
  </>;
  return <>
    <PageHeader title="Lead" fact="Steer the Lead and act on its cards."/>
    <div className="tabs master-tabs" role="tablist" aria-label="Lead views">
      {tabs.map((entry, index) => <button
        key={entry.id}
        ref={el => { tabRefs.current[entry.id] = el; }}
        id={`master-tab-${entry.id}`}
        type="button"
        role="tab"
        className={activeTab === entry.id ? 'tab active' : 'tab'}
        aria-selected={activeTab === entry.id}
        aria-controls={`master-panel-${entry.id}`}
        tabIndex={activeTab === entry.id ? 0 : -1}
        onClick={() => selectTab(entry.id)}
        onKeyDown={event => onTabKeyDown(event, index)}
      >{entry.label}</button>)}
    </div>
    <div className="master-tabpanel" role="tabpanel" id={`master-panel-${activeTab}`} aria-labelledby={`master-tab-${activeTab}`}>
      <div className="terminal-mount" hidden={activeTab !== 'live'}>
        <LiveTerminal token={token} label="Live session"
          handle={api => { terminal.current = api; }}
          onSession={(session, mode, reason) => setPane({ session, mode, reason })}/>
      </div>
      {/* GY-4958: decisions, the latest update and the composer first; held and not-moving work one line each. */}
      {activeTab === 'conversation' && <section className="lead-conversation" aria-label="Conversation with the Lead">
        <p className="lead-status" role="status" data-lead-state={line.state}><span className="lead-dot" aria-hidden="true"/>{line.words}{line.age && <> · {line.age}</>}</p>
        {approvals.length > 0 && <details className="lead-summary" data-decisions aria-label="Decisions">
          <summary>Decisions ({approvals.length})</summary>
          <ol className="lead-decision-cards">{approvals.map(entry => <li key={entry.row.id + entry.row.request.at} className="lead-entry" data-kind="approval">{card(entry)}</li>)}</ol>
        </details>}
        <h3 className="lead-heading">Latest update</h3>
        {!ledgerLoaded ? <p className="lead-latest muted" data-latest-update>Loading the Lead's latest update…</p>
          : reviewIsLatest ? planReview
          : !latestCard && <p className="lead-latest muted" data-latest-update>Nothing yet: the Lead's decisions and plan reviews show here.</p>}
        <ol className="lead-feed" ref={feed} aria-label="Lead conversation, newest last">
          {conversation.map((entry, index) => <li key={index} className="lead-entry" data-opens-feed={entry === latestCard ? '' : undefined} data-latest-update={entry === latestCard && !reviewIsLatest ? '' : undefined} data-kind={entry.kind} data-who={entry.kind === 'message' ? entry.who : undefined}>{card(entry)}</li>)}
        </ol>
        {maySteer ? <form className="lead-box" onSubmit={event => { event.preventDefault(); send(); }}>
          <button type="button" aria-label="Attach an image" title="Attach an image" onClick={() => fileInput.current?.click()}>＋</button>
          <input type="file" accept="image/png,image/jpeg" hidden ref={fileInput} onChange={event => { const file = event.target.files?.[0]; if (file) attach([file]); event.target.value = ''; }}/>
          <label htmlFor="lead-message" className="sr-only">Message the Lead</label>
          <input id="lead-message" ref={box} value={draft} onChange={event => setDraft(event.target.value)} onPaste={pasteImage} placeholder="Tell the Lead what to do, or paste a screenshot"/>
          <button type="submit" disabled={!draft.trim()}>Send</button>
        </form> : <p className="lead-box lead-box-note muted">{watchNote}</p>}
        {maySteer && boxNote && <p className="lead-box-note muted" role="alert">{boxNote}</p>}
        {maySteer && !boxNote && (missing && unattachedLong
          ? <p className="lead-box-note muted">Messages you send are queued in this browser and go to the Lead when it attaches.</p>
          : pane.mode !== 'control' && <p className="lead-box-note muted">{pane.reason || 'Connecting to the Lead…'}</p>)}
        {!reviewIsLatest && planReview}
        {summaryList('Not moving', 'data-not-moving', stalled, row => `${row.stage}, ${(row as NotMovingRow).owner === 'nobody' ? 'no owner' : (row as NotMovingRow).owner}`)}
        {summaryList('Held', 'data-held', held, () => 'held')}
        {(load?.['6h'] || load?.['24h']) && <p className="lead-summary lead-load muted" data-lead-load>
          {`Lead machine load: ${(['6h', '24h'] as const).flatMap(window => leadLoadText(load[window]) ? [`${leadLoadText(load[window])} over ${window === '6h' ? 6 : 24} hours`] : []).join('; ')}.`}
        </p>}
        {fixes.length > 0 && <p className="lead-summary muted" data-reactive-split>{`Fixes merged: ${fixes.join('; ')}.`}</p>}
        {/* GY-5170: the SRE's latest five actions as brief lines; History keeps the full lines with each reason. */}
        <SreActionList view={sre} now={now} brief/>
        {typeof status?.setup?.stallAlarm === 'string' && <MoreDetails className="lead-summary" summary="Status details"><p>{status.setup.stallAlarm}</p></MoreDetails>}
      </section>}
      {/* GY-4958: what the Lead did to recover, newest first, one short line each; what was typed into it below. */}
      {/* GY-5034: each SRE action, newest first, and whether the owner turned them off. */}
      {activeTab === 'history' && <SreActionList view={sre} now={now}/>}
      {activeTab === 'history' && <section className="panel lead-history" aria-label="History">
        <h2>Recovery events <span className="count">{recovery.length}</span></h2>
        {recovery.length > 0
          ? <ul className="lead-rows">{recovery.map((entry, index) => <li key={index}>{historyRow(entry, setSelected)}<span className="muted">{formatAge(new Date(entry.at).toISOString(), now)}</span></li>)}</ul>
          : <p className="muted">No recovery events yet; the Lead's decisions and repairs show here.</p>}
        {/* GY-3514: what people typed into the Lead, newest first. */}
        <MoreDetails className="typed-input" summary={`Typed into the Lead (${typed.length})`}>
          {typed.length > 0
            ? <ol>{typed.map((entry, index) => <li key={index}><b>{entry.who}</b> <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time> <code>{typedWords(entry.text)}</code></li>)}</ol>
            : <p className="muted">Nothing typed into the Lead yet; what you send shows here.</p>}
        </MoreDetails>
      </section>}
      {activeTab === 'product' && <div className="lead-product">
        <section className="panel" data-goal-order aria-label="Milestone order">
          <h2>Milestone order</h2>
          {goals.length ? <ol className="lead-rows">{goals.map(goal => <li key={goal.id}><button type="button" className="text-button" onClick={() => setSelected(goal.id)}><span data-title>{goal.title}</span></button></li>)}</ol> : <p className="muted">No open milestones; file one on Work and it shows here.</p>}
        </section>
        <ProductPage api={api}/>
      </div>}
      {activeTab === 'messages' && threads.length > 0 && <section className="panel master-messages" aria-label="Messages with other installs">
        {threads.map(thread => <article key={thread.entries[0]!.id} className="master-thread" aria-label={`Thread with ${thread.peer}`}>
          <h2>With {thread.peer}</h2>
          <ol>{thread.entries.map(entry => <li key={entry.id}><b>{entry.who}</b> <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time><p>{entry.text}</p></li>)}</ol>
        </article>)}
      </section>}
    </div>
  </>;
}

const repairWhat = (entry: FeedRepair) => entry.repairKind === 'docker-builder-prune' ? 'Pruned Docker build cache' : entry.repairKind;
/** One History row: what the Lead did, in a few words, opening its Task when it has one. */
function historyRow(entry: LeadEntry, open: (id: string) => void) {
  if (entry.kind === 'repair') return <span>{repairWhat(entry)} · {entry.verdict === 'passed' ? 'cleared' : 'failed'}</span>;
  if (entry.kind === 'incident') return <button type="button" className="text-button" onClick={() => open(entry.incident.workId)}>{entry.incident.key} · {entry.incident.status === 'failed' ? 'deploy failed' : 'not live'}</button>;
  if (entry.kind === 'task') return <button type="button" className="text-button" onClick={() => open(entry.item.id)}>Filed {entry.item.title}</button>;
  if (entry.kind === 'decision') return <span>{entry.what}</span>;
  return null;
}

/**
 * The choices an approval offers, recommended first — the request's own verb-and-object buttons.
 * A choice that needs no words answers in place; one that needs words or a secret opens the Task.
 */
function choicesOf(row: HumanRequestRow) {
  return recommendedFirst(row.choices ?? []);
}
function decisionNoun(row: HumanRequestRow): string {
  return ({ 'goals-and-priorities': 'priorities', 'money-or-accounts': 'spend', 'credentials-for-people': 'credentials' } as Record<string, string>)[row.request.kind] ?? row.request.kind;
}

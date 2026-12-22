import { PRODUCT_NAME } from '../src/model/product';
import { useState, type CSSProperties } from 'react';
import { isClosed, type Work } from '../src/model';
import { plainDuration } from '../src/pipeline-speed';
import TaskKey from './components/task-key';

/**
 * The dashboard's character (GY-3268): friendly agent names, a line about building at the top of the
 * Work page, playful empty states and a small celebration when work ships. Dashboard only — the CLI
 * and agent prompts stay plain. There is one mode (GY-3320); reduced motion stops the confetti.
 */
const NAMES = ['Ada', 'Juno', 'Pixel', 'Milo', 'Nova', 'Otto', 'Iris', 'Felix', 'Luna', 'Hugo', 'Wren', 'Theo', 'Mabel', 'Ziggy', 'Pip', 'Rosa', 'Arlo', 'Cleo', 'Basil', 'Echo',
  'Fern', 'Gus', 'Hazel', 'Indy', 'Jasper', 'Kit', 'Lark', 'Moss', 'Nico', 'Olive', 'Percy', 'Quinn', 'Ruby', 'Sage', 'Tilly', 'Umi', 'Vera', 'Wally', 'Xena', 'Yuki',
  'Zara', 'Bea', 'Cosmo', 'Dot', 'Elio', 'Flo', 'Gem', 'Hank', 'Ivy', 'Jett', 'Kai', 'Lola', 'Max', 'Nell', 'Oz', 'Poppy', 'Remy', 'Sunny', 'Toby', 'Uma',
  'Vito', 'Willa', 'Yara', 'Zed', 'Alma', 'Bram', 'Coco', 'Dex', 'Esme', 'Fitz', 'Greta', 'Hux', 'Ines', 'Jojo', 'Kip', 'Lenny', 'Mira', 'Ned', 'Opal', 'Pike',
  'Rue', 'Sol', 'Tess', 'Ugo', 'Vale', 'Wim', 'Xavi', 'Yoyo', 'Zuzu', 'Aggie', 'Bix', 'Dara', 'Eli', 'Fable', 'Gil', 'Hopper', 'Juniper', 'Koko', 'Lumen', 'Mochi'];

const isMaster = (id: string) => /master/.test(id);
/** Ids that are not an agent account: Mainworks itself and the people who run it keep their own names. */
const unnamed = (id: string) => id === 'mainworks' || /operator|admin|human/.test(id);
/** An account's friendly name: the same on every page and every install, from its id alone. A master account is always the Master. */
export function friendlyName(id: string): string | null {
  if (isMaster(id)) return 'the Master';
  if (unnamed(id)) return null;
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return NAMES[(hash >>> 0) % NAMES.length];
}
/** An account as the dashboard names it: its friendly name with the account id on hover. */
export function Agent({ id, master, detail }: { id: string; master?: boolean; detail?: string }) {
  const name = master ? 'the Master' : friendlyName(id);
  return <span className="agent" data-agent={id} title={detail ? `${id} · ${detail}` : id}>{name ?? id}</span>;
}

export const LINES = [
  'You had an idea at breakfast. It shipped before lunch.', 'Twelve agents, zero standups.', 'The backlog is just a to-do list for the crew.',
  'Write what must be true. The yard does the rest.', 'Somewhere, an agent is writing your tests. Cheerfully.', 'Ship small, ship often, sleep well.',
  'Nobody here has ever said “works on my machine.”', 'Code review at the speed of thought.', 'Every merge is a tiny celebration.',
  'Ideas in, software out.', 'The crew never asks for a status update.', 'Your criteria are the blueprint. The agents are the builders.',
  'Reviews that never wait for Monday.', 'A green check is a love letter from the future.', 'Build the thing, not the process.',
  'The yard runs while you sleep.', 'Fewer meetings, more merges.', 'Today is a good day to delete code.',
  'One goal, many hands, no handoffs.', 'The fastest code review is the one already done.', 'Coffee for you. Commits for them.',
  'Every item has a builder, a reviewer and a happy ending.', 'Proof beats promises.', 'Small changes, big days.',
  'The robots are building. You are deciding.', 'File it before you forget it. Ship it before you need it.', 'Somebody always has the next item.',
  'Main stays green. Spirits stay high.', 'Good software is a thousand small yeses.', 'From “what if” to “it’s live” in one sitting.',
  'The crew loves a clear acceptance criterion.', 'A fresh start for every change.', 'Building software is fun again.',
  // The noir voice (GY-3272): the same lines, wearing a coat.
  // GY-3962: every line is primary view, so none names a builder's tool (a worktree, a lease, a gate).
  'The rain never stops. Neither does the merge queue.', 'Somewhere a reviewer is reading your diff in the dark.',
  'Every shard of neon in this city is a green check somewhere.', 'The commit log remembers what the city forgets.',
  'Agents drift through the code like rain down a window.', 'Two merges in the night. Neither saw the other.',
  'The queue is long but the streetlights are on.', 'Ship it before the fog rolls in.',
  '“The best way to predict the future is to invent it.” — Alan Kay', '“Simplicity is prerequisite for reliability.” — Edsger Dijkstra',
  '“Make it work, make it right, make it fast.” — Kent Beck', '“Real artists ship.” — Steve Jobs', '“Done is better than perfect.” — Sheryl Sandberg',
  '“What I cannot create, I do not understand.” — Richard Feynman', '“The details are not the details. They make the design.” — Charles Eames',
];
/** The Work page header's line: a new one per page load, the next one on a tap.
 *  In Night Yard the line types itself out (GY-3272 AC-4d) — the whole text stays in the page, and
 *  a clip-path wipes it open one character step at a time; reduced motion shows it whole. */
export function BuildLine() {
  const [index, setIndex] = useState(() => Math.floor(Math.random() * LINES.length));
  const line = LINES[index];
  return <button type="button" className="build-line" title="Another one" data-decor data-build-line={index} onClick={() => setIndex(value => (value + 1) % LINES.length)}>
    <span key={index} className="typed" style={{ '--chars': line.length } as CSSProperties}>{line}</span>
  </button>;
}

/** The agent that built an item: the last implementer, or the lease holder. */
const builderOf = (w: Work) => w.implementers?.at(-1) ?? w.lease?.owner ?? null;
/** A brief confetti burst, a few dozen CSS pieces that fall once; it lasts as long as the toast it celebrates. A finished goal gets a larger one (GY-3601). None with reduced motion set. */
function Confetti({ big }: { big: boolean }) {
  const [pieces] = useState(() => typeof matchMedia !== 'function' || matchMedia('(prefers-reduced-motion: reduce)').matches ? [] : Array.from({ length: big ? 160 : 40 }, () => ({
    left: `${Math.random() * 100}%`, background: `hsl(${Math.random() * 360} 90% 60%)`, animationDelay: `${Math.random() * (big ? 1.2 : 0.4)}s`, '--drift': `${Math.random() * 200 - 100}px` }) as CSSProperties));
  return pieces.length ? <div className={big ? 'confetti big' : 'confetti'} aria-hidden="true">{pieces.map((style, n) => <i key={n} style={style}/>)}</div> : null;
}
/** How long an item took: from its Builder's claim (else its filing) to its merge; null when either is unknown. */
function buildTime(item: Work): string | null {
  const merged = Date.parse(item.delivery?.mergedAt ?? item.observation?.mergedAt ?? ''), started = Date.parse(item.lastAssignment?.claimedAt ?? item.createdAt ?? '');
  return Number.isNaN(merged) || Number.isNaN(started) ? null : plainDuration((merged - started) / 60_000);
}
/** The toast when an item goes live while the page is open: who built it, what, and how long it took, with confetti — a larger burst when it was its goal's last task. The neon pulse (GY-3272) stops under reduced motion. */
export function ShippedToast({ item, goal, onClose }: { item: Work; goal?: string | null; onClose(): void }) {
  const builder = builderOf(item), name = builder ? friendlyName(builder) ?? builder : builder, took = buildTime(item);
  return <><div className="toast pulse" aria-live="polite" data-toast={item.key} onClick={onClose}>
    <TaskKey itemKey={item.key}/>{' '}
    {builder ? <span title={builder}>{name}</span> : PRODUCT_NAME} shipped “{item.title}”{took && <> in {took}</>} 🎉{goal && <> That was the last change of “{goal}”. Its goal review is next.</>}
  </div><Confetti big={!!goal}/></>;
}
/** The goal whose last non-closed task is `item`, now that it shipped (GY-3601). */
export const finishedGoal = (item: Work, work: Work[], done: (w: Work) => boolean = w => w.stage === 'done'): string | null => {
  if (!item.goal) return null;
  const tasks = work.filter(w => w.goal === item.goal && !isClosed(w));
  return tasks.length > 0 && tasks.every(w => w.id === item.id || done(w)) ? item.goal : null;
};


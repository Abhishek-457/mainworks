import type { TypedLine } from './lead-feed';

/**
 * GY-4822: the messages the owner sent while no Lead session was attached. They wait in this browser
 * (so they survive a reload) and are typed into the Lead's pane the moment the page can type again:
 * a message sent to an absent Lead is never lost, and never reads as delivered before it is.
 */
export interface QueuedMessage {
  id: string; who: string; text: string;
  /** When the owner sent it. */
  at: string;
  /** Once it is typed into the Lead's pane: how many history lines with its who and text stood before it, so the entry knows which line it became. */
  delivered?: { baseline: number };
}
export const queueKey = 'mainworks-lead-queue';
/** A delivered entry steps aside for its history line after a day; an unsent one never ages out. */
const deliveredKeptMs = 24 * 60 * 60_000;

type QueueStorage = Pick<Storage, 'getItem' | 'setItem'>;
const attempt = <T>(read: () => T, fallback: T): T => { try { return read(); } catch { return fallback; } };
/** This browser's storage, or none where the page cannot keep any (a server render, a browser that refuses). */
const browserStorage = (): QueueStorage | undefined => attempt(() => localStorage, undefined);

export function readQueue(storage: QueueStorage | undefined = browserStorage(), now = Date.now()): QueuedMessage[] {
  const parsed = attempt(() => JSON.parse(storage?.getItem(queueKey) ?? '[]'), []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is QueuedMessage => !!entry && typeof entry.id === 'string' && typeof entry.who === 'string' && typeof entry.text === 'string' && Number.isFinite(Date.parse(entry.at))
    && (!entry.delivered || Date.parse(entry.at) > now - deliveredKeptMs));
}

export function writeQueue(queue: readonly QueuedMessage[], storage: QueueStorage | undefined = browserStorage()): QueuedMessage[] {
  attempt(() => storage?.setItem(queueKey, JSON.stringify(queue)), undefined);
  return [...queue];
}

/** The history lines the feed shows: a delivered entry hides the line it became, since the entry shows that line itself, with its mark. */
export function shownHistory(typed: readonly TypedLine[], queue: readonly QueuedMessage[]): TypedLine[] {
  const hidden = new Set<TypedLine>();
  for (const entry of queue) {
    if (!entry.delivered) continue;
    // `typed` arrives newest first; the entry's line is the (baseline)-th oldest with its who and text.
    const line = typed.filter(line => line.who === entry.who && line.text === entry.text).reverse()[entry.delivered.baseline];
    if (line) hidden.add(line);
  }
  return typed.filter(line => !hidden.has(line));
}

/**
 * The entries just typed into the Lead's pane, oldest first, each with the place its history line will
 * take: the lines with its who and text already recorded, plus the ones typed before it in this flush
 * (the same words twice are two lines, each hidden by its own entry).
 */
export function deliveredEntries(typedNow: readonly QueuedMessage[], typed: readonly TypedLine[]): QueuedMessage[] {
  const counts = new Map<string, number>();
  return typedNow.map(entry => {
    const key = JSON.stringify([entry.who, entry.text]);
    const baseline = counts.get(key) ?? typed.filter(line => line.who === entry.who && line.text === entry.text).length;
    counts.set(key, baseline + 1);
    return { ...entry, delivered: { baseline } };
  });
}

/** The queue's own lines, each marked Queued until it is typed into the Lead's pane, then Delivered. */
export const queuedLines = (queue: readonly QueuedMessage[]): (TypedLine & { mark: 'Queued' | 'Delivered' })[] =>
  queue.map(entry => ({ who: entry.who, at: entry.at, text: entry.text, mark: entry.delivered ? 'Delivered' : 'Queued' }));

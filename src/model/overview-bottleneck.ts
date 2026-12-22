// GY-5123: the Overview's one bottleneck, computed once on the server. `/api/status` serves it for the
// banner and the loop wakes the Lead with it once it has stood 30 minutes, so the owner never sees a
// problem the Lead was not woken for.
import type { Work } from './work.js';
import { isClosed } from './closure.js';
import { classify } from './board.js';
import { workState } from './work-state.js';
import { formatDuration } from './duration.js';
import { incidentsFromStatus, type StatusSnapshot } from './incidents.js';

export interface Bottleneck {
  title: string;
  /** Since when it has stood, null when unknown. */
  at: string | null;
  /** Who recovers it: the Lead, the caretaker, or the worker whose live lease holds the item. */
  owner: string;
  /** The worker id when `owner` is a live lease's worker, for the page to name it. */
  worker: string | null;
  count: number;
  /** The Overview list holding the affected work. */
  list: 'Awaiting release' | 'Held' | 'Queued' | 'Work';
  item: { id: string; key: string; title: string } | null;
  next: string;
  /** GY-5503: a release that only waits or runs wakes the Lead once per this key (the tip under check), whatever the banner's wording. */
  wakeKey?: string;
  /** GY-5601: a test machine's incident: the machine, when its away episode began and, when benched, that bench's end. */
  machine?: { host: string; episode: string; bench?: string };
}

/** The Lead is woken once a bottleneck has stood this long. */
const bottleneckWakeMs = 30 * 60_000;

const incidentNames = { 'release-check': 'Release delayed', 'not-pushed': 'Push delayed', accounts: 'Builder accounts held', 'machine-away': 'Test machine offline', 'machine-benched': 'Test machine benched', 'no-merge': 'Merges delayed', 'repeated-failure': 'Repeated failure', 'loop-failing': 'Loop stopped', login: 'Account signed out' } as const;

type Status = StatusSnapshot & { mergesPaused?: { red: string; count: number; since: string; line: string } | null } & { setup?: { stallAlarm?: string | null; cycleFailure?: string | null } | null; releaseCheck?: { since?: string; note?: string; startedAt?: string; waitedMs?: number; step?: string | null; failing?: string[]; held?: string; tip?: string; timedOut?: { times: number; step: string | null; next: string } } | null; /** GY-5698: the lead host's load or growing swap while it holds every new session. */ cpu?: { hold?: string | null } | null };

/** GY-5250: an in-flight release check that spent most of its run waiting for test slots names that wait, never a fix for main. */
export function releaseSlotWaitLine(releaseCheck: Status['releaseCheck'], now: number): string | null {
  if (!releaseCheck?.startedAt || !releaseCheck.waitedMs) return null;
  const runMs = now - Date.parse(releaseCheck.startedAt);
  if (!Number.isFinite(runMs) || runMs <= 0) return null;
  const waitedMs = Math.min(releaseCheck.waitedMs, runMs);
  const waitedMin = Math.round(waitedMs / 60_000), runMin = Math.round(runMs / 60_000);
  if (waitedMin < 1 || waitedMs * 2 <= runMs) return null;
  return `Release check waits for test slots: ${waitedMin} min of ${runMin}; builder checks hold them`;
}

/** GY-5388: what delays the release, from the release check's live step, failing checks, hold or slot wait: the banner's title suffix and the next action. */
export function releaseDelayCause(releaseCheck: Status['releaseCheck'], now: number): { cause: string; next: string; waiting?: true } {
  const step = releaseCheck?.step ?? '', failing = releaseCheck?.failing ?? [];
  // GY-5610: two timed-out runs in a row name the longest step and the upgrade that takes the gate's own fixes live; the tip's wake key keeps the banner from waking the Lead again.
  const timedOut = releaseCheck?.timedOut;
  if (timedOut) return { cause: `timed out ${timedOut.times} times in a row`, next: `${timedOut.step ? `Longest step: ${timedOut.step}. ` : ''}${timedOut.next}`, waiting: true };
  const revert = /^reverting (\S+)(?: for|, which added) (\S+?)(?:: |$)/.exec(step);
  if (revert) return { cause: `reverting ${revert[1]} for ${revert[2]}`, next: `${revert[2]} fails on main; the release check reverts ${revert[1]} so finished work can go live` };
  const bisect = /^bisecting (\S+)/.exec(step);
  if (bisect) return { cause: `bisecting ${bisect[1]}`, next: `${bisect[1]} fails on main; the release check is finding the merge that broke it` };
  if (failing.length) return { cause: `${failing.join(', ')} failing on main`, next: `Fix ${failing.join(', ')} on main so finished work can go live` };
  if (releaseCheck?.held) return { cause: 'release check held', next: releaseCheck.held };
  const slots = releaseSlotWaitLine(releaseCheck, now);
  if (slots) return { cause: 'waiting on test slots', next: slots, waiting: true };
  return { cause: 'release check still running', waiting: true, next: 'The release check is still running; finished work goes live once it passes' };
}

/**
 * `deployWait` (GY-5148) is the verified deploy the deploy watch holds just now, as one line naming the wait and its holder,
 * or null: a release delayed on that wait names it, never a fix for the release check that verified the tip.
 */
export function overviewBottleneck(status: Status, work: readonly Work[], now: number, deployWait: string | null = null): Bottleneck | null {
  const list = [...work], open = list.filter(item => item.stage !== 'done' && !isClosed(item));
  const live = (item: Work | undefined) => item?.lease && Date.parse(item.lease.expiresAt) > now ? item.lease.owner : null;
  const subject = (item: Work | undefined) => item ? { id: item.id, key: item.key, title: item.title } : null;
  const incident = incidentsFromStatus(status, list, now)[0];
  // GY-5698: while the lead host is over twice its cores or swapping, the banner says why no new session starts.
  if (status.cpu?.hold) return { title: status.cpu.hold, at: null, owner: 'Lead', worker: null, count: open.length, list: 'Queued', item: null, next: 'Nothing to do: new sessions start once the host load falls or swap stops growing' };
  // GY-5632: approved heads waiting for a red main to verify is the one line, in place of the release delay it causes.
  const paused = status.mergesPaused;
  if (paused) return { title: paused.line, at: paused.since, owner: 'Lead', worker: null, count: paused.count, list: 'Queued', item: null, next: `Fix ${paused.red} on main; the waiting heads land once the release check verifies main` };
  if (incident?.kind === 'release-check' && status.releaseCheck?.since) {
    const delay = deployWait ? null : releaseDelayCause(status.releaseCheck, now);
    return { title: delay ? `Release delayed: ${delay.cause}` : 'Release delayed', at: status.releaseCheck.since, owner: 'Lead', worker: null, count: Array.isArray(status.live?.waiting) ? status.live.waiting.length : 0, list: 'Awaiting release', item: null, next: deployWait ?? delay!.next,
      ...(delay?.waiting && status.releaseCheck.tip ? { wakeKey: `Release delayed:${status.releaseCheck.tip}` } : {}) };
  }
  // A Lead's hold is deliberate: only a real blocker on an unheld item raises the banner, aged by the oldest one.
  const groups = classify(list, now).byGroup;
  const grouped = new Map(Object.entries(groups).flatMap(([group, items]) => items.map(item => [item.id, group] as const)));
  const blocked = open.filter(item => !item.hold && workState(item, (grouped.get(item.id) ?? null) as Parameters<typeof workState>[1], now).blocked)
    .sort((a, b) => (a.blockedAt ?? a.stageEnteredAt).localeCompare(b.blockedAt ?? b.stageEnteredAt));
  if (blocked.length) {
    const first = blocked[0]!, worker = live(first);
    return { title: 'Work blocked', at: first.blockedAt ?? first.stageEnteredAt, owner: worker ? 'Builder' : 'Lead', worker, count: blocked.length, list: 'Held', item: subject(first),
      next: `Clear the blocker on ${first.key}, or hold it until the item it waits for merges` };
  }
  if (status.setup?.stallAlarm) return { title: 'Work stalled', at: null, owner: 'Lead', worker: null, count: open.length, list: 'Queued', item: null, next: status.setup.stallAlarm };
  if (!incident) return null;
  const item = list.find(entry => entry.id === incident.action?.item), worker = live(item);
  const host = status.hosts?.find(host => host.away && !host.update && incident.broke.startsWith(`Test machine ${host.host} `));
  const at = item?.stageEnteredAt ?? incident.at ?? (['machine-away', 'machine-benched'].includes(incident.kind) ? host?.since ?? host?.at ?? null : null);
  // GY-5601: a machine's wake is keyed by its bench's end or by its away episode, never by `at`, which falls back to the probe time and so moves every cycle.
  const machine = !host || !at ? {} : incident.kind === 'machine-benched' && host.bench
    ? { machine: { host: host.host, episode: at, bench: host.bench.until } }
    : incident.kind === 'machine-away' ? { machine: { host: host.host, episode: at } } : {};
  return { title: incident.title ?? incidentNames[incident.kind], at,
    owner: worker ? 'Builder' : ['accounts', 'login'].includes(incident.kind) ? 'Caretaker' : 'Lead', worker, count: open.length, list: 'Work', item: subject(item), next: incident.broke, ...machine };
}

/** The banner's line: what stands and for how long (omitting the age when no timestamp is known). */
export const bottleneckLine = (bottleneck: Pick<Bottleneck, 'title' | 'at'>, now: number) => {
  const at = bottleneck.at ? Date.parse(bottleneck.at) : NaN;
  return Number.isFinite(at) ? `${bottleneck.title} · ${formatDuration(Math.max(0, now - at) / 60000)}` : bottleneck.title;
};

/** GY-5238: an away test machine (already away 5 minutes before it shows) wakes the Lead once per episode, at once and never again while it stands; GY-5557: a benched one once per bench, after 30 minutes. */
export const onceBottleneck = (bottleneck: Pick<Bottleneck, 'title'>) => bottleneck.title === incidentNames['machine-away'] || bottleneck.title === incidentNames['machine-benched'];

/** The Lead's wake for a bottleneck that has stood 30 minutes: the banner's line, the item and the next action. Null before then. */
export function bottleneckWake(bottleneck: Bottleneck | null | undefined, now: number): string | null {
  if (!bottleneck?.at || (bottleneck.title !== incidentNames['machine-away'] && now - Date.parse(bottleneck.at) < bottleneckWakeMs)) return null;
  // GY-5557, GY-5601: a benched machine returns on its own and an offline one is the Lead's to repair, but with no work affected there is nothing for the Lead to do.
  if (onceBottleneck(bottleneck) && !bottleneck.count) return null;
  return `The Overview shows "${bottleneckLine(bottleneck, now)}"${bottleneck.item ? ` for ${bottleneck.item.key} (${bottleneck.item.title})` : ''}, ${bottleneck.count} affected. Next action: ${bottleneck.next}.`;
}

export interface MachineWakeSubject { role: 'offline' | 'bench'; host: string; /** The machine's away episode, or its bench's end. */ subject: string; detail: string; quiet?: true }
/**
 * GY-5601: the wake subjects a test machine's incident keeps in the loop's memory, one per machine and state: its away episode wakes
 * once and each of its benches once; while a bench stands the episode stays remembered, so a machine that goes offline, benched and
 * offline again wakes for each once until it is back.
 */
export function machineWakeSubjects(bottleneck: Bottleneck, wake: string | null): MachineWakeSubject[] | null {
  const machine = bottleneck.machine;
  if (!machine) return null;
  const offline: MachineWakeSubject = { role: 'offline', host: machine.host, subject: machine.episode, detail: '' };
  const bench: MachineWakeSubject = { role: 'bench', host: machine.host, subject: machine.bench ?? '', detail: '' };
  if (bottleneck.title === incidentNames['machine-away']) return wake ? [{ ...offline, detail: wake }] : [];
  return [...(wake ? [{ ...bench, detail: wake }] : []), { ...offline, quiet: true }];
}

// Concern: GY-5104 — the goal review. When a deploy makes a goal's last open item live, one review
// walks the goal's pages on the install's own running dashboard at 1280x800 and 390x844, judges them
// against the goal's stated outcome (not item criteria), and files each shortfall as an item under
// the goal. The review is kept on the goal's first item; the goal is delivered only once it finds none.
import type { Work } from './work.js';
import { isClosed } from './closure.js';
import { goalName } from './project-memory.js';
import { noRelease, servedFor, verifiedLive, type ReleaseView } from './release.js';

export const goalReviewStates = ['running', 'delivered', 'shortfalls', 'could-not-run'] as const;
export type GoalReviewState = typeof goalReviewStates[number];
/** One thing the live pages fail the goal's outcome on, with the screenshot that shows it and the item filed for it, or the open item it repeats. */
export interface GoalShortfall { text: string; screenshot: string; key?: string }
/** GY-5430: the reading the review judged the outcome on, as the live pages state it, when it was taken and on which served build. */
export interface GoalEvidence { reading: string; at: string; served?: string | null }
export interface GoalReview {
  goal: string; state: GoalReviewState; at: string;
  /** Every item of the goal delivered when the review ran (the route names them all, GY-5455), so a later deploy of an item filed for a shortfall reviews the goal again. */
  items: string[];
  /** The screenshot names kept on the goal's first item (`GET /api/work/:id/product-review/screenshots/:name`). */
  screenshots: string[];
  shortfalls: GoalShortfall[];
  /** Why the review could not run, in one line. */
  reason?: string;
  /** GY-5430: the reading it judged on; a review naming none is never delivered. */
  evidence?: GoalEvidence;
}

declare module './work.js' {
  interface Work {
    /** GY-5104: the goal review of this item's goal, kept on the goal's first item. */
    goalReview?: GoalReview | null;
    /** GY-5427: when the item's why last changed by a requirements revision; absent, it is the why it was filed with (`createdAt`). */
    whyAt?: string;
  }
}

/** The viewports every goal page is captured at. */
export const goalReviewViewports = [{ width: 1280, height: 800 }, { width: 390, height: 844 }] as const;
/** A could-not-run (or a running review the loop lost) is tried again after this long. */
export const goalReviewRetryMs = 60 * 60_000;
/** How far back a goal the loop finds already live is reviewed: the week the Goals page keeps an unreviewed goal open. */
export const goalReviewLookbackMs = 7 * 24 * 3_600_000;
export const goalShotName = (page: string, width: number) => `goal-review-${page}-${width}.png`;
/** The title every shortfall item carries: what a goal review's finding is known by, on the board and to the next review. */
export const goalReviewPrefix = 'Milestone review: ';
/** GY-5729: a finding filed before the rename, still open, is one the next review recognises as already filed. */
export const isReviewFinding = (title: string) => title.startsWith(goalReviewPrefix) || title.startsWith('Goal review: ');

/** The goal's items: every open or delivered item under it, closed ones excluded, oldest first. */
export const goalItems = (work: readonly Work[], goal: string) =>
  work.filter(item => item.goal && goalName(item.goal) === goal && !isClosed(item)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
/** The board's open items (any goal): what a goal review's finding may repeat instead of filing a draft (GY-5209), and is then noted on (GY-5461). */
export const openItems = (work: readonly Work[]) => work.filter(item => !isClosed(item) && item.stage !== 'done').map(({ id, key, title }) => ({ id, key, title }));
/** The goal's first item: the one Delegate goal filed, titled as the goal, else the oldest. It carries the outcome (its why) and the review. */
export const goalAnchor = (items: readonly Work[]): Work | undefined => items.find(item => item.goal && item.title.trim().toLowerCase() === goalName(item.goal).toLowerCase()) ?? items[0];
/** GY-5427: when the goal's outcome, its anchor's why, last changed. */
const outcomeChangedAt = (anchor: Pick<Work, 'createdAt' | 'whyAt'>) => anchor.whyAt ?? anchor.createdAt;
/**
 * Whether a review stands for a goal's items: it walked every one of them, and ran after the goal's outcome last
 * changed (GY-5427), so a review of an earlier outcome counts for none. An item closed since it ran takes nothing
 * from it; an item added since is not one it judged.
 */
const covers = (review: GoalReview, items: readonly Work[]) => {
  const anchor = goalAnchor(items);
  return items.every(item => review.items.includes(item.key)) && (!anchor || !(Date.parse(review.at) <= Date.parse(outcomeChangedAt(anchor))));
};
/** The item keeping the goal's latest review: the goal's first item when the review ran, whichever of them was closed since. */
export const goalReviewOn = (work: readonly Work[], goal: string) => work.filter(item => item.goalReview?.goal === goal).sort((a, b) => b.goalReview!.at.localeCompare(a.goalReview!.at))[0];

/**
 * GY-5430: the evidence the goal's latest review judged it on, while it stands: taken after every item went live
 * (its served time, else its merge). Null when the review recorded none, or took it before the last item went live.
 */
export function goalEvidence(work: readonly Work[], goal: string): GoalEvidence | null {
  const items = goalItems(work, goal), evidence = goalReviewOn(work, goal)?.goalReview?.evidence;
  if (!evidence || !items.length) return null;
  const live = items.map(item => Date.parse(servedFor(item, noRelease) ?? item.delivery?.mergedAt ?? ''));
  return live.every(at => Number.isFinite(at) && at <= Date.parse(evidence.at)) ? evidence : null;
}

/** Delivered: every item merged and a goal review that walked each of them found no shortfall. */
export function goalDelivered(work: readonly Work[], goal: string): boolean {
  const items = goalItems(work, goal), review = goalReviewOn(work, goal)?.goalReview;
  return !!review && review.state === 'delivered' && items.length > 0 && items.every(item => item.stage === 'done') && covers(review, items) && !!goalEvidence(work, goal);
}

/** Whether the goal's latest review walked every item after the outcome last changed (`covers`), whatever its reading. */
export const goalReviewStands = (work: readonly Work[], goal: string) => {
  const review = goalReviewOn(work, goal)?.goalReview, items = goalItems(work, goal);
  return !!review && covers(review, items);
};

/** GY-5104: open while an item is, and after the last merge until the goal review delivers it — unless it merged before the week the loop reviews. */
export function goalOpen(work: readonly Work[], goal: string, now: number): boolean {
  const items = goalItems(work, goal);
  if (items.some(w => w.stage !== 'done')) return true;
  return !!goalReviewOn(work, goal) || items.some(w => now - Date.parse(w.delivery?.mergedAt ?? w.stageEnteredAt ?? w.updatedAt) < goalReviewLookbackMs);
}

/**
 * What the Goals page says of a goal whose items are all merged, or null while any is open. Short enough
 * for a row; why a review could not run is the review's own reason (`GoalReview.reason`).
 * GY-5455: a review that walked every item stands, and reads as its own state from the moment it starts. Until one
 * has, the line reads what is served: a change the served commit lacks is what the goal waits for; once every change is
 * served, the loop starts a review within the hour. GY-5427: a review older than the goal's outcome reads Not yet reviewed.
 */
export function goalReviewLine(work: readonly Work[], goal: string, release: ReleaseView = noRelease): string | null {
  const items = goalItems(work, goal);
  if (!items.length || items.some(item => item.stage !== 'done')) return null;
  const review = goalReviewOn(work, goal)?.goalReview;
  if (review && covers(review, items)) {
    if (review.state === 'running') return 'Milestone review running';
    if (review.state === 'could-not-run') return 'Milestone review could not run';
    if (review.state === 'shortfalls') return `${review.shortfalls.length} shortfall${review.shortfalls.length === 1 ? '' : 's'} found`;
    // GY-5430: a passing review stands only on a reading taken after the last item went live.
    return goalEvidence(work, goal) ? 'Delivered' : 'Not yet reviewed';
  }
  if (review && items.every(item => review.items.includes(item.key))) return 'Not yet reviewed';
  return items.some(item => !verifiedLive(item, release.environment, release)) ? 'Milestone review waits for the deploy' : 'Milestone review starts within the hour';
}

/** The goals whose every item is merged and one of which this deploy newly serves: the goals it made live. */
export function goalsMadeLive(work: readonly Work[], newlyServed: ReadonlySet<string>): string[] {
  const goals = [...new Set(work.flatMap(item => item.goal && !isClosed(item) && item.delivery?.mergeSha && newlyServed.has(item.delivery.mergeSha) ? [goalName(item.goal)] : []))];
  return goals.filter(goal => goalItems(work, goal).every(item => item.stage === 'done' && item.delivery?.mergeSha));
}

/**
 * The goals a deploy made live (`pending`, kept on the loop's cursor) and what each owes: `due` when every
 * item is merged and no review that walked each of them is running or settled — or one could not run, or was
 * lost while running, an hour ago — and `settled` once such a review stands (a passing one on a reading, GY-5430), or an item reopened the goal.
 */
export function goalReviewsOwed(work: readonly Work[], pending: readonly string[], now: number): { due: { goal: string; anchor: Work; items: Work[] }[]; settled: string[] } {
  const due: { goal: string; anchor: Work; items: Work[] }[] = [], settled: string[] = [];
  for (const goal of pending) {
    const items = goalItems(work, goal), anchor = goalAnchor(items);
    if (!anchor || items.some(item => item.stage !== 'done')) { settled.push(goal); continue; }
    const standing = goalReviewOn(work, goal)?.goalReview;
    const review = standing && covers(standing, items) ? standing : null;
    // GY-5430: a passing review settles the goal only on a reading taken after its last item went live; one without is owed again.
    if ((review?.state === 'delivered' && goalEvidence(work, goal)) || review?.state === 'shortfalls') settled.push(goal);
    else if (!review || now - Date.parse(review.at) >= goalReviewRetryMs) due.push({ goal, anchor, items });
  }
  return { due, settled };
}

/** GY-5430: the goals whose latest review passed every item without a reading that stands (none, or one taken before an item went live): each owes a review again. */
export const goalsUnread = (work: readonly Work[]) =>
  [...new Set(work.flatMap(item => item.goalReview?.state === 'delivered' ? [item.goalReview.goal] : []))]
    .filter(goal => goalReviewOn(work, goal)?.goalReview?.state === 'delivered' && goalReviewStands(work, goal) && !goalEvidence(work, goal));

/** The dashboard pages a goal review opens: the goal on the Goals page, and each page its outcome or items name. */
const namedPages: Record<string, RegExp> = { map: /\bmap\b/i, work: /\bwork page\b/i, home: /\bhome\b/i, releases: /\breleases?\b/i, tests: /\btests? page\b/i, product: /\bproduct page\b/i, settings: /\bsettings\b/i, lead: /\blead\b/i, 'needs-you': /\bneeds you\b/i, scenarios: /\bscenarios?\b/i };
export function goalPages(goal: string, outcome: string | null, items: readonly Pick<Work, 'title'>[]): string[] {
  const text = [goal, outcome ?? '', ...items.map(item => item.title)].join('\n');
  return ['goals', ...Object.entries(namedPages).filter(([, pattern]) => pattern.test(text)).map(([page]) => page)].slice(0, 4);
}

/** The judge's request: the outcome, the items, the screenshots (each with what the capture measured of its page) — one JSON answer naming each shortfall and its screenshot. */
export function goalReviewPrompt(input: { goal: string; outcome: string | null; items: readonly Pick<Work, 'key' | 'title'>[]; open: readonly Pick<Work, 'key' | 'title'>[]; url: string; shots: readonly { name: string; path: string; note?: string }[] }): string {
  // GY-5461: the findings a goal review already filed come first, one a line by key and title; every other open item follows.
  const filed = input.open.filter(item => isReviewFinding(item.title)), other = input.open.filter(item => !isReviewFinding(item.title));
  return [
    `You are the milestone reviewer for the milestone "${input.goal}". Every item of the milestone is live on the install's running dashboard at ${input.url}, with its own repository and data.`,
    `The milestone's stated outcome: ${input.outcome ?? input.goal}`,
    `Its items: ${input.items.map(item => `${item.key} ${item.title}`).join('; ')}.`,
    'Judge the live pages as their owner would use them, on these screenshots (each beside a .txt of the page text). Read every screenshot:',
    ...input.shots.map(shot => `- ${shot.name}: ${shot.path}${shot.note ? ` (${shot.note})` : ''}`),
    'A shortfall is a defect a person meets on a captured page: text unreadable, cut off or cramped, a page that scrolls sideways, wrong or contradictory data, or a broken control. Name each on the screenshot that shows it.',
    'None of these is a shortfall, so file none of them: a page you have no screenshot of; an outcome metric that reads failing (that goes in the reading); the milestone\'s own Target or outcome text; a page that does not display evidence the outcome holds.',
    ...(filed.length ? [
      'Findings a milestone review already filed, still open. The panel is the same for every milestone, so a fault one of these names can show on your milestone\'s page too. When your finding is the same fault, name its key as "repeats": it is noted on that item with your milestone and screenshot instead of filed again:',
      ...filed.map(item => `- ${item.key} ${item.title}`),
    ] : []),
    ...(other.length ? [`Open items already filed (any goal): ${other.map(item => `${item.key} ${item.title}`).join('; ')}.`] : []),
    'Name the reading on these pages that shows whether the outcome holds, as the page states it: a count, a time, an account (for example "0 Not logged in exits since 13:40Z; held: claude-d"). Leave it empty when no page shows one: the milestone is then not delivered.',
    `Answer with one JSON object, the last thing you print: {"reading": "the reading, at most 200 characters", "shortfalls": [{"finding": "one plain sentence: the defect and the page it is on", "screenshot": "the screenshot name that shows it"${input.open.length ? ', "repeats": "the key of the open item above this finding repeats; omit it when none does"' : ''}}]}. Leave shortfalls empty when no captured page has such a defect.`,
  ].join('\n');
}

/** The judge's JSON answer: the last object it prints that starts with "reading" or "shortfalls". */
function answerOf(output: string): { shortfalls?: unknown; reading?: unknown } {
  const from = [...output.matchAll(/\{\s*"(?:shortfalls|reading)"/g)].at(-1)?.index ?? -1, to = output.lastIndexOf('}');
  try { return from < 0 ? {} : JSON.parse(output.slice(from, to + 1)); }
  catch { throw new Error('the milestone reviewer answered no {"shortfalls": [...]} JSON object'); }
}

/** GY-5430: the reading the judge names, or null when it names none. */
export function parseGoalReading(output: string): string | null {
  const reading = answerOf(output).reading;
  return typeof reading === 'string' && reading.trim() ? reading.trim().slice(0, 300) : null;
}

/** The answer's shortfalls; a screenshot it names that was not captured is replaced by the first one taken, and a finding repeating one of the `open` keys carries that key. */
export function parseGoalReviewAnswer(output: string, shots: readonly string[], open: readonly string[] = []): GoalShortfall[] {
  const parsed = answerOf(output);
  if (!Array.isArray(parsed.shortfalls)) throw new Error('the milestone reviewer\'s answer has no shortfalls list');
  return parsed.shortfalls.flatMap((entry: any) => typeof entry?.finding === 'string' && entry.finding.trim()
    ? [{ text: entry.finding.trim().slice(0, 1000), screenshot: shots.includes(entry.screenshot) ? entry.screenshot : shots[0]!, ...(open.includes(entry.repeats) ? { key: entry.repeats as string } : {}) }] : []);
}

/** The item one shortfall files under the goal: a draft the Lead writes criteria for, naming its screenshot. */
export function goalShortfallItem(goal: string, anchor: Pick<Work, 'id' | 'key'>, shortfall: GoalShortfall) {
  return {
    title: `${goalReviewPrefix}${shortfall.text}`.slice(0, 200),
    description: `The milestone review of "${goal}" found this on the live dashboard:\n\n${shortfall.text}\n\nScreenshot: ${shortfall.screenshot} (on ${anchor.key}, /api/work/${anchor.id}/product-review/screenshots/${shortfall.screenshot})`,
    why: `The goal "${goal}" is not delivered until its live pages meet its outcome.`.slice(0, 300),
    simplest: `Fix only what the milestone review saw: ${shortfall.text}`.slice(0, 300),
    goal, type: 'bug' as const, priority: 1, criteria: [],
    // The operator agent that files it must state why, as every mutation of its does.
    reason: `The milestone review of "${goal}" found this shortfall on the live dashboard`,
  };
}

/**
 * The line a finding repeating an open item adds to it (GY-5461): the goal whose review saw it again, and the screenshot.
 */
export const goalRepeatNote = (goal: string, shortfall: Pick<GoalShortfall, 'text' | 'screenshot'>) =>
  `The milestone review of "${goal}" saw this again on its goal page: ${shortfall.text} (screenshot ${shortfall.screenshot})`;

/**
 * The open item a shortfall's filing was refused for already holding its title: model/refusal.ts, which reads it off any create's refusal.
 */
export { itemAlreadyFiled } from './refusal.js';

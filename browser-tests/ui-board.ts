// The GY-161 board: the dashboard audit fixture (scripts/dashboard-fixture.mjs) plus the three
// shapes it does not have — an item parked on a decision only the human may make, one being
// merged, and one whose CI is still running — so every group and every pull-request step has a
// row. The browser suite serves it as the API (browser-tests/screenshots.spec.ts) and the unit
// tests render the same items (tests/ui-dashboard.test.ts), so a screenshot and an assertion are
// about the same board.
// @ts-expect-error Dependency-free fixture script.
import { NOW, fixtureApi, fixtureStatus, fixtureWork } from '../scripts/dashboard-fixture.mjs';
import { boardFromStatus } from '../src/model/board';
import { extractFeatureMap } from '../src/feature-map/extract';

export { NOW };
const minute = 60_000, hour = 60 * minute;
const at = (offset: number) => new Date(NOW + offset).toISOString();
const sha = (seed: string) => seed.repeat(40).slice(0, 40);
const allPassed = () => ['ready', 'build', 'review', 'test', 'acceptance', 'merge'].map(name => ({ name, passed: true, reasons: [] as string[] }));
const refusing = (reasons: Record<string, string[]>) => allPassed().map(gate => reasons[gate.name]?.length ? { ...gate, passed: false, reasons: reasons[gate.name] } : gate);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * A merged fixture item as live: the release was recorded serving its merge ten minutes after it
 * landed, so it is Shipped, not still at Deploy (web/groups.ts, `servedAt`).
 */
export function live<T>(item: T): T {
  const work = item as any;
  if (work.stage !== 'done' || !work.delivery || work.delivery.deployment) return item;
  const observedAt = new Date(Date.parse(work.delivery.mergedAt) + 10 * minute).toISOString();
  return { ...work, delivery: { ...work.delivery, deployment: { sha: work.delivery.mergeSha, mergeSha: work.delivery.mergeSha, source: 'endpoint', covers: 'exact', observedAt, at: observedAt, observer: 'master' } } };
}

/** Every item on the board, in the shape `GET /api/work-snapshot` returns. */
export function boardWork(): any[] {
  const audit = fixtureWork() as any[];
  const template = audit.find(item => item.key === 'GY-13');
  const make = (n: number, title: string, fields: Record<string, unknown>) => ({ ...template, id: id(n), key: `GY-${n}`, title, description: `${title}.`, ...fields });
  const candidate = (pr: number, head: string) => ({ sha: head, baseSha: sha('b'), pr, branch: `mainworks/pr-${pr}`, author: 'worker', createdAt: at(-3 * hour) });
  const observed = (pr: number, head: string, checks: { name: string; result: string }[], reviews: unknown[] = []) =>
    ({ candidate: candidate(pr, head), checks: checks.map(check => ({ ...check, appId: 1 })), reviews, protected: true, mergeable: true, merged: false, mergeSha: null, mergedAt: null, files: ['src/app.ts'], scopeFiles: [], at: at(-minute) });
  const merging = sha('m'), testing = sha('t');
  const humanRequest = { id: '11111111-2222-4333-8444-555555555555', kind: 'money-or-accounts', reason: 'The live install proof needs a cloud account with a spending cap.',
    needed: 'Approve a spending cap for test installs and add a cloud API token', requestedBy: 'worker-3', epoch: 1, at: at(-10 * hour) };
  // Agent sessions for the Workers page: a builder at work, a reviewer, one recorded running but
  // not seen for forty minutes, and two that ended (one the runtime stopped reporting).
  const session = (id: string, kind: string, principal: string, agentName: string, subject: string, started: number, seen: number, extra: Record<string, unknown> = {}) =>
    ({ id, kind, principal, epoch: null, runtime: 'claude', host: 'build-1', workspace: 'w1', tab: null, pane: `w1:${id}`, agentName, role: kind === 'coordination' ? 'approver' : null, head: null,
      attach: `herdr pane attach w1:${id}`, transcript: null, subject, startedAt: at(started), updatedAt: at(seen), endedAt: null, state: 'running', outcome: null, ...extra });
  const sessions: Record<string, unknown[]> = {
    'GY-14': [session('s14', 'implementation', 'worker-3', 'claude-1', 'Implement GY-14', -18 * minute, -minute)],
    'GY-15': [session('r15', 'review', 'reviewer-1', 'reviewer-gy-15', 'Review PR #42', -6 * minute, -minute),
      session('a15', 'coordination', 'approver-1', 'approver-gy-15', 'Approve the rework request', -40 * minute, -20 * minute, { state: 'finished', endedAt: at(-20 * minute), outcome: 'Approved the rework request', transcript: '/work/transcripts/a15.md' })],
    'GY-12': [session('s12', 'implementation', 'worker-7', 'codex-2', 'Implement GY-12', -2 * hour, -40 * minute)],
    'GY-16': [session('p16', 'proof', 'producer-1', 'producer-gy-16', 'Prove integration:login-latency', -3 * hour, -2 * hour, { state: 'finished', endedAt: at(-2 * hour),
      outcome: `vanished: the claude runtime on build-1 has not reported pane w1:p16 for 70s, 130s after its last observed activity at ${at(-2 * hour - 130_000)}` })],
  };
  return [
    ...audit.map(live).map(item => sessions[item.key] ? { ...item, sessions: sessions[item.key] } : item),
    make(20, 'Prove the one-command install on a real cloud host', { stage: 'build', stageEnteredAt: at(-10 * hour), epoch: 1, humanRequest,
      blocker: `Waiting on a human-only decision (spending money or opening third-party accounts): ${humanRequest.needed}`,
      gates: refusing({ ready: [`Waiting on a human-only decision (spending money or opening third-party accounts): ${humanRequest.needed}`], build: ['Worker has not submitted implementation for this attempt'], review: ['Independent approval of the current commit is required'] }) }),
    make(21, 'Cut the documentation to a short set', { stage: 'merge', stageEnteredAt: at(-minute), epoch: 1, submission: { epoch: 1, pr: 44 }, candidate: candidate(44, merging),
      observation: observed(44, merging, [{ name: 'test', result: 'success' }, { name: 'typecheck', result: 'success' }], [{ reviewer: 'reviewer', sha: merging, state: 'APPROVED', id: 921, submittedAt: at(-20 * minute) }]),
      lastAssignment: { owner: 'worker-2', epoch: 1, displayName: 'Sam', runtime: 'Codex' }, gates: allPassed() }),
    make(22, 'Show the delivery date on each order', { stage: 'review', stageEnteredAt: at(-4 * minute), epoch: 1, submission: { epoch: 1, pr: 45 }, candidate: candidate(45, testing),
      observation: observed(45, testing, [{ name: 'test', result: 'in_progress' }, { name: 'typecheck', result: 'success' }]),
      lastAssignment: { owner: 'worker-7', epoch: 1, displayName: 'Robin', runtime: 'Claude' },
      gates: refusing({ review: ['Independent approval of the current commit is required'], test: ['Required CI check test has not passed on the current candidate'], acceptance: ['AC-1: integration:gy-22 needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy'] }) }),
  ];
}

/** GY-5375: a goal whose items carry the long titles a goal review files, clipped mid-word on the Goal page before. */
export const LONG_GOAL = 'Mainworks faults reach Mainworks';
export const longGoalTitles = [
  'Goal review: At 1280px two of the five listed goal items are clipped mid-word at the end of one line, so the owner cannot read what they changed',
  'Goal review: The hotfix row on the live install only says the build is merged and does not say whether the fault it fixed has stopped reaching the owner',
  'Goal review: Faults the plane records on its own host don\'t say where they came from or which work item will fix them, so the owner cannot follow one up',
  'Report every crash the control plane catches to Mainworks as a work item with its stack and the release it ran',
];

/** The board's items with the long-titled goal's items added: three open and one merged. */
export function longGoalWork(): any[] {
  const work = boardWork();
  const template = work.find(item => item.key === 'GY-13');
  return [...work, ...longGoalTitles.map((title, index) => ({ ...template, id: id(40 + index), key: `GY-${40 + index}`, title, description: `${title}.`, goal: LONG_GOAL,
    stage: index === 3 ? 'done' : 'build', stageEnteredAt: at(-(index + 1) * hour), updatedAt: at(-(index + 1) * hour), sessions: [],
    ...(index === 3 ? { delivery: { mergeSha: sha('9'), mergedAt: at(-2 * hour), authorizationRevision: 1 } } : {}) }))];
}

/**
 * Delivered items in the shape the real board returns them (GY-161, AC-11 and AC-12), modelled on
 * GY-163 as `GET /api/work-snapshot` served it: merged, with a `delivery` that carries no per-item
 * `deployment` (that record is written only when the policy asks for a post-deployment smoke
 * proof), a merge gate still refusing on a speculative tip and a leftover queue entry — and the
 * older shapes seen beside it: no observation at all, an observation without reviews, and no
 * candidate or submission.
 */
export function realDeliveredWork(): any[] {
  const template = (fixtureWork() as any[]).find(item => item.key === 'GY-13');
  const merge = (n: number) => sha(String(n % 10));
  const delivered = (n: number, title: string, mergedHoursAgo: number, fields: Record<string, unknown> = {}) => {
    const mergedAt = at(-mergedHoursAgo * hour);
    const head = sha('a'), candidate = { pr: 100 + n, sha: head, author: 'cryptob1', branch: `mainworks/gy-${n}-1`, baseSha: sha('b'), createdAt: at(-(mergedHoursAgo + 5) * hour) };
    return { ...template, id: id(n), key: `GY-${n}`, title, description: `${title}.`, type: 'feature', stage: 'done', ready: true, epoch: 14, lease: null, blocker: null,
      createdAt: at(-(mergedHoursAgo + 30) * hour), updatedAt: mergedAt, stageEnteredAt: mergedAt, policy: { checks: ['test', 'typecheck'], review: true },
      submission: { pr: candidate.pr, epoch: 14 }, candidate, evidence: [], violations: [], sessions: [], reviewRequest: null, mergeAuthorization: null, mergeExecution: null,
      lastAssignment: { epoch: 14, owner: 'mainworks-claude-1', runtime: 'Claude', claimedAt: at(-(mergedHoursAgo + 2) * hour), displayName: 'Juniper' },
      delivery: { mergeSha: merge(n), mergedAt, evidenceAsOf: mergedAt, mergedAtRepository: mergedAt, authorizationRevision: 810, repositoryClockOffsetMs: -141 },
      observation: { at: mergedAt, draft: false, files: ['web/app.tsx'], checks: [{ id: 1, name: 'test', appId: 15368, result: 'success' }, { id: 2, name: 'typecheck', appId: 15368, result: 'success' }],
        merged: true, baseTip: merge(n), prState: 'closed', reviews: [{ id: 5303188884, sha: head, state: 'APPROVED', reviewer: 'mainworks-reviewer[bot]', submittedAt: at(-(mergedHoursAgo + 1) * hour) }],
        mergeSha: merge(n), mergedAt, candidate, mergeable: true, protected: true, reviewIds: [5303188884], scopeFiles: [], conversations: { unresolved: 0 } },
      gates: refusing({ merge: [`Speculative tip on predicted base ${sha('b').slice(0, 12)} is stale`] }),
      queue: { sequence: 191, enqueuedAt: at(-(mergedHoursAgo + 1) * hour), speculation: null }, ...fields };
  };
  return [
    delivered(163, 'Resolve review threads the reviewer listed', 2),
    delivered(164, 'Bound the health check query', 20, { observation: null }),
    delivered(165, 'Record the merge window size', 30, { observation: { at: at(-30 * hour), merged: true, mergeSha: merge(165), mergedAt: at(-30 * hour), checks: [], files: [], candidate: { pr: 265, sha: sha('c'), author: 'cryptob1', branch: 'mainworks/gy-165-1', baseSha: sha('b'), createdAt: at(-40 * hour) } } }),
    delivered(166, 'Delivered before candidates were recorded', 60, { observation: null, candidate: null, submission: null, gates: allPassed(), queue: null }),
  ];
}

/** The status read for the board: the audit fixture's, with the human-only row the server derives for GY-20. */
export function boardStatus(role = 'admin') {
  return { ...fixtureStatus(role), repository: 'fixture/shop' };
}

/** The JSON body the control plane would return for `path` over this board. */
export function boardApi(path: string, role = 'admin') {
  const url = new URL(path.replace(/^\/?(api\/)?/, 'http://fixture/api/'));
  const route = url.pathname.slice('/api/'.length);
  const work = boardWork();
  if (route === 'status') return boardStatus(role);
  if (route === 'work-snapshot') return { work, jobs: [], now: at(0) };
  // GET /api/board (GY-200): the server's own module over this board, which the Work page renders.
  if (route === 'board') return boardFromStatus(work as any, NOW, boardStatus(role));
  if (route === 'work') return work;
  // The Tests page (GY-162, GY-5617): the list carries one flaky case's latest result, one skipped, one never run, and no run; a case's runs come from its own read.
  if (route === 'tests') return testsSummary();
  if (/^tests\/[^/]+\/runs$/.test(route)) return caseRuns(route.split('/')[1]);
  if (route === 'feature-map') return featureMapSeed();
  if (route === 'agent-registry') return { configured: false, attention: [], roles: [], accounts: [], runtimes: [], models: [], sessions: [], refusals: [] };
  return fixtureApi(path, role);
}

/** The three cases' runs over this board, newest first: the flaky case's failing and passing runs, one skipped, none. */
function seededRuns(id: string) {
  const sha = (n: number) => `${n}`.repeat(40).slice(0, 40);
  const run = (seq: number, result: 'pass' | 'fail' | 'skipped', commit: number, scenarioId = 'checkout-pays') => ({ seq, scenarioId, proof: `e2e:${scenarioId}`, result, scenarioRevision: 1, environment: 'staging',
    executed: 4, skipped: result === 'skipped' ? 1 : 0, sha: sha(commit), baseSha: sha(9), policyRevision: 1, workId: 'w', workKey: 'GY-16', pr: 40 + commit,
    run: { kind: 'github-actions', id: String(9000 + seq), attempt: 1, url: null }, evidenceId: `e${seq}`, producer: 'e2e-producer', at: at(-seq * hour) });
  return { 'checkout-pays': [run(1, 'fail', 3), run(2, 'pass', 3), run(3, 'pass', 2)], 'refund-issued': [run(4, 'skipped', 3, 'refund-issued')], 'login-works': [] }[id];
}

/** One case's runs as `GET /api/tests/ID/runs` answers them: what the case checks and its runs, newest first. */
function caseRuns(id: string) {
  const entry = testsSummary().cases.find(candidate => candidate.id === id);
  return { purpose: entry && `${entry.title}.`, runs: entry ? seededRuns(entry.id) : [], next: null };
}

/** What `GET /api/tests` answers over this board (GY-5617): every case with its latest result and no run. */
function testsSummary() {
  const sha = (n: number) => `${n}`.repeat(40).slice(0, 40);
  const entry = (id: string, title: string, extra: Record<string, unknown> = {}) => {
    const runs = seededRuns(id) ?? [], judged = runs.filter(run => run.result !== 'skipped'), latest = runs[0], lastFailure = runs.find(run => run.result === 'fail');
    return { id, title, testPath: `tests/e2e/${id}.spec.ts`, environment: 'staging', revision: 1,
      changed: { at: at(-72 * hour), by: 'operator' }, links: ['GY-16'], staleRevision: false,
      latest: latest && { result: latest.result, sha: latest.sha, pr: latest.pr, environment: latest.environment, at: latest.at, scenarioRevision: latest.scenarioRevision },
      runs: runs.length, failures: runs.filter(run => run.result === 'fail').length, lastFailure: lastFailure && { at: lastFailure.at, sha: lastFailure.sha },
      flaky: false, flakyReason: null, judged: judged.length, passRate: judged.length ? judged.filter(run => run.result === 'pass').length / judged.length : null, ...extra };
  };
  return { window: 20, cases: [
    entry('checkout-pays', 'Checkout takes payment', { flaky: true, flakyReason: `passed and failed on commit ${sha(3).slice(0, 8)}` }),
    entry('refund-issued', 'Refunds are issued'),
    entry('login-works', 'Signing in works', { links: [] }),
  ], items: { 'GY-16': { id: 'w16', stage: 'review' } } };
}

/**
 * GY-5393: the Feature Map the server derives (src/feature-map/extract.ts) from a realistic ledger: the
 * board's items and the delivered ones spread over named goals in all three slices, the long-titled
 * goal, a crowd of 75 more goals with long names, so the 60-feature budget leaves some out, and two
 * declared application features. `extra` adds items, as a live update would.
 */
export function featureMapSeed(extra: any[] = []) {
  const named = ['Ship checkout', 'Calm orders', 'Feature Map', 'One-command install', 'Faster reviews'];
  const slices = ['product', 'infrastructure', 'docs-experience'];
  const template = realDeliveredWork()[0];
  const crowd = Array.from({ length: 75 }, (_, n) => ({ ...template, id: id(3000 + n), key: `GY-${3000 + n}`,
    title: `Feature Map ${(n % 3) + 1}/3: Make goal ${n} read as one line on the story map even when its title runs long`,
    why: `Owners of goal ${n} want to see at a glance what shipped, what is in flight and which proof covers it, without opening each item.`,
    goal: `Goal ${n}: keep the owner's view of everything that shipped short, scannable and current`, slice: slices[n % 3],
    criteria: [{ id: 'AC-1', text: 'Works.', proofs: [`e2e:goal-${n}`] }],
    updatedAt: at(-(n + 1) * hour), delivery: { ...template.delivery, mergedAt: at(-(n + 1) * hour) } }));
  const work = [
    ...boardWork().map((item, n) => ({ ...item, goal: named[n % named.length], slice: slices[n % 3] })),
    ...realDeliveredWork().map((item, n) => ({ ...item, goal: named[n % 2], slice: 'product' })),
    ...longGoalWork().filter(item => item.goal === LONG_GOAL).map(item => ({ ...item, slice: 'infrastructure' })),
    ...crowd,
    ...extra,
  ];
  return extractFeatureMap({ work, now: new Date(NOW), appFeatures: [{ name: 'Storefront', url: '/' }, { name: 'Order history', url: '/orders' }] });
}

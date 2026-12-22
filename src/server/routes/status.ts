import { serveRecordVersion } from '../../serve-app.js';
import { deliveryStatus } from '../../model/delivery-status.js';
import { readBranchDeploys } from '../../deploy-commands.js';
import { shippedCounts } from '../../model/board.js';
import { noRelease } from '../../model/release.js';
import { dashboardSnapshot, dashboardWork } from '../../store/dashboard-snapshot.js';
import { caretakerFaults, caretakerFilings, newestCaretakerReport } from './caretaker.js';
import { pendingWorkerVerifications, workerCheckRecords } from '../worker-verification-queue.js';
import { readWorkReplay } from '../work-replay.js';
import { z } from 'zod';
import { demand, type Principal, type Work } from '../../model.js';
import { refreshed, statusRefreshOff, tickFleet } from '../status-refresh.js';
import type { IntegrationJob } from '../../coordination.js';
import { parseEventHistoryQuery, readEventHistory } from '../../events-history.js';
import { delegationSnapshot } from '../../delegation.js';
import { loopAlerts, loopAlertsHeader, loopBuildersWaitHeader, loopCheckoutTrust, loopCheckoutTrustHeader, loopCpu, loopCpuHeader, loopCycleFailureHeader, loopLastReview, loopLastReviewHeader, loopPinnedCliHeader, loopHosts, loopHostsHeader, loopSessions, loopSessionsHeader, loopFetchRefusalHeader, loopStallAlarmHeader, loopStepFailureHeader, loopSupervision, loopSupervisionHeader, loopWorkerGrowthHeader, loopPresenceHeader, loopPresenceInterval, loopPanes, loopPanesHeader, loopPanesRegistry, loopRegistry, reportedLoopMerger } from '../../model/loop-presence.js';
import { loopWhere, loopWhereHeader, loopWhereRegistry } from '../../model/where-things-run.js';
import { releaseInfoRead, schemaVersion } from '../../release.js';
import { databaseBoundWarning, databaseSizeLine, readDatabaseCapacity } from '../plane-health.js';
import { compactionLine, lastCompaction } from '../../store/compaction.js';
import { largestEventKindsLine, lastLargestEventKinds } from '../../store/event-kind-sizes.js';
import { humanOnlyRows } from '../../model/human-request.js';
import { humanOnlySubjects } from '../waits.js';
import { defineRoutes } from '../routes.js';
import { coordinationSnapshot, coordinationViewHeader } from '../work-view.js';
import { executorHost } from './agent-registry.js';
import { projectDelivery } from '../../model-boundary/project-applications.js';
import { repositoryPolicy } from '../../model-boundary/repository-policy.js';
import { productionEnvironmentFromEnv } from '../../production-environment.js';
import { controlPlaneRecordPath, countedServing, deployWaitLine, healthUrlIn, liveRelease, observedServing, managedDeploy, readControlPlaneRecord, readDeployHistory, readMainAndPending, servingReport } from '../../deploy-watch.js';
import { mainworksRepository } from '../../scenarios.js';
import { boardFromStatus } from '../../model/board.js';
import { hostname } from 'node:os';
import { appRelease } from '../../app-url.js';
import { thisWeekReport } from '../../project-memory.js';
import { currentMergeStep } from '../../model/merge-ledger.js';
import { codeSizeSummary, gateRecordPath, readGateRecord } from '../../batch-gate.js';
import { gateInFlightSummary, gateTimeout, mergesPaused, releaseCheckNotice } from '../../batch-gate-status.js';
import { boundedSnapshot, workDocument } from '../../store/bounded-snapshot.js';
import { snapshotPage } from '../../store/paged-snapshot.js';
import { pipelineItems, pipelineTime } from '../../pipeline-speed.js';
import { releaseCheckSince } from '../../model/incidents.js';
import { readFlow, readNotMoving, sharedFlow, sharedNotMoving, startFlow, type FlowStored } from '../flow.js';
import { boundedHistoryRead } from '../history-reads.js';
import { longestLockHold, slowestQuery } from '../../store/slow-queries.js';
import { checkInOwner } from '../../store/check-in-owner.js';
import { setting } from '../../setting.js';
import { overviewBottleneck } from '../../model/overview-bottleneck.js';
import { servingCheckout } from '../serving-checkout.js';
import { goalSeamsSql, withGoalSeams } from '../../model/goal-seam.js';
/** Control-plane status and the work reads every client polls. */

/** GY-3624: the flow's computation: the fleet's attempts, stages, reworks and trials over the last 7 days' ledger, each merge's first serving deploy, and the onboarding times. */
async function computeFlow(services: any, now: number): Promise<FlowStored> {
  const { engine, repository } = services;
  const { servingRoot, read } = servingCheckout(engine);
  const deploys = servingRoot ? readDeployHistory(servingRoot, repository ?? null) : [];
  const work = await tickFleet(engine.store, now);
  const gate = servingRoot ? readGateRecord(gateRecordPath(servingRoot)) : null;
  return { at: now, work, flow: await readFlow(engine.store.pool, work, now, { repository, deploys, git: read, releaseFlakes: gate?.flakes ?? [], releaseOutcomes: gate?.outcomes }) };
}
/** GY-5456: the flow's first computation starts with the server (src/server/main.ts), so the first read after a restart finds a report sooner; a read never waits for it. */
export const measureFlowAtStart = (services: any) => startFlow(services.engine.store, now => computeFlow(services, now));


// GY-5113: `servingCheckout` lives in ../serving-checkout.ts, a leaf outside this module's import cycle, so readers inside it re-export it.
export { servingCheckout };

type Visible = <T extends { id: string; key: string }>(items: T[]) => T[];
/** The identity the background refresher reads as: every item, every field a dashboard reader sees. */
const refreshActor: Principal = { id: 'status-refresh', role: 'admin' };

/**
 * GY-5660: what /api/status reads from the database, git and the deploy records, computed once per refresh for
 * every unscoped reader (src/server/status-refresh.ts), or per request for a scoped operator agent or reporter.
 */
async function statusFacts(services: any, actor: Principal, operatorVisible: Visible) {
  const { engine, repository } = services;
  const jobs = actor.role === 'operator-agent' ? [] : (await engine.store.pool.query('SELECT work_id,available_at,locked_until,attempts,error FROM jobs WHERE error IS NOT NULL ORDER BY available_at LIMIT 50')).rows;
  // Observation jobs rescheduled three times in a row without an observation (GY-506): the
  // merge-queue deadlock shape, raised by master status rather than left for someone to diagnose.
  const starvedJobs = actor.role === 'operator-agent' ? [] : await engine.store.starvedJobs();
  const observedAt = (await engine.store.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
  // Settled deliveries as the work index's summary (GY-1376): this read never loads every document.
  const visibleWork = operatorVisible(await tickFleet(engine.store, observedAt.getTime()));
  // The managed repository's own serving (GY-2964), for every install managing a repository other
  // than Mainworks's own: what the deploy record naming it serves and how far the base branch the
  // shared checkout holds is ahead. This process's build and the production watch observe the
  // control plane's own code, never another repository's release, so its header reads from here;
  // an install managing Mainworks itself keeps the production watch's release line.
  const { runner, servingRoot, read } = servingCheckout(engine);
  const deploy = repository && repository.toLowerCase() !== mainworksRepository
    ? await managedDeploy(repository, engine.baseBranch, setting('REPOSITORY_ROOT'), runner)
    : null;
  // Master status's serving block over the API (GY-2976): what the deploy record naming this
  // repository, or the repository's declared serve, serves — the served commit, whether it is
  // main, the URL and the last build failure, with the serve fields null when nothing is
  // declared. Read from the checkout this process serves from: MAINWORKS_REPOSITORY_ROOT, else
  // its own working directory's git toplevel, so a served head reports its own serving.
  const serving = await servingReport(servingRoot, repository ?? '', engine.baseBranch, read && (async args => (await read(args)).trim()));
  // GY-3452: what users have — the commit app.healthUrl answers, else the one served here or
  // the production watch observed — and the merged items it does not contain yet, so the top
  // bar and the Work page count shipped as live, both from this one answer.
  const watched = services.production?.status();
  const servedCommit = serving.commit ?? (watched?.observedAt && !watched.error ? watched.serving : null);
  const servedAt = serving.deployedAt ?? (watched?.observedAt && !watched.error ? watched.observedAt : null);
  // GY-5428: the merged items not live are the ones past the commit Delivery counts 'awaiting release' from, so a
  // goal's Verified live and Delivery name the same changes as waiting.
  const live = actor.role === 'operator-agent' ? null : await liveRelease(servingRoot, await countedServing(servingRoot, servedCommit), serving.main, visibleWork, read);
  // When app.healthUrl is configured, Delivery reads only its health observation (never a deploy/build fallback);
  // otherwise, the install's own serving commit (deploy/serve record or running build) is what it observes serving.
  const observed = actor.role === 'operator-agent' ? null
    : healthUrlIn(servingRoot) ? await observedServing(servingRoot, observedAt.getTime())
    : servedCommit ? { commit: servedCommit, at: servedAt ?? observedAt.toISOString(), stale: false } : null;
  const deliveryMain = observed && observed.commit !== serving.commit ? await readMainAndPending(servingRoot, engine.baseBranch, observed.commit, read) : serving;
  // GY-3434: where the app runs — main's app.url, machine, served commit and deploy time.
  const app = await appRelease(read, serving, loopRegistry(engine).live(observedAt)?.hosts?.find(host => host.local)?.host ?? hostname());
  // GY-3527: merges in the last 24 hours, release-to-merge time over the last 10 merges and the open item released longest ago, for the Work page's speed line.
  const timed = pipelineItems(visibleWork);
  const gate = servingRoot ? readGateRecord(gateRecordPath(servingRoot)) : null;
  const released = new Map<string, number>((await engine.store.pool.query("SELECT work_id, min(created_at) AS at FROM events WHERE kind='ready' AND work_id = ANY($1::uuid[]) GROUP BY work_id", [timed.map(item => item.id)])).rows.map((row: any) => [row.work_id, (row.at as Date).getTime()]));
  // GY-5716: who merges, read with the facts so a polled status answer reads nothing from the database.
  const merger = await reportedLoopMerger(loopRegistry(engine), (text, values) => engine.store.pool.query(text, values), observedAt);
  const hidden = actor.role === 'operator-agent' || actor.role === 'reporter';
  return { visibleWork, gate, starvedJobs, jobs, deploy, serving, merger,
    deliveryStatus: actor.role === 'operator-agent' ? null : deliveryStatus(deliveryMain, observed, gate?.repository?.toLowerCase() === repository?.toLowerCase() ? gate : null, servingRoot ? readBranchDeploys(servingRoot) : null),
    live: live && { ...live, weeklyWaiting: shippedCounts(visibleWork, live, observedAt.getTime()).waiting.length }, pipelineTime: pipelineTime(timed, released, observedAt.getTime()), app,
    // GY-3399: the week's batch-gate reverts beside the week's gates removed, each naming its items, for the header.
    thisWeek: servingRoot && actor.role !== 'operator-agent' ? await thisWeekReport(servingRoot, observedAt.getTime()) : null,
    // GY-3850: who every commit is authored by, for Settings and the attention line while none is named.
    owner: (owner => owner && { name: owner.name, email: owner.email })(await checkInOwner(engine.store.pool)),
    // GY-3593: the caretaker's newest report; Home shows its "needs the owner" lines under Needs you.
    caretaker: hidden ? null : await newestCaretakerReport(engine.store.pool),
    // GY-5269: the faults the dashboard itself reported, each once per page and kind, for the Caretaker list.
    dashboardFaults: hidden ? null : await caretakerFaults(engine.store.pool),
    // GY-5436: where each fault the caretaker filed in the last day went, for the Caretaker list.
    caretakerFilings: hidden ? null : await caretakerFilings(engine.store.pool, observedAt.getTime()),
    // The fleet as the registry holds it: each account's runtime, model, eligibility, sessions,
    // quota and reset time. A read naming `?host=` (or the executor-host header) judges placement for that executor.
    fleet: hidden ? null : await services.agentRegistry.snapshot(null),
    // GY-5148: a verified deploy the watch still holds is what the release line names, unless the release check itself is held on a failed batch: that red check is the thing to fix.
    deployWait: servingRoot && !gate?.held ? deployWaitLine(readControlPlaneRecord(controlPlaneRecordPath(servingRoot)), observedAt.getTime()) : null,
  };
}

/** GY-5660: the status answer: FACTS as computed AT, and what this process holds in memory as of NOW. */
async function statusAnswer(services: any, actor: Principal, facts: Awaited<ReturnType<typeof statusFacts>>, at: number, now: number) {
  const { engine, repository, principals, limits, build, production } = services;
  const { visibleWork, gate, deployWait, merger, ...read } = facts;
  const observedAt = new Date(now), loop = loopRegistry(engine).live(observedAt);
  // What waits on the operator, derived from the human-only rule table (model/human-request.ts)
  // on the read every client polls, so the Needs you page renders that table (GY-102).
  // GY-4345: and each build machine whose helper cannot self-update, with the exact host add command, so the Lead and the page read it here.
  const humanOnly = humanOnlyRows(await humanOnlySubjects(services, visibleWork), loop?.hosts, now);
  const status = { ...read, workerVerifications: await pendingWorkerVerifications(services, actor, visibleWork), actor, humanOnly, delegation: delegationSnapshot(principals.map((p: any) => p.actor), visibleWork, now, limits), repository: repository || null,
    baseBranch: engine.baseBranch,
    // GY-3833: non-blank lines in src/ and tests/ at the latest verified commit, with the seven-day change, for Home's status line.
    codeSize: codeSizeSummary(gate),
    // GY-4116: the deploy commands run for the latest verified commit, with the changes it carries, for each change's page.
    deploys: gate?.deploy ?? null,
    // GY-5163: each merge the batch gate judged, by item, verified or reverted, for each item's stage strip.
    gateMerges: gate?.repository?.toLowerCase() === repository?.toLowerCase() ? gate?.merges ?? [] : [],
    // GY-3601, GY-4934, GY-5250, GY-5388: since when the release check on main has tried without passing, any bisect-ended notice,
    // the in-flight check's slot-wait timing, live step and failing checks, and a hold's reason, for Home to name the cause.
    releaseCheck: ((since, note, flight) => since || note ? { ...(since ? { since } : {}), ...(note ? { note } : {}),
      ...(flight ? { tip: flight.tip, startedAt: flight.startedAt, waitedMs: flight.waitedMs ?? 0, step: gateInFlightSummary(flight)?.step ?? null, failing: [...new Set(Object.values(flight.results ?? {}).flat())].sort() } : {}),
      ...(gate?.held ? { held: gate.held.reason } : {}), ...(timedOut => timedOut ? { timedOut: { times: timedOut.times, step: timedOut.step, next: timedOut.next } } : {})(gateTimeout(gate)) } : null)(
      releaseCheckSince(gate, visibleWork),
      releaseCheckNotice(gate),
      gate?.held ? null : gate?.inFlight ?? null,
    ),
    // GY-5632: while approved heads wait for a red main to verify, the one line naming the failing case and how many wait.
    mergesPaused: gate?.repository?.toLowerCase() === repository?.toLowerCase() ? mergesPaused(gate, visibleWork) : null,
    // GY-3483: the checks running now, for the header — merge trials the merge writer has in flight
    // (an intent with no trial verdict yet) and a batch gate run on main.
    checksRunning: visibleWork.filter(item => item.mergeLedger?.state === 'intent' && !item.mergeLedger.trial && currentMergeStep(item, now)?.fresh).length
      + (gate?.inFlight ? 1 : 0),
    // GY-3348: the host's CPU as the live loop last named it on its coordination read — the
    // Workers page's pressure and steal figures; null while no live loop names any.
    cpu: loop?.cpu ?? null,
    // GY-3407: every host the live loop reads — this machine and each added one — for the Workers page's host list.
    hosts: loopRegistry(engine).hosts(observedAt),
    // GY-3438: every live agent session's CPU and memory use against its caps, for the Workers page.
    sessions: loop?.sessions ?? [],
    // The installation facts the master and doctor raise as attention: capacity variables
    // that no longer cover the roster, what production serves against the base branch, and
    // the build/protocol the CLI checks before brokering a merge. Production names work
    // items across the repository, so a scoped operator agent does not see it.
    // The production environment this process is configured with (MAINWORKS_PRODUCTION_ENVIRONMENT,
    // else `production`), so the dashboard reads a release under the name production watches.
    delegationLimits: services.delegationLimits, build, repositoryPolicy: repositoryPolicy(), production: actor.role === 'operator-agent' ? null : production?.status() ?? null, productionEnvironment: productionEnvironmentFromEnv(),
    // Delivery defaults, applications and case bindings (GY-1901).
    project: projectDelivery(),
    // The first-run facts the Setup page and `mainworks up` read beside the App and the fleet (GY-1419):
    // whether a master loop is live, and who reviews and merges as the live loop names it (GY-1501):
    // `supervised` drops the reviewer App and reviewing account from the Setup checklist.
    setup: { loop: !!merger?.live,
      // GY-4822: when the loop last named a master pane, so the Lead page says when the Lead last was attached once none reaches it.
      leadAttachedAt: loopPanesRegistry(engine).attachedAt,
      // GY-5320: the Lead's last plan review (`{ at, cause }`), so the Lead page shows when it last reviewed the plan and why.
      lastReview: loop?.lastReview ?? null,
      supervision: loop?.supervision ?? null,
      // GY-3101: and whether the loop alerts the operator directly when queued work can neither start nor merge (null while the live loop names nothing, an older loop).
      alerts: loop?.alerts ?? null,
      // GY-3225: and the standing checkout-trust refusal the live loop raised (an untrusted checkout carrying repository Claude configuration), for the Setup checklist's one item.
      checkoutTrust: loop?.checkoutTrust ?? null,
      // GY-3299: and the loop's standing worker-pool growth failure, for Needs you.
      workerGrowth: loop?.workerGrowth ?? null,
      // GY-3293: and the standing repeated step-failure line the live loop raised (a cycle step failing the same way ten consecutive cycles), for the Setup checklist's Needs you item.
      stepFailure: loop?.stepFailure ?? null,
      // GY-3336: and the standing fetch refusal the live loop raised (the remote refusing the base branch's fetch), quoting the remote's words and the fix, for the Setup checklist's one item.
      fetchRefusal: loop?.fetchRefusal ?? null,
      // GY-3432: and the stall alarm the live loop raised, for the Master page.
      stallAlarm: loop?.stallAlarm ?? null,
      pinnedCli: loop?.pinnedCli ?? null,
      // GY-4489: consecutive failed cycles incident (after 3+ failures), for Home and status.
      cycleFailure: loop?.cycleFailure ?? null,
      // and the pane server its agents run in as that loop last named it (GY-1511).
      panes: loop ? loopPanesRegistry(engine).latest : null,
      // GY-3277: and where this install's parts run as it last named them — units, containers, port, URL, directories, CLI — for the Setup page's panel.
      where: loop ? loopWhereRegistry(engine).latest : null },
    // GY-4490: the server's last reconciliation tick time, so status flags CPU starvation past 10 s.
    lastReconcile: (tick => tick ? { at: tick.at, ms: tick.ms } : null)(engine.reconcileTicks.at(-1)),
    now: observedAt.toISOString(), release: await releaseInfoRead(), schema: schemaVersion,
    // GY-5660: when the database and git reads above were made, and how long ago.
    asOf: new Date(at).toISOString(), ageSeconds: Math.max(0, Math.round((now - at) / 1000)) };
  // GY-5123: the Overview's bottleneck, the same one the loop wakes the Lead with once it has stood 30 minutes.
  // GY-5434: the Builders line's account refusals as the loop last recorded a load wait, so an item waiting for a Builder reads why on the Overview.
  return { ...status, buildersWait: loop?.buildersWait ?? null, bottleneck: overviewBottleneck(status as any, visibleWork, now, deployWait) };
}

export const statusRoutes = defineRoutes('status', [
  { method: 'GET', path: '/api/work-replay', async handle({ services, url, operatorVisible }) {
    const hours = Number(url.searchParams.get('hours') ?? 24);
    demand(hours === 24 || hours === 72, 'Replay window must be 24 or 72 hours', 400);
    const replay = await readWorkReplay(services.engine.store.pool, hours);
    return { ...replay, items: operatorVisible(replay.items) };
  } },
  // GY-3624: the flow numbers, for master status and the Work page; /api/status does not carry them (GY-3677).
  // GY-3763: computed at most once a minute and served from memory with its age. GY-5456: never in the read (src/server/flow.ts).
  { method: 'GET' as const, path: '/api/flow', handle: ({ services, operatorVisible }: any) => sharedFlow(services.engine.store, Date.now(), now => computeFlow(services, now), operatorVisible) },
  // GY-5329: its own read, of only the items the alarm judges, not the flow's whole 7-day ledger.
  { method: 'GET' as const, path: '/api/not-moving', handle: ({ services, operatorVisible }: any) => sharedNotMoving(services.engine.store, Date.now(), async now => {
    const work = await tickFleet(services.engine.store, now);
    return { at: now, work, stall: await readNotMoving(services.engine.store.pool, work, now) };
  }, operatorVisible) },
  // GY-3757: the slowest database query of the last 10 minutes when it ran past 3 s, for master status; `name` keeps the queries whose name starts with it.
  // GY-3799: with the longest coordination-lock hold of the last 10 minutes, 1 s or more.
  // GY-4005: the line /healthz shows once the database passes 80% of its bound, for master status. GY-4080: and the last compaction run. GY-4408: and the database size with the five largest event kinds.
  { method: 'GET', path: '/api/database-bound', handle: async ({ services }) => {
    const database = await readDatabaseCapacity(services.engine.store.pool);
    return { warning: databaseBoundWarning(database), size: databaseSizeLine(database), compaction: compactionLine(lastCompaction()), largestEventKinds: largestEventKindsLine(lastLargestEventKinds()) };
  } },
  { method: 'GET', path: '/api/slowest-query', handle: async ({ url, services }) => {
    const tick = services.engine.reconcileTicks.at(-1);
    return { slowest: slowestQuery(Date.now(), url.searchParams.get('name') ?? ''), lockHold: longestLockHold(), lastReconcile: tick ? { at: tick.at, ms: tick.ms } : null };
  } },
  {
    // GY-5660: the expensive reads (database, git, deploy records) come from the background refresher, at most 10 s
    // old, with their age in `asOf` and `ageSeconds`; what this process holds in memory is read per request.
    method: 'GET', path: '/api/status',
    async handle({ actor, req, url, services, operatorVisible }) {
      const host = executorHost(url, req), now = Date.now();
      // A scoped operator agent or a reporter sees only its own items, so its facts are its own read.
      const { value: facts, at } = actor.role === 'operator-agent' || actor.role === 'reporter' || statusRefreshOff()
        ? { value: await statusFacts(services, actor, operatorVisible), at: now }
        : await refreshed(services.engine, () => statusFacts(services, refreshActor, items => items), now, () => serveRecordVersion(servingCheckout(services.engine).servingRoot));
      const fleet = !['admin', 'coordinator', 'reader', 'slice-lead'].includes(actor.role) ? null
        : host ? await services.agentRegistry.snapshot(host) : facts.fleet;
      return statusAnswer(services, actor, { ...facts, fleet }, at, now);
    },
  },
  {
    // The board (GY-200): every open item in its group with who acts next, the command that acts,
    // since when and whether it is overdue — the classification the Work page renders and
    // `master status` lists its owed items from, over the same human-only rows and production
    // view /api/status carries, so no client derives groups of its own.
    method: 'GET', path: '/api/board',
    async handle({ actor, services, operatorVisible }) {
      const { engine, production } = services;
      const now = ((await engine.store.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date).getTime();
      const work = operatorVisible(await tickFleet(engine.store));
      return boardFromStatus(work, now, { humanOnly: humanOnlyRows(await humanOnlySubjects(services, work), loopRegistry(engine).live(new Date(now))?.hosts, now), productionEnvironment: productionEnvironmentFromEnv(),
        production: actor.role === 'operator-agent' ? null : production?.status() ?? null });
    },
  },
  {
    method: 'GET', path: '/api/work-snapshot',
    async handle({ actor, req, url, services, operatorVisible }) {
      // GY-5616: with no view asked for, the read is the open items whole, so its cost grows with the
      // open work and never with the ledger's history (75 MB on a long-lived install, for a client
      // that reads the board). Done items come through `view=closed`, by date (`after=`), or through
      // the summaries a reader of every delivery names: `view=bounded` (GY-422), open items whole
      // and each settled delivery as its summary (key, stage, delivery; store/summary-sql.ts), whose
      // history `GET /api/work/:id` answers per item. The coordination view is the bounded read the
      // master loop and dispatcher poll (work-view.ts). `view=full` carries every document whole,
      // for an export. The dashboard opts into open board fields and counts; closed lists load separately.
      const requested = url.searchParams.get('view') ?? req.headers[coordinationViewHeader.toLowerCase()];
      const view = z.enum(['open', 'bounded', 'full', 'coordination', 'dashboard', 'closed', 'details']).parse(Array.isArray(requested) ? requested[0] : requested ?? 'open');
      // The loop's own read is its presence (GY-916): it merges while it lives, however long nothing is mergeable.
      const loopInterval = actor.role === 'coordinator' ? loopPresenceInterval(req.headers[loopPresenceHeader.toLowerCase()]) : null;
      if (loopInterval !== null) loopRegistry(services.engine).observe({ principal: actor.id, intervalSeconds: loopInterval, supervision: loopSupervision(req.headers[loopSupervisionHeader.toLowerCase()]), alerts: loopAlerts(req.headers[loopAlertsHeader.toLowerCase()]), checkoutTrust: loopCheckoutTrust(req.headers[loopCheckoutTrustHeader.toLowerCase()]) ?? undefined, workerGrowth: loopCheckoutTrust(req.headers[loopWorkerGrowthHeader.toLowerCase()]), stepFailure: loopCheckoutTrust(req.headers[loopStepFailureHeader.toLowerCase()]), fetchRefusal: loopCheckoutTrust(req.headers[loopFetchRefusalHeader.toLowerCase()]), stallAlarm: loopCheckoutTrust(req.headers[loopStallAlarmHeader.toLowerCase()]), cycleFailure: loopCheckoutTrust(req.headers[loopCycleFailureHeader.toLowerCase()]), pinnedCli: loopCheckoutTrust(req.headers[loopPinnedCliHeader.toLowerCase()]), lastReview: loopLastReview(req.headers[loopLastReviewHeader.toLowerCase()]), cpu: loopCpu(req.headers[loopCpuHeader.toLowerCase()]), hosts: loopHosts(req.headers[loopHostsHeader.toLowerCase()]), sessions: loopSessions(req.headers[loopSessionsHeader.toLowerCase()]), buildersWait: loopCheckoutTrust(req.headers[loopBuildersWaitHeader.toLowerCase()]) }, new Date());
      if (loopInterval !== null) loopPanesRegistry(services.engine).observe(loopPanes(req.headers[loopPanesHeader.toLowerCase()]), new Date());
      if (loopInterval !== null) loopWhereRegistry(services.engine).observe(loopWhere(req.headers[loopWhereHeader.toLowerCase()]));
      // GY-5234: each item carries its goal's seam spec, so the builder and reviewer the loop launches quote it.
      const seams = view === 'dashboard' || view === 'closed' ? [] : (await services.engine.store.pool.query(goalSeamsSql)).rows;
      const scope = async <T extends { work: Work[]; jobs: IntegrationJob[] }>(snapshot: T) => {
        const visibleWork = withGoalSeams(operatorVisible(snapshot.work), seams);
        return { ...snapshot, workerVerifications: await pendingWorkerVerifications(services, actor, visibleWork), work: visibleWork, jobs: actor.role === 'operator-agent' ? snapshot.jobs.filter(job => visibleWork.some(work => work.id === job.work_id)) : snapshot.jobs };
      };
      if (view === 'dashboard' || view === 'closed') {
        const visible = actor.role === 'operator-agent' && !actor.scope?.workItems.includes('*') ? actor.scope?.workItems ?? [] : undefined;
        const dayStart = url.searchParams.get('dayStart') ?? req.headers['x-mainworks-day-start'] ?? null;
        demand(dayStart === null || Number.isFinite(Number(dayStart)), 'dayStart must be a timestamp', 400);
        const after = url.searchParams.get('after');
        demand(after === null || Number.isFinite(Date.parse(after)), 'after must be an ISO timestamp', 400);
        const cursorParam = url.searchParams.get('cursor'), pageSizeParam = url.searchParams.get('pageSize');
        const cursor = cursorParam === null ? undefined : Number(cursorParam);
        const pageSize = pageSizeParam === null ? undefined : Number(pageSizeParam);
        demand(cursor === undefined || (Number.isSafeInteger(cursor) && cursor >= 0), 'cursor must be a work item number', 400);
        demand(pageSize === undefined || (Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= 500), 'pageSize must be an integer from 1 to 500', 400);
        const liveFor = actor.role === 'operator-agent' ? undefined : async (done: readonly Work[]) => {
          const { servingRoot, read } = servingCheckout(services.engine);
          if (!read) return null;
          const serving = await servingReport(servingRoot, services.repository ?? '', services.engine.baseBranch, async args => (await read(args)).trim());
          const watched = services.production?.status();
          // GY-5428: counted from the commit Delivery counts 'awaiting release' from, as /api/status counts it.
          const live = await liveRelease(servingRoot, await countedServing(servingRoot, serving.commit ?? (watched?.observedAt && !watched.error ? watched.serving : null)), serving.main, done, read);
          if (!live) return null;
          return { commit: live.commit, waiting: new Set(live.waiting), observedAt: serving.deployedAt ?? (watched?.observedAt && !watched.error ? watched.observedAt : null) };
        };
        return dashboardSnapshot(services.engine.store.pool, { closed: view === 'closed', unreleased: url.searchParams.get('unreleased') === '1', goal: url.searchParams.get('goal'), sessions: url.searchParams.get('sessions') === 'recent', after, cursor, pageSize, visible, ...(dayStart === null ? {} : { dayStart: Number(dayStart) }), release: { ...noRelease, environment: productionEnvironmentFromEnv() }, liveFor });
      }
      // Paging (GY-864): a reader that must still walk every document — an export, a migration —
      // asks for `cursor` (the number of the work item it last saw, the suffix of its key) and
      // `pageSize`, and streams page by page. The page is chosen in the database, so a page reads
      // only its own documents, never the whole ledger. Only a request that names one of the two
      // is paged; every other response is what it always was, so no reader is truncated
      // silently. The coordination view, the loop's own bounded poll, is not paged.
      const cursorParam = url.searchParams.get('cursor'), pageSizeParam = url.searchParams.get('pageSize');
      const maxPageSize = 1000, defaultPageSize = 100;
      if (view === 'full') demand(cursorParam !== null && pageSizeParam !== null, `Pass both cursor (0 to start) and pageSize (1 to ${maxPageSize}) with view=full`, 400);
      if (cursorParam !== null || pageSizeParam !== null) {
        const cursor = cursorParam === null ? undefined : Number(cursorParam);
        const pageSize = pageSizeParam === null ? defaultPageSize : Number(pageSizeParam);
        demand(cursor === undefined || Number.isSafeInteger(cursor) && cursor >= 0, 'cursor must be a work item number', 400);
        demand(Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= maxPageSize, `pageSize must be an integer from 1 to ${maxPageSize}`, 400);
        demand(view !== 'coordination' && view !== 'details', 'the coordination view is not paged; it is the bounded read the loop polls', 400);
        // A scoped operator agent's page is chosen from its own work, so the cursor and `hasMore`
        // disclose nothing of the items outside its scope.
        const visible = actor.role === 'operator-agent' && !actor.scope?.workItems.includes('*') ? actor.scope?.workItems ?? [] : undefined;
        const page = await scope(await snapshotPage(services.engine.store.pool, view as 'open' | 'bounded' | 'full', { cursor, pageSize, visible }));
        return view === 'full' ? page : { ...page, view };
      }
      if (view === 'bounded' || view === 'open') return { ...await scope(await boundedSnapshot(services.engine.store.pool, url.searchParams.get('since'), view === 'bounded')), view };
      // The coordination view is trimmed in the database (GY-185): the histories it bounds never
      // leave it whole, and what the SQL cut is added to what the view says it left out. The live
      // loop's own poll (GY-3341, the read that names its presence) reads it open-only: a cycle
      // holds open items and what they reference, never every settled summary the ledger keeps.
      // GY-5348: an opened item's context (file overlap, proofs) is the open items; the item itself loads from /api/work/:id.
      const { trimmed, ...snapshot } = await services.engine.store.coordinationSnapshot({ openOnly: loopInterval !== null || view === 'details' });
      const trimmedView = coordinationSnapshot(await scope(snapshot));
      for (const work of trimmedView.work) {
        const cut = trimmed.get(work.id);
        if (cut) { trimmedView.omitted.evidence += cut.evidence; trimmedView.omitted.dispatchHistory += cut.dispatchHistory; trimmedView.omitted.queueHistory += cut.queueHistory; trimmedView.omitted.actionHistory += cut.actionHistory; trimmedView.omitted.sessions += cut.sessions; }
      }
      if (view === 'details') return { ...trimmedView, work: trimmedView.work.map(work => {
        const compact = dashboardWork(work);
        return { ...compact, evidence: work.evidence, observation: { ...compact.observation, files: work.observation?.files } };
      }), view };
      return trimmedView;
    },
  },
  {
    // The work list is the bounded fleet read (GY-1778): every open item whole and each settled
    // delivery as the work index's stored summary (store.fleet, GY-1376). store.list() served every
    // document whole here: 134 MB on a 1,777-item ledger, past the plan's abort on every acceptance run.
    method: 'GET', path: '/api/work',
    async handle({ services, operatorVisible }) {
      return operatorVisible(await services.engine.store.fleet());
    },
  },
  {
    // One item's whole document, history included, by id or display key (GY-422): what a reader
    // asks for when the snapshot's summary of a settled delivery is not enough.
    method: 'GET', path: /^\/api\/work\/([^/]+)$/,
    async handle({ services, operatorVisible }, [id]) {
      const work = await workDocument(services.engine.store.pool, decodeURIComponent(id));
      demand(work && operatorVisible([work]).length, 'Work item not found', 404);
      // GY-5234: with its goal's seam spec, so `review self` judges the diff by it as the reviewer will.
      const read = work!.goal ? withGoalSeams([work!], (await services.engine.store.pool.query(goalSeamsSql)).rows)[0]! : work!;
      // GY-5811: and each check its Builders asked the loop to run.
      return { ...read, builderChecks: await workerCheckRecords(services, work!.id) };
    },
  },
  {
    // The history read: filtered by kind and time, paged by ledger sequence, with the routine
    // rows the control plane writes continuously summarised instead of paged through. `rows`
    // answers with the event array every existing client reads; `view=history` adds the cursor
    // and the disclosure of what the filter left out, and `view=page` the cursor alone, for the
    // later pages of one walk. All share one set of defaults.
    method: 'GET', path: '/api/events',
    async handle({ actor, res, url, services, operatorVisible }) {
      const query = parseEventHistoryQuery(url.searchParams);
      // The master's identity, scoped to every item, reads the ledger whole; every other operator agent names its item.
      const wholeLedger = actor.role === 'operator-agent' && !!actor.scope?.workItems.includes('*');
      if (actor.role === 'operator-agent' && !wholeLedger) { demand(query.work, 'Operator-agent history reads require a scoped work item', 403); const item = await services.engine.store.workDocument(query.work!); demand(item && item.id === query.work && operatorVisible([item]).length, 'Work item is outside this operator-agent scope', 403); }
      // GY-3757: one item's history shares four slots; a read kept waiting gets the last answer, its age in seconds in `Age`.
      const read = async () => { const history = await readEventHistory(services.engine.store.pool, query); return query.view === 'rows' ? history.events : history; };
      if (!query.work) return read();
      const { answer, ageMs } = await boundedHistoryRead(`${url.pathname}${url.search}`, read);
      if (ageMs !== null) res.setHeader('Age', String(Math.round(ageMs / 1000)));
      return answer;
    },
  },
]);

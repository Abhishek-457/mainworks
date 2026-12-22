// Concern: `mainworks master status` — one page: the managed repository's served commit against its base tip (only what a deployment provider records; unconfigured when none does), each open item, the merge writer, live sessions and free worker profiles.
import { outcomeLine } from '../outcome-limits.js';
import { leadSandboxLine } from '../master/launch.js';
import type { pendingWorkerVerifications } from '../server/worker-verification-queue.js';
import type { PlaneRead } from '../server/work-view.js';
import { latestReleaseNote, releaseNotesPath } from '../release-notes.js';
import { type MasterConfig } from '../master/profiles.js';
import { inspectWorkerCredentials } from '../master/config.js';
import { observeHerdrAgents } from '../master/herdr.js';
import { readSessionScreenOrError } from '../master/prompt-delivery.js';
import { detectPaneLoggedOut } from '../master/runtime-prompt.js';
import type { Work } from '../model/work.js';
import { type ChildRun, defaultChildRun } from '../child-runner.js';
import { daemonSummary, pinnedCliLine } from '../daemon/run.js';
import { cycleFailureIncident } from '../daemon/liveness.js';
import { diskHeadroomSummary } from '../daemon/disk-headroom.js';
import { emptyMasterSession, masterSummary, readDaemonState, type DaemonAction, type DaemonState } from '../daemon/state.js';
import { deployReleaseAttention } from '../daemon/deploy-release.js';
import { standingStepFailures } from '../daemon/cycle.js';
import { latestLoadWait, workerGrowthKey } from '../daemon/cycle-dispatch.js';
import { testQueueStatus } from '../daemon/dispatch-queue.js';
import { masterLaunchKey, masterLaunchBackoffAfter, trustHoldLine, trustHoldNext, nextHeartbeatLine } from '../daemon/cycle-master.js';
import { fetchRefusalKey, gateStallKey } from '../daemon/cycle-batch-gate.js';
import { cpuPerMergedItem, cpuWaiting } from '../daemon/cpu-pressure.js';
import { heatReading } from '../merge-writer/trial-load.js';
import { overloadAlarm, overloaded, sessionFigures } from '../session-share.js';
import { profileHealth, repeatedLaunchFailures } from '../daemon/sessions.js';
import { workersAllowed } from '../master/worker-pool.js';
import { fixedHeavyJobLimit, heavyDrainLine, heavyJobBudget, heavyJobLimit, heavyJobsDirectory, imbalanceLine, liveSlots, readHeavyDrain, readMachines, readStrictCap, shardsOnHost, slotHolders, trialPlacementLines } from '../master/verification-slots.js';
import { budgetLine, fallbackLine, machineLine, machineName, mergeFactories, stripHostAdd } from '../model/machine-load.js';
import { lastHostFallbacks, trialRunsDirectory } from '../merge-writer/trial-run.js';
import { trialCostSummary } from '../merge-writer/trial-cost.js';
import { schedulesPaused, standingLimit } from '../master/profiles.js';
import { attemptBoundSummary } from '../master/attempt-bound.js';
import { mergeWriterSummary, quietedBaseFailures, trialImageKey, unconfirmedWriteAttention } from '../daemon/cycle-merge-writer.js';
import { baseFailureName } from '../merge-writer/base-failure-revert.js';
import { leadRepairAttention } from '../daemon/lead-repair.js';
import { servingReport, controlPlaneRecordPath, controlPlaneSummary, controlPlaneUpdateAttention, deployWatchStatus, readControlPlaneRecord } from '../deploy-watch.js';
import { deployLines } from '../deploy-commands.js';
import { breakageReport } from '../breakages.js';
import { codeSizeSummary, diagnosticsAttention, gateRecordPath, gateHoldAttention, gateSummary, gateTimeoutAttention, mergesPaused, readGateRecord } from '../batch-gate.js';
import { readLoopBehind } from '../daemon/host-diagnostics.js';
import { thisWeekReport } from '../project-memory.js';
import { qaFigures, qaWalkMissingKey } from '../model/qa-walk.js';
import { trialTestGateStatus } from '../merge-writer/trial-environment.js';
import { benchedHostAttention, connectionResetAttention, heatFallbacksInLastHour, outdatedShimAttention, readHeatFallbacks, readRemoteShardRuns, remoteShardSummary, zeroRemoteShareAttention } from '../merge-writer/remote-shards.js';
import { attemptLabel, readAttemptLaunch, type AttemptLaunch } from '../master/session-resume.js';
import { plainStage, waitingReason } from '../model/plain-stage.js';
import { isSlotWait, signoffAttention, stalledDelivery, stalledDeliveryAction, slotWaitLine } from '../daemon/master-stalled-delivery.js';
import { dispatchKey } from '../daemon/reconcile.js';
import { failureHeld, repeatedFailureCause } from '../daemon/repeated-failure.js';
import { reworkCapCause, reworkCapHeld } from '../model/rework-ground.js';
import { alertMinutesOf } from '../daemon/yard-alerts.js';
import { formatHeldLines, formatNotMovingLines, isHeldWithReason, stallAlarmKey, type HeldItem, type NotMovingItem } from '../daemon/stall-alarm.js';
import { plannerBufferStatus, plannerDraftAttention } from '../daemon/planner.js';
import { starvedShare } from '../daemon/supply-history.js';
import { stoppedRoles, type StoppedRole } from '../master/stopped-roles.js';
import { deliverySpeed, reviewTimes, type MergedItem, type SpeedEvent } from '../pipeline-speed.js';
import type { FlowAnswer, FlowReport } from '../server/flow.js';
import { costPerMergeText, type CostSummary } from '../model/token-costs.js';
import { type FleetView, type RegistryStopgap } from '../model/registry.js';
import { observeApplications } from '../production-watch.js';
import { appRelease } from '../app-url.js';
import { applicationAttention, reworkAttention } from '../master/attention.js';
import { trialFloorAttention, trialMemoryAttention } from '../merge-writer/trial-load.js';
import { humanDecisionLabel, openHumanRequests, parkedOnHuman } from '../model/human-request.js';
import { hostsNeedingOwnerAdd } from '../model/loop-presence.js';
import { humanAsk } from '../model/human-ask.js';
import { blockerSince } from '../model/work.js';
import { formatAge } from '../model/duration.js';
import { quotedTextIsData, trustedSender } from '../trusted-sender.js';
import { loadProjectDelivery, parseProjectDelivery } from '../model-boundary/project-applications.js';
import { readConfigWithName } from '../model/repository-policy.js';
import { currentConfigName } from '../model-boundary/repository-policy.js';
import { backedOffProfiles, readDispatchCursor } from '../dispatch/cursor.js';
import { leadSessionsRunning, remoteWorkerRuns, runningReviewPlaces, runningWorkerPlaces } from '../headless-session.js';
import { configuredHostReadings, readHosts, sessionCooldown } from '../hosts.js';
import { builderSessionCounts, leadSessionsOf, loadWaitDetailOf, loadWaitPhrase } from '../remote-session.js';
import { readReviewLedger } from '../reviewer.js';
import { benchResultsPath, benchStatus, readBenchResults } from '../bench.js';
import { repeatedFailureAttention } from '../model/incidents.js';
import { ownerAttentionLine } from '../check-in-author.js';
import { readImagePulls, slowPullAttention } from '../install/image-pulls.js';
import { githubCallsSummary } from '../daemon/github-calls.js';
import { activeContainedFailures, containedStepLabel } from '../model/contained-step.js';
import type { LockHold, SlowQuery } from '../store/slow-queries.js';
import { accountAllowances, allowanceAttention, brokenShellAttention, checkFaultAttention, gateHostCauseAttention, herdrSnapshotAttention, hostCauseAttention, launchCooldownAttention, lockHoldAttention, loggedOutAttention, reconciliationLine, reviewLaunchAttention, slowQueryAttention, slowReconcileAttention, staleHoldAttention, unlaunchableWorkerAttention, unspecifiedModelAttention, wrongModelAttention, workerFleet, type LastReconcile } from './master-status-attention.js';
export { accountAllowances, allowanceAttention, brokenShellAttention, checkFaultAttention, gateHostCauseAttention, herdrSnapshotAttention, hostCauseAttention, launchCooldownAttention, lockHoldAttention, loggedOutAttention, reconciliationLine, reviewLaunchAttention, slowQueryAttention, slowReconcileAttention, slowReconcileBoundMs, unspecifiedModelAttention, wrongModelAttention, type LastReconcile } from './master-status-attention.js';

/** GY-3105: an item's whole non-routine ledger, oldest first, paged by cursor to the end; null when any page cannot be read.
 *  GY-3762: each row's stage alone; the whole documents were 580 MB a run on the live install. */
export async function itemLedger(masterApi: (path: string) => Promise<any>, id: string): Promise<SpeedEvent[] | null> {
  const events: SpeedEvent[] = [];
  let cursor: string | null = null;
  try {
    do {
      const page: { events: SpeedEvent[]; page: { nextCursor: string | null } } = await masterApi(`events?work=${id}&order=asc&limit=1000&view=page&payload=stage${cursor ? `&cursor=${cursor}` : ''}`);
      events.push(...page.events);
      cursor = page.page.nextCursor;
    } while (cursor);
  } catch { return null; }
  return events;
}

const short = (sha: string | null | undefined) => sha ? sha.slice(0, 12) : null;

/** The install's first release, even when later items land before it or it is held and released again. */
async function firstItemLine(api: (path: string) => Promise<any>): Promise<string> {
  try {
    const [released] = await api('events?kind=ready&order=asc&limit=1&payload=none');
    const [merged] = released ? await api(`events?work=${released.work_id}&kind=merge-writer.delivered&order=asc&limit=1&payload=details`) : [];
    if (!merged) return 'First item: no first item has merged yet';
    const minutes = Math.round((Date.parse(merged.details.mergedAt) - Date.parse(released.created_at)) / 6000) / 10;
    return `First item: ${minutes} min from release to merge`;
  } catch { return 'First item: timing unavailable; retry status'; }
}

/** One open item's line: its plain stage (GY-2988; Waiting with its reason, GY-3095; a worker slot wait with its earliest slot or reset, GY-5082), its attempt (and the one it resumed, GY-2971), who holds it, the head it submitted, and what blocks it. `dispatch` is the loop's own record of the item's current dispatch. */
export function itemLine(item: Work, now: number, launched: AttemptLaunch | null = null, dispatch?: DaemonAction) {
  const lease = item.lease && Date.parse(item.lease.expiresAt) > now ? item.lease : null;
  const stage = plainStage(item, now);
  const failures = activeContainedFailures(item);
  const loadWait = dispatch?.state === 'waiting' && dispatch.detail.includes(loadWaitPhrase) ? dispatch.detail.slice(dispatch.detail.indexOf(loadWaitPhrase)) : null;
  const slotWait = loadWait ?? (dispatch?.state === 'waiting' && isSlotWait(dispatch.detail) ? slotWaitLine(dispatch.detail) : null);
  return { key: item.key, title: item.title, stage, ...(item.horizon && item.horizon !== 'now' ? { horizon: item.horizon } : {}), ...(slotWait ? { waiting: slotWait } : stage === 'Waiting' ? { waiting: waitingReason(item) } : {}), attempt: attemptLabel(item.epoch, launched), owner: lease?.owner ?? null, humanOwner: item.owner ?? null, head: short(item.candidate?.sha),
    blocker: item.blocker ?? (item.humanRequest && !item.humanRequest.answer ? `waits on a human: ${item.humanRequest.needed}` : null),
    ...(failures.length ? { containedFailures: failures } : {}) };
}

/** Read npm's latest release without confusing it with the managed repository's serving state. */
export async function npmPublishedVersion(run: ChildRun): Promise<string> {
  try {
    const version = JSON.parse(String(await run('npm', ['view', '@cryptob1/mainworks', 'version', '--json', '--registry=https://registry.npmjs.org/'], { timeoutMs: 5_000 })));
    return typeof version === 'string' && version ? version : 'not published';
  } catch (error) {
    return /E404/.test(String(error)) ? 'not published' : 'unavailable';
  }
}

/** The `master status` page. `run` reads main's tip from the checkout's remote-tracking ref; the deploy unit fetches it. */

/** GY-3704, GY-4245: each machine's load line once (with factories using it), a compute host's with its last check fallback until a check next runs there. */
const hostFallbackLines = (root: string, factoriesByMachine: ReadonlyMap<string, readonly string[]>) => {
  const fallbacks = lastHostFallbacks(root);
  return (readMachines(heavyJobsDirectory()) ?? []).map(read => {
    const factories = read.local ? [] : mergeFactories(read.factories, factoriesByMachine.get(machineName(read.name)));
    const machine = { ...(read.local ? read : { ...read, shards: shardsOnHost(heavyJobsDirectory(), read.name) }), ...(factories.length ? { factories } : {}) };
    const fallback = fallbacks.get(machine.name);
    return fallback ? `${machineLine(machine)} · ${fallbackLine(fallback)}` : machineLine(machine);
  });
};

const startingStatus = (controlPlane?: unknown) => ({
  starting: true,
  detail: 'The control plane is starting; status shows the board once startup completes',
  ...(controlPlane ? { controlPlane } : {}),
});

/** GY-3593: when the caretaker last ran and its result; GY-5750: with the day's trial checkout sweep, when there was one. */
export function caretakerLine(state: Pick<DaemonState, 'caretaker' | 'leftovers'> | null | undefined, now: number) {
  const ran = state?.caretaker ? `Last ran ${formatAge(Date.parse(state.caretaker.at), now)} ago: ${state.caretaker.result}` : 'Not run yet';
  const { trialCheckouts, trialCheckoutBytes } = state?.leftovers.counts ?? { trialCheckouts: 0, trialCheckoutBytes: 0 };
  return trialCheckouts ? `${ran}. Swept ${trialCheckouts} trial checkout${trialCheckouts === 1 ? '' : 's'} today (${Math.round(trialCheckoutBytes / 1e6)} MB)` : ran;
}
/** GY-4001, GY-4065: `master status` — while the control plane restarts or starts up (including when unreachable / health returns nothing), it answers that it is starting with no board or worker counts, never an empty board. */
export const masterStatus = (root: string, master: MasterConfig, masterApi: (path: string) => Promise<any>, run: ChildRun = defaultChildRun) =>
  masterStatusReport(root, master, masterApi, run).then(report =>
    report.controlPlane.reachable ? report : startingStatus(report.controlPlane),
  ).catch(error => {
    if ((error?.status === 503 && /"starting":true/.test(String(error.message))) || error?.status === 502 || error?.status === 503 || error?.status === 504) {
      return startingStatus();
    }
    throw error;
  });

export async function masterStatusReport(root: string, master: MasterConfig, masterApi: PlaneRead, run: ChildRun = defaultChildRun) {
  const firstItemRead = firstItemLine(masterApi);
  // An unreachable control plane (GY-2966) is reported, not thrown: since when, the server's last exit and the free disk space, as the loop recorded them.
  let unreachable: string | null = null;
  // GY-3699: the flow numbers come from their own route, read beside the other reads so a slow or failed read delays nothing; a failure carries its reason.
  // GY-5456: a read never waits for the computation (src/server/flow.ts): until the server has a report it answers that the flow is not measured, and why when a computation failed.
  const flowRead: Promise<FlowReport | { error: string }> = Promise.resolve().then(() => masterApi('flow')).then((body: FlowAnswer): FlowReport | { error: string } => 'measured' in body
    ? { error: body.error ? `The flow numbers could not be measured: ${body.error}; the server measures them again within a minute` : 'The flow numbers are not measured yet: the server measures them within a minute of its start; read status again' } : body)
    .catch(error => ({ error: `The flow numbers could not be read: ${error instanceof Error ? error.message : String(error)}` }));
  // GY-5627: cost per merged item beside the flow, from the Costs summary's per-shipped figure.
  const costRead = Promise.resolve().then(() => masterApi('costs?days=7')).then((body: CostSummary) => costPerMergeText(body?.windows), () => costPerMergeText(null));
  const notMovingRead = Promise.resolve().then(() => masterApi('not-moving')).then(body => ({
    notMoving: Array.isArray(body?.notMoving) ? body.notMoving as NotMovingItem[] : [],
    held: Array.isArray(body?.held) ? body.held as HeldItem[] : [],
  }), () => ({ notMoving: [] as NotMovingItem[], held: [] as HeldItem[] }));
  // GY-5720: the read names the settled-deliveries view in its own path. A caller that forwards no view header (a
  // stand-in answering by path alone) then still receives the closed items lead status counts.
  const [snapshot, runtime, credentials, state] = await Promise.all([(masterApi('work-snapshot?view=bounded') as Promise<{ work: Work[]; now: string; workerVerifications?: Awaited<ReturnType<typeof pendingWorkerVerifications>> }>).catch(error => {
    if (typeof error?.status === 'number') throw error;
    unreachable = error instanceof Error ? error.message : String(error);
    return { work: [] as Work[], now: new Date().toISOString(), workerVerifications: [] };
  }), observeHerdrAgents(run), inspectWorkerCredentials(root, master.workers), readDaemonState(root, master).catch(() => null)]);
  // The registry as this host's launches see it (GY-3095): a role nothing can launch on is the plain stopped signal.
  const fleet = unreachable ? null : await (masterApi(`agent-registry?host=${encodeURIComponent(master.hostId)}`) as Promise<FleetView>).catch(() => null);
  // The install master lists only unowned items; count personal scopes so the operator still sees them.
  const personalScopes = master.forPerson ? 0 : snapshot.work.filter(item => item.owner).length;
  // GY-3418: every merge counts against the host's CPU, whoever's scope it is in.
  const mergedAt = snapshot.work.flatMap(item => item.stage === 'done' ? [item.delivery?.mergedAt ?? item.observation?.mergedAt].filter((at): at is string => !!at) : []);
  snapshot.work = snapshot.work.filter(item => (item.owner ?? null) === (master.forPerson ?? null));
  const now = Date.parse(snapshot.now) || Date.now();
  // The managed repository's release health reads only what its own deployment records as served,
  // and only a record that names this repository as the one it serves. The control plane's deploy
  // unit writes the same file for the revision its loop restarts onto; for an install managing a
  // different repository that record names the control plane's code, not the game's, and neither it
  // nor the control plane's own build revision (state.release, the Mainworks build this loop
  // loaded) ever stands in as the game's release health (GY-2951, GY-2955). What the repository's
  // declared serve serves (GY-2976) is its own serving truth instead: the served commit, whether it
  // is main, the URL and the last build failure (servingReport reads main's tip from the checkout's
  // remote-tracking ref; the deploy unit fetches it).
  const report = await servingReport(root, master.repository, master.baseBranch, args => Promise.resolve(run('git', ['-C', root, ...args])).then(String));
  const serving = {
    onboarding: report.onboarding,
    unconfigured: report.unconfigured, commit: short(report.commit), main: short(report.main), atMain: report.atMain,
    failedDeploy: report.failedDeploy ? { tip: short(report.failedDeploy.tip), reason: report.failedDeploy.reason, restoring: short(report.failedDeploy.restoring) } : null,
    // A repository that declares no node application reports exactly what it reported before it (GY-2976), with the serve fields null.
    ...(report.serve ? { pending: report.pending, serve: report.serve } : { serve: null }),
  };
  // GY-3204: each declared application with a versionUrl, as its host serves it against main.
  // GY-3459: declared as main's mainworks.json declares them, not the checkout's own (possibly stale) copy;
  // a declaration that does not parse is named, never read as no applications.
  const git = (args: readonly string[]) => Promise.resolve(run('git', ['-C', root, ...args])).then(String);
  let declared: ReturnType<typeof loadProjectDelivery>['applications'] = [], declarationError: string | null = null;
  let declarationFile: string = currentConfigName(root);
  try {
    const shown = report.main ? await readConfigWithName(file => git(['show', `${report.main}:${file}`])).catch(() => null) : undefined;
    if (shown) declarationFile = shown.file;
    declared = shown === undefined ? loadProjectDelivery({}, root).applications : shown === null ? [] : parseProjectDelivery(shown.value, `repository config on ${master.baseBranch}`).applications;
  } catch (error) { declarationError = error instanceof Error ? error.message : String(error); }
  const observed = await observeApplications(declared, report.main, git);
  // GY-3434: first, where the app runs — main's app.url with its machine, serving commit and deploy time, or the setting to add.
  const app = await appRelease(git, report, master.hostId);
  const applications = [{ id: 'app', url: app.url, machine: app.machine, serving: short(app.commit), deployedAt: app.deployedAt, ...(app.refused ? { refused: app.refused } : {}), ...(app.missing ? { missing: app.missing } : {}) },
    ...observed.map(app => ({ id: app.id, serving: short(app.serving), main: short(app.main), state: app.state, ...(app.reason ? { reason: app.reason } : {}) }))];
  const health = state ? profileHealth(master.workers, credentials, runtime.agents, state, now, snapshot.work) : [];
  const session = master.forPerson ? state?.personalMasters[master.forPerson] : state?.master;
  const masterAgent = session?.agentName ? runtime.agents.find(agent => agent.name === session.agentName || (!!session.pane && agent.pane_id === session.pane)) : undefined;
  const { screen: masterScreen, error: screenError } = session?.agentName ? await readSessionScreenOrError(masterAgent?.pane_id ?? session.agentName, run) : { screen: undefined, error: null };
  // GY-5304: a Lead whose pane shows its runtime's login refusal, or whose account the registry already holds as not logged in, says so until the loop relaunches it.
  const loginExpired = (!!masterScreen && !!detectPaneLoggedOut(masterScreen)) || fleet?.accounts?.find(account => account.name === session?.account)?.loggedIn === false;
  const loop = state ? daemonSummary(state, now, master.run.intervalSeconds * 1000, master.hostId, masterAgent) : null;
  const sessions = snapshot.work.flatMap(item => (item.sessions ?? []).filter(session => session.state === 'running')
    .map(session => ({ work: item.key, id: session.id, kind: session.kind, pane: session.pane, live: runtime.available ? runtime.agents.some(agent => !!session.pane && agent.pane_id === session.pane) : null,
      // A live worker attempt names its bound (GY-2961): how long is left, what extends it, and the ceiling.
      ...(session.kind === 'implementation' ? { attempt: attemptBoundSummary(item, session, master.run, now) } : {}) })));
  // GY-2958: the trial's test gate for this checkout — ci-tests, repository checks, or an explicit
  // "no test check configured" so a managed repository never looks like it trials with zero tests.
  const trialTests = trialTestGateStatus(root);
  const recorded = state?.controlPlane ?? null;
  const controlRecord = readControlPlaneRecord(controlPlaneRecordPath(root));
  const controlUpdate = controlPlaneSummary(controlRecord, now);
  const open = snapshot.work.filter(item => item.stage !== 'done');
  // GY-3280: every recorded worker blocker is attention the cycle it lands, naming the item, the
  // blocker and how long it has waited — the master session is prompted the same cycle. GY-3394:
  // however long it stands it stays the Master's (the Master page carries it too), never the
  // owner's Needs you.
  const blockerAttention = open.filter(item => item.blocker && !parkedOnHuman(item)).map(item => {
    const since = blockerSince(item);
    return { subject: item.key, text: `${item.key}'s blocker${since !== null ? ` has waited ${formatAge(since, now)}` : ''}: ${item.blocker}`,
      next: `Clear the cause, then mainworks master unblock ${item.key} REASON` };
  });
  // GY-3503: every open human request once, with its age and the exact answer; past an hour it is overdue.
  const humanAttention = openHumanRequests(open, now).map(row => ({ subject: row.work,
    text: `${row.work} waits on you${row.waitedMs > 60 * 60_000 ? ' (overdue)' : ''} for ${formatAge(row.request.at, now)}: ${humanAsk(row.request)}`, next: row.answer.cli }));
  const leaseLosses = open.flatMap(item => {
    const run = state?.failureRuns[item.id];
    return run?.kind === 'lease' && failureHeld(run)
      ? [{ subject: item.key, text: repeatedFailureCause(run)!.detail, next: `Diagnose the lease loss, then mainworks master rework ${item.key} REASON` }] : [];
  });
  // GY-4779: a base failure the merge writer's own revert answered or is answering is no stall: the hold lifts by itself.
  const searching = state?.mergeWriter.baseRevert?.searching, inFlightRevert = state?.mergeWriter.inFlight?.revert;
  const stalled = stalledDelivery(open, quietedBaseFailures(state?.mergeWriter));
  const reverting = searching ? { tip: searching.tip, files: searching.files }
    : inFlightRevert && 'failureTip' in inFlightRevert ? { tip: inFlightRevert.failureTip, files: inFlightRevert.failingFiles } : null;
  const launched = await Promise.all(open.map(item => readAttemptLaunch(root, item.key)));
  // GY-3105: delivery speed from the event ledger for the last merged items, computed now.
  const merged: MergedItem[] = unreachable ? [] : await Promise.all(snapshot.work.filter(item => item.stage === 'done' && (item.delivery?.mergedAt ?? item.observation?.mergedAt))
    .sort((a, b) => Date.parse(b.delivery?.mergedAt ?? b.observation!.mergedAt!) - Date.parse(a.delivery?.mergedAt ?? a.observation!.mergedAt!)).slice(0, 50)
    .map(async item => ({ key: item.key, mergedAt: (item.delivery?.mergedAt ?? item.observation!.mergedAt)!, attempts: item.pipeline?.attempts?.length ?? 0,
      events: await itemLedger(masterApi, item.id), reviews: reviewTimes(item) })));
  const stopped = stoppedRoles(fleet, now, master.run.intervalSeconds * 1000, session?.session ?? null);
  // GY-3235: a profile skipped after failing its launch probe twice, with the cause, while its backoff stands.
  const cursor = await readDispatchCursor(root, master).catch(() => null);
  const reviews = cursor ? (await readReviewLedger(root).catch(() => null))?.reviews ?? [] : [];
  const backedOff = backedOffProfiles(cursor ?? { profileBackoff: {} }, now)
    .map(entry => ({ subject: `${entry.role} profile ${entry.profile}`, text: `Backed off until ${entry.until}, the next profile launches instead: ${entry.cause}`, next: 'Grant the path the launch probe names; the profile is tried again once its backoff ends' }));
  // GY-3413: an item whose worker launch failed the same way twice waits out its backoff, one line naming the reason and the retry.
  const launchFailures = (state ? repeatedLaunchFailures(state, now) : []).flatMap(entry => {
    const item = open.find(candidate => candidate.id === entry.id);
    return item ? [{ subject: item.key, text: `${item.key}'s worker launch failed ${entry.failures} times with the same reason, so it is not relaunched until ${entry.until}: ${entry.reason}`,
      next: `Repair the cause the reason names; the loop launches ${item.key} again once its backoff ends` }] : [];
  });
  // GY-5069: each account held off a host after a quick launch failure, with its reason and end.
  const cooled = state ? launchCooldownAttention(state, now) : [];
  const reworkCaps = open.flatMap(item => {
    const cap = reworkCapCause(item);
    return cap ? [{ subject: item.key, text: cap.detail, next: `Revise requirements (mainworks master requirements ${item.key} FILE REASON), split (mainworks master create FILE), or park (mainworks master hold ${item.key} REASON)` }] : [];
  });
  const reworked = reworkAttention(open.filter(item => !reworkCapHeld(item)));
  // GY-3331: a product review that could not run, one line per item — the fault is the launch's
  // or the reviewer's own environment, retried on another eligible reviewer, never the worker's.
  const couldNotRunReviewKeys = new Set<string>();
  const couldNotRunReviews = open.flatMap(item => {
    const review = item.productReview;
    if (!review || review.verdict !== 'could-not-run' || review.sha !== item.candidate?.sha) return [];
    couldNotRunReviewKeys.add(item.key);
    const repro = activeContainedFailures(item).find(entry => entry.step === 'review')?.repro;
    return [{ subject: item.key, text: `${item.key}'s product review could not run on ${review.sha.slice(0, 12)}: ${(review.findings.split('\n')[0] ?? '').slice(0, 300)}; another eligible reviewer is tried, and the item never returns to its worker for this`,
      next: repro ? `Reproduce with: ${repro}` : 'Fix what the review names (its MAINWORKS_URL, the Mainworks CLI, or a browser tool on the reviewer\'s PATH), or route product review to a runtime that has them' }];
  });
  // GY-4120, GY-4158: a failed contained step (review, proof or worker) without a could-not-run review line surfaces one with its repro command.
  const containedFailureAttention = open.flatMap(item => activeContainedFailures(item).flatMap(entry => {
    if (entry.step === 'review' && couldNotRunReviewKeys.has(item.key)) return [];
    const head = entry.sha ?? item.candidate?.sha ?? null;
    return [{
      subject: item.key,
      text: `${item.key}'s ${containedStepLabel[entry.step].toLowerCase()} failed${head ? ` on ${head.slice(0, 12)}` : ''}: ${(entry.error.split('\n')[0] ?? '').slice(0, 300)}`,
      next: `Reproduce with: ${entry.repro}`,
    }];
  }));
  // GY-3299: worker-pool growth the loop could not do, with the cause and the capacity it leaves, until growth succeeds.
  // GY-3304: a drain stands until master resume; it names why and who asked.
  const drain = readHeavyDrain(heavyJobsDirectory()), strictCap = readStrictCap(heavyJobsDirectory(), now);
  const standing = (limit: { value: number; until: string } | undefined) => standingLimit(limit, now) === undefined ? null : limit!;
  const fixedLimit = fixedHeavyJobLimit(heavyJobsDirectory());
  // GY-3701: a leftover limit file switches off the budget's scaling with the ready hosts.
  // GY-3706: this machine overloaded for 5 minutes while a ready host sits more than half free.
  const imbalance = imbalanceLine(heavyJobsDirectory(), now);
  const imbalanceAttention = imbalance ? [{ subject: 'shard placement', text: imbalance, next: 'See where the latest trial placed its shards under remoteShards; file a fix if hosts stay idle' }] : [];
  const fixedLimitAttention = fixedLimit ? [{ subject: 'heavy-job budget', text: `The heavy-job budget is fixed at ${fixedLimit.fixed} by ${fixedLimit.file}; without it the ready machines give ${fixedLimit.scaled}.`, next: 'mainworks master config hostHeavyJobs=auto' }] : [];
  const drained = drain ? [{ subject: 'heavy work', text: heavyDrainLine(drain), next: 'mainworks master resume once the quiet window is over' }] : [];
  const growth = state?.actions[workerGrowthKey]?.state === 'failed' ? [{ subject: 'worker pool', text: state.actions[workerGrowthKey]!.detail, next: 'Fix the cause named; the next loop cycle adds the missing worker profiles and clears this' }] : [];
  // GY-3328: the trial host lacks the trial image and could not provision it, until a trial runs again.
  const trialImageFault = state?.actions[trialImageKey]?.state === 'failed' ? [{ subject: 'trial image', text: state.actions[trialImageKey]!.detail, next: 'Fix Docker on the trial host as the error names; the next merge trial provisions the image again and clears this' }] : [];
  // GY-3336: the remote refusing the fetch of the base branch — one line quoting the remote's
  // refusal and the fix — while the loop's backoff stands.
  const fetchRefused = state?.actions[fetchRefusalKey]?.state === 'failed' ? [{ subject: 'the repository', text: state.actions[fetchRefusalKey]!.detail, next: 'Fix what the line names; the loop fetches again once its backoff passes and clears this' }] : [];
  // GY-3336: the master session's launch failing the same way three times — one line while the
  // loop's backoff stands, instead of a failed pane per cycle.
  // GY-5246: a Lead launch held on the folder-trust prompt for a settings file — one line until the file changes.
  const launchRefused = state?.actions[masterLaunchKey];
  const trustHold = session?.trustHold;
  const launchBackoff = trustHold ? [{ subject: 'the Lead', text: trustHoldLine(trustHold.file), next: trustHoldNext(trustHold.file, trustHold.leadRules) }]
    : launchRefused?.state === 'failed' && launchRefused.attempts >= masterLaunchBackoffAfter
    ? [{ subject: 'the master session', text: launchRefused.detail, next: 'Repair the cause the failure names; the loop launches the master again once its backoff passes' }] : [];
  // GY-3293: a cycle step failing the same way ten consecutive cycles — attention naming the step
  // and the error, raised by the loop itself (the same line the dashboard's Setup page carries as
  // its Needs you item), so it reaches the operator even with no master session to prompt.
  // GY-3344: each message a reporter (another install's Master) sent that the Master has not replied to, naming the sender.
  // GY-3345: one this Master sent a peer is not; a peer's message is answered with master send, which carries the reply back.
  const messages: { id: number; from: string; to?: string; peer?: true; text: string; at: string; replies: unknown[] }[] = unreachable ? [] : await Promise.resolve().then(() => masterApi('master/messages')).then(body => Array.isArray(body?.messages) ? body.messages : [], () => []);
  // GY-5106: a sender whose peer token verified is that install's Lead, a trusted agent of the same owner; what it quotes from outside stays data.
  const messageAttention = messages.filter(message => !message.to && !message.replies.length).reverse().map(message => ({ subject: `message ${message.id} from ${message.from}`,
    text: `${message.peer ? `${trustedSender('Lead', message.from)}, ` : `${message.from} `}wrote ${formatAge(message.at, now)} ago: ${message.text}${message.peer ? ` ${quotedTextIsData}` : ''}`, next: master.peers?.some(peer => peer.name === message.from)
      ? `Act on it, then mainworks master send ${message.from} --reply ${message.id} TEXT (or master reply ${message.id} TEXT to dismiss it without sending)` : `Act on it, then mainworks master reply ${message.id} TEXT` }));
  const stepFailureAttention = standingStepFailures(state ?? { actions: {} }).map(detail => ({ subject: 'the master loop', text: detail, next: 'Read the loop journal for the failing step and repair its cause; the alert clears on the first cycle the step succeeds' }));
  // GY-4489: three or more consecutive failed cycles raise one incident line, read from the live loop's presence when persist itself failed.
  const serverCycleFailure: string | null = unreachable ? null : await Promise.resolve().then(() => masterApi('status')).then(body => typeof body?.setup?.cycleFailure === 'string' && body.setup.cycleFailure.trim() ? body.setup.cycleFailure.trim() : null, () => null);
  const cycleFailure = cycleFailureIncident(state?.failures) ?? serverCycleFailure;
  const cycleFailureAttention = cycleFailure ? [{ subject: 'the master loop', text: cycleFailure, next: 'mainworks lead restart (or fix the failing step; the incident clears on the next completed cycle)' }] : [];
  // GY-3383: the gate record once — a held batch gate is one attention line naming the hold and its reason.
  const gateRecord = readGateRecord(gateRecordPath(root));
  // GY-5632: and, while approved heads wait for a red main to verify, the one line naming the failing case and how many wait.
  const paused = mergesPaused(gateRecord, snapshot.work);
  const heldGateAttention = [...paused ? [{ subject: 'the merge queue', text: paused.line, next: `Fix ${paused.red} on main; the waiting heads land once the release check verifies main` }] : [], ...gateHoldAttention(gateRecord, now), ...gateTimeoutAttention(gateRecord), ...diagnosticsAttention(gateRecord, now)];
  // GY-4833: one line when the loop runs a revision behind main, naming why.
  const loopBehind = (await readLoopBehind(root, master.baseBranch, state?.release?.commit ?? null, run)).line;
  const loopBehindAttention = loopBehind ? [{ subject: 'the loop', text: loopBehind, next: 'It catches up once main is verified and served; lead diagnose shows what each part runs' }] : [];
  // GY-3450: a gate in flight whose checks have not started for five minutes, naming who holds the host's heavy-job slots.
  const gateStalled = state?.actions[gateStallKey]?.state === 'failed' ? [{ subject: 'the batch gate', text: state.actions[gateStallKey]!.detail, next: 'Free a host heavy-job slot (stop the stuck holder it names); the alarm clears once a gate check starts' }] : [];
  // GY-3438: a session using far more than its share of a saturated machine for five minutes raises the overload alarm, naming it.
  // GY-3624: the flow numbers for 6 hours, 24 hours and 7 days, and one attention line when a station's slowest tenth waits over an hour.
  const flowAnswer = await flowRead;
  const flow = 'error' in flowAnswer ? null : flowAnswer;
  const flowAttention = flow?.attention ? [flow.attention] : [];
  const heldWork = open.filter(isHeldWithReason);
  const heldKeys = new Set(heldWork.map(item => item.key));
  const notMovingBody = await notMovingRead;
  const notMoving = formatNotMovingLines(notMovingBody.notMoving.filter(item => !heldKeys.has(item.key)));
  const heldItems = notMovingBody.held.length
    ? notMovingBody.held
    : heldWork.map(item => ({ key: item.key, title: item.title, stage: item.stage, ageMs: 0, reason: item.holdReason!.trim() }));
  const held = formatHeldLines(heldItems);
  // GY-3850: one line while no owner is named; commits are then authored 'Mainworks'.
  const ownerAttention = unreachable ? [] : await Promise.resolve().then(() => masterApi('owner')).then(body => body && 'owner' in body && !body.owner ? [{ subject: 'commit author', text: ownerAttentionLine, next: 'It clears once the owner is named' }] : [], () => []);
  // GY-5074: one line while a Builder launch waits for a machine under its core count, naming each machine and its load;
  // GY-5434: and each account's refusal the dispatch collected, so the Lead reads the real cause, not the last account tried.
  const loadWait = latestLoadWait(state?.actions);
  const loadWaitAttention = loadWait ? [{ subject: 'Builders', text: `New Builders wait: ${loadWaitDetailOf(loadWait.detail)}`, next: 'Nothing to do: the next Builder starts once a compute host or the lead host has room' }] : [];
  const overloadAttention = overloaded(state?.sessions ?? [], now).map(session => ({ subject: session.name ?? session.unit, text: `Overload: ${overloadAlarm(session, now)}`, next: 'The session is only held to its share, not stopped; see what it runs on the Workers page' }));
  // GY-3757: the slowest database query of the last 10 minutes, by name, when it ran past 3 s.
  // GY-4490: with the server's last reconciliation tick duration, flagged when over 10 s.
  const slowRead: { slowest?: SlowQuery | null; lockHold?: LockHold | null; lastReconcile?: LastReconcile | null } = unreachable ? {} : await Promise.resolve().then(() => masterApi('slowest-query')).then(body => body ?? {}, () => ({}));
  const slowest = slowRead.slowest ?? null;
  const lastReconcile = slowRead.lastReconcile ?? null;
  const reconciliation = reconciliationLine(lastReconcile, now);
  // GY-4005: one line once the database passes 80% of its bound. GY-4408: database size and five largest event kinds.
  const databaseRead: { warning?: string | null; size?: string | null; compaction?: string; largestEventKinds?: string } | null = unreachable ? null : await Promise.resolve().then(() => masterApi('database-bound')).then(body => body ?? null, () => null);
  const databaseBound = databaseRead?.warning ?? null;
  const databaseAttention = databaseBound ? [{ subject: 'database', text: databaseBound, next: 'Do what the line names; it clears once the database is under 80% of its bound' }] : [];
  // GY-3634: the latest trial benchmark beside the median of the previous ten on the same file list, with one attention line on >25% wall regression.
  const bench = benchStatus(readBenchResults(benchResultsPath(root)));
  const remoteRuns = readRemoteShardRuns(root);
  // GY-4245: shared machine list, grouped per machine with factories; listed machines never prompt for host add.
  const listedHosts = await readHosts().catch(() => []);
  const listedMachines = new Set(listedHosts.map(host => machineName(host.target)));
  const factoriesByMachine = new Map<string, readonly string[]>(listedHosts.map(host => [machineName(host.target), host.factories ?? []]));
  const stateHosts = configuredHostReadings(state?.hosts ?? [], listedHosts).map(host => {
    const factories = host.local ? [] : mergeFactories(host.factories, factoriesByMachine.get(machineName(host.host)));
    return factories.length ? { ...host, factories } : host;
  });
  // GY-4070: the GitHub API calls the loop made in the last hour by source, the limit remaining from GitHub's response headers, and the slowdown of its observation polling while the hour holds the share.
  const github = state ? githubCallsSummary(state.github, master.run.githubCallSharePercent, now) : null;
  const plannerDrafts = plannerDraftAttention(open);
  const plannerBuffer = plannerBufferStatus(open, now, master.run.plannerDraftBuffer);
  return {
    // GY-3778: the empty-board alarm, when standing.
    stallAlarm: state?.actions[stallAlarmKey]?.detail ?? null,
    // GY-5661: the four outcome numbers of the last 24 hours beside their limits, any past its limit marked.
    outcomes: flow?.outcomes ? outcomeLine(flow.outcomes) : null,
    pinnedCli: pinnedCliLine(state),
    // GY-4000: open items that have stopped moving, oldest first, at most five plus rest count; omitted when none.
    ...(notMoving.length ? { notMoving } : {}),
    // GY-4046: items deliberately held by the Lead with a reason, shown separately from notMoving.
    ...(held.length ? { held } : {}),
    // GY-3593: when the caretaker last ran, and its result line.
    // GY-4490: the server's last reconciliation time in one line, flagged when over 10 s.
    ...(reconciliation ? { reconciliation } : {}),
    // GY-4408: database size and the five event kinds taking the most space (bytes, rows, oldest row age).
    ...(databaseRead?.size ? { database: databaseRead.size } : {}),
    ...(databaseRead?.largestEventKinds ? { largestEventKinds: databaseRead.largestEventKinds } : {}),
    // GY-4080: the last compaction run, with the rows and bytes it removed by kind.
    ...(databaseRead?.compaction ? { compaction: databaseRead.compaction } : {}),
    caretaker: caretakerLine(state, now),
    // GY-4332: when the deploy watch's last pass ran, what it saw, and whether it is stale (>10m).
    deployWatch: deployWatchStatus(controlRecord, now),
    // GY-3890, GY-4396, GY-4585, GY-5043: whether the planner is on (or off with who turned it off), how many open planner drafts await criteria, the waiting drafts+ready buffer count against its minimum, and the loop's planner record (at, filedAt, result, failures, nextAt).
    // GY-5165: while the owner's pause stands, the one line saying the daily full run and planner are paused, by whom, since and until when.
    ...(schedulesPaused(master.run, now) ? { schedules: `Full runs and planner paused by ${master.run.schedules!.by} since ${master.run.schedules!.at}${master.run.schedules!.until ? ` until ${master.run.schedules!.until}` : ''}. Resume: mainworks lead config schedules=on` } : {}),
    planner: {
      ...(master.run.planner?.enabled === false
        ? { on: false, by: master.run.planner.by, at: master.run.planner.at }
        : { on: true }),
      draftsAwaitingCriteria: plannerDrafts.length,
      buffer: { count: plannerBuffer.count, min: plannerBuffer.min },
      ...(state?.planner ? { lastRun: state.planner } : {}),
    },
    // GY-5233: the last plan review the Lead was woken for, and its cause.
    ...(state?.master.lastReview ? { lastReview: state.master.lastReview } : {}),
    // GY-4302: every remaining owner ask in one line with the reason it needs a person.
    ownerAsks: ownerAskLines({
      openHumanRequests: openHumanRequests(open, now),
      loggedOutAccounts: (fleet?.accounts ?? []).filter(account => account.enabled && account.roles.length && account.loggedIn === false && account.ineligible),
      missingCommitOwner: ownerAttention.length > 0,
      hostOwnerAdds: hostsNeedingOwnerAdd(stateHosts),
      appArmorNeeded: [...trialImageFault, ...stepFailureAttention].some(entry => /mainworks-trial|apparmor_parser/i.test(entry.text)),
    }),
    // GY-3095: the pipeline has stopped where a role cannot launch; each line names the role, the refusal, how long it has lasted and the next command.
    // GY-3204: and each application whose versionUrl lags main or fails to answer.
    attention: [...cycleFailureAttention, ...herdrSnapshotAttention(state), ...signoffAttention(open, now), ...plannerDrafts, ...humanAttention, ...reworkCaps, ...leaseLosses, ...blockerAttention, ...staleHoldAttention(open, now), ...drained, ...fixedLimitAttention, ...imbalanceAttention, ...growth, ...trialImageFault, ...leadRepairAttention(state), ...gateHostCauseAttention(state), ...unconfirmedWriteAttention(state?.mergeWriter, now), ...trialFloorAttention(), ...trialMemoryAttention(), ...stopped, ...launchFailures, ...cooled, ...reworked, ...couldNotRunReviews, ...containedFailureAttention, ...(cursor ? reviewLaunchAttention(open, cursor, now, reviews) : []), ...(cursor ? hostCauseAttention(cursor) : []), ...backedOff, ...unlaunchableWorkerAttention(fleet), ...unspecifiedModelAttention(fleet), ...loggedOutAttention(fleet), ...brokenShellAttention(fleet), ...wrongModelAttention(fleet), ...checkFaultAttention(fleet), ...allowanceAttention(fleet, now), ...applicationAttention(observed), ...(declarationError ? [{ subject: 'delivery.applications', text: `Applications not observed: ${declarationError}`, next: `Fix ${declarationFile} delivery on ${master.baseBranch}` }] : []), ...stepFailureAttention, ...messageAttention, ...fetchRefused, ...launchBackoff, ...heldGateAttention, ...loopBehindAttention, ...outdatedShimAttention(stateHosts, listedMachines), ...benchedHostAttention(stateHosts), ...connectionResetAttention(remoteRuns), ...zeroRemoteShareAttention(remoteRuns, stateHosts), ...gateStalled, ...deployReleaseAttention(state, now), ...controlPlaneUpdateAttention(controlRecord), ...overloadAttention, ...loadWaitAttention, ...flowAttention, ...databaseAttention, ...slowReconcileAttention(lastReconcile, now), ...slowQueryAttention(slowest, now), ...lockHoldAttention(slowRead.lockHold ?? null, now), ...ownerAttention, ...(bench?.attention ? [bench.attention] : []), ...slowPullAttention(readImagePulls()), ...repeatedFailureAttention(snapshot.work, now),
      // GY-4070: observation polling slowed at the share of the hourly GitHub limit.
      ...(github?.slowed ? [{ subject: 'GitHub API', text: github.detail!, next: 'Nothing is owed: polling speeds up as the hour drains. To give this install more of the token, mainworks lead config githubCallSharePercent=N; the rest stays for whoever shares it' }] : []), ...(report.onboarding.fault ? [{ subject: 'e2e.serve', text: `${report.onboarding.fault} Master fault: ${master.repository} is not onboarded.`, next: 'The Master must declare the real application serve and feature map on main.' }] : [])] as (Partial<StoppedRole> & Pick<StoppedRole, 'subject' | 'text' | 'next'>)[],
    // GY-3199: the control plane's own update record — the Mainworks commit this install runs, its
    // last check and last update, the step of a failed upgrade, and the staleness the daily
    // diagnostics reports (a check over a day old, or a verified commit first seen over a day ago
    // that the install still does not run). Never the managed repository's serving (GY-2955).
    controlPlaneUpdate: controlUpdate ? { ...controlUpdate, publishedVersion: await npmPublishedVersion(run) } : null,
    controlPlane: unreachable || recorded ? { reachable: !unreachable, error: unreachable ?? recorded?.error ?? null, unreachableSince: recorded?.unreachableSince ?? null, lastExitReason: recorded?.exitReason ?? null, freeDisk: recorded?.freeDisk ?? null, restartedAt: recorded?.restartedAt ?? null, restart: recorded?.restart ?? null } : { reachable: true },
    serving,
    applications,
    ...(declarationError ? { applicationsError: declarationError } : {}),
    // GY-3101: the stalled-yard alert. On, with the stop it last recorded; off names itself, because no run.alertUrl is configured.
    alerts: master.run.alertUrl
      ? { on: true, url: master.run.alertUrl, minutes: alertMinutesOf(master.run), stoppedAt: state?.alerts.stoppedAt ?? null, lastAlertAt: state?.alerts.lastAlertAt ?? null }
      : { on: false },
    // GY-3122, GY-3743: coordinator free disk, 24h change and the five largest kinds of Mainworks disk use (plus shortage fields when below the floor).
    diskHeadroom: diskHeadroomSummary(state?.diskHeadroom ?? null, state?.diskUse ?? null),
    heavyDrain: drain,
    // GY-3447: who holds the host's heavy-job slots (trials, gates, whole suites, deploy builds) and the limit they share.
    // GY-3528: the budget across this machine and every ready host, and each machine's load, one line each; GY-3704: with its last check fallback.
    heavyJobs: await (async () => {
      const live = await liveSlots(heavyJobsDirectory());
      return { limit: heavyJobLimit(heavyJobsDirectory()), budget: budgetLine(heavyJobBudget(heavyJobsDirectory()).machines), machines: hostFallbackLines(root, factoriesByMachine), trials: trialPlacementLines(heavyJobsDirectory(), live), holders: slotHolders(heavyJobsDirectory(), live), heatFallbacksLastHour: heatFallbacksInLastHour(readHeatFallbacks(root), now) };
    })(),
    // GY-3694, GY-5836: heads waiting for or running a merge trial, plus pending/running Builder checks, against twice the available trial slots (local heavy-job limit plus ready hosts).
    testQueue: testQueueStatus(open, state?.mergeWriter, state?.hosts, now, undefined, snapshot.workerVerifications),
    // GY-3446: the temporary limits standing now, each with the time it reverts to the default; null once expired or never set.
    temporaryLimits: { trialCap: standing(master.run.trialCap), launchHotCelsius: standing(master.run.launchHotCelsius), hostHeavyJobs: strictCap ? { value: strictCap.limit, until: strictCap.until, by: strictCap.requestedBy } : null },
    // GY-3348: the host's CPU as the loop last read it — pressure (avg60) and steal percent, the
    // same figures the Workers page shows, with the hottest CPU sensor (GY-3373) — and the one
    // waiting line while launches are held; GY-3401: each new session's test budget and the trial cap.
    cpuPressure: state?.cpuPressure
      ? { at: state.cpuPressure.at, avg60: state.cpuPressure.avg60, steal: state.cpuPressure.steal, celsius: state.cpuPressure.celsius,
        // GY-3532: the latest package sample beside the 120 s mean the heat rule compares (null under 4 samples).
        ...((heat) => ({ latestCelsius: heat?.latest ?? null, meanCelsius: heat?.mean ?? null }))(heatReading(state.cpuPressure.samples)),
        waiting: cpuWaiting(state), testBudget: state.cpuPressure.testBudget, trialCap: state.cpuPressure.trialCap }
      : null,
    // GY-3438: every live agent session with its CPU and memory use beside its fair share, as the loop last read its cgroup.
    sessionUsage: (state?.sessions ?? []).map(session => ({ session: session.name ?? session.unit, use: sessionFigures(session), overSince: session.overSince })),
    // GY-3190: the latest daily report of what the loop's sweeps stopped or removed, and the disk Mainworks's leftovers hold.
    // GY-3691: with the working copies' disk use as the loop last read it.
    leftovers: state && (state.leftovers.report || state.leftovers.worktreeDisk) ? { ...state.leftovers.report, worktreeDisk: state.leftovers.worktreeDisk } : null,
    loop: loop ? { state: loop.liveness.state, detail: loop.liveness.detail, cycle: loop.cycle, steps: loop.metrics?.steps ?? null } : { state: 'absent', detail: 'The loop cursor cannot be read' },
    // The loop's own master session (GY-2949): working / idle / `limited until T` while the account hold stands / absent.
    // GY-4194: nextHeartbeat shows the next Lead heartbeat time (or paused when no work can move) in one line.
    masterSession: { ...masterSummary(session ?? emptyMasterSession(), now, masterAgent, masterScreen), nextHeartbeat: nextHeartbeatLine(session ?? emptyMasterSession(), open, master.run.masterHeartbeatMinutes, now),
      screenError: loginExpired ? 'login expired' : screenError,
      // GY-4899: whether the running Lead is sandboxed, and what its next launch changes.
      ...((sandbox) => sandbox ? { sandbox } : {})(leadSandboxLine(root, master.run.leadSandbox)) },
    delivery: stalled.length ? { state: 'stalled', reason: stalled.map(cause => cause.detail).join('\n'), nextAction: stalledDeliveryAction }
      // GY-4779: the merge writer is finding or landing the revert itself; nothing is left for the Lead.
      : reverting ? { state: 'reverting', reason: `Main fails ${baseFailureName(reverting)} on ${reverting.tip.slice(0, 12)}; the merge writer is reverting the merge that turned it red`,
        nextAction: 'Wait: the revert lands on its own and the held items resume after it' }
      : { state: state?.mergeWriter.inFlight ? 'validating' : 'no shared base failure', reason: null, nextAction: null },
    deliverySpeed: deliverySpeed(merged, open, now),
    // GY-5267: bugs the owner found this week, and the share of the QA walk's settled filings that merged as fixes; GY-5787: why the app is not walked.
    qa: `${qaFigures(snapshot.work, now).line}${state?.actions[qaWalkMissingKey]?.detail ? ` · not walked: ${state.actions[qaWalkMissingKey]!.detail}` : ''}`,
    flow: flow ? {
      '6h': { ...flow['6h'], starvedShare: starvedShare(state?.supplyHistory ?? [], 6, now) },
      '24h': { ...flow['24h'], starvedShare: starvedShare(state?.supplyHistory ?? [], 24, now) },
      '7d': flow['7d'],
      onboarding: flow.onboarding,
      costPerMerge: await costRead,
    } : null,
    firstItem: await firstItemRead,
    flowError: 'error' in flowAnswer ? flowAnswer.error : null,
    // GY-3763: the server computes flow at most once a minute; this is how old the numbers above are.
    flowAgeSeconds: flow?.ageSeconds ?? null,
    // GY-3418: the host's busy CPU-seconds per merged item over the last 7 days, with the target: half the first measured day's figure.
    cpuPerMergedItem: cpuPerMergedItem(state?.cpuSeconds?.days ?? {}, mergedAt, now),
    // GY-3634: the latest trial benchmark beside the median of the previous ten on the same file list.
    bench: bench ? { latest: bench.latest, median: bench.median, wallChangePercent: bench.wallChangePercent, cpuChangePercent: bench.cpuChangePercent } : null,
    // GY-5786: how many minutes a Builder's check trial keeps to (`lead config builderCheckBudgetMinutes=N`, 5 by default): the e2e cases it cannot start in that time are deferred to the merge trial.
    builderCheckBudgetMinutes: master.run.builderCheckBudgetMinutes,
    workerVerifications: snapshot.workerVerifications ?? [],
    items: open.map((item, index) => itemLine(item, now, launched[index], state?.actions[dispatchKey(item)])),
    ...(personalScopes > 0 ? { personalScopes: `${personalScopes} items in personal scopes` } : {}),
    mergeWriter: (({ queue, inFlight, inFlights, lastMergeAt, untrialledLandings, refusals, serveRevert, baseRevert, trials, stepMedians, pushHold }) => ({ queue, inFlight, ...(inFlights ? { inFlights } : {}), lastMergeAt,
      // GY-4020: the pushes a pending batch gate revert holds, and why.
      ...(pushHold ? { pushHold } : {}),
      // GY-3881: landings that went onto a moved tip without a second trial.
      untrialledLandings: untrialledLandings ?? 0, trials: trials ?? [], stepMedians: stepMedians ?? {}, lastRefusal: refusals.at(-1) ?? null,
      // GY-2990: a revert that failed its own trial is held here, with the serve and reason that held it.
      serveRevert: serveRevert?.held ?? null,
      // GY-4779: the last base failure this writer answered itself: the revert it landed and whether its item went back to rework, or why none landed.
      baseRevert: baseRevert?.answered.at(-1) ?? null }))(mergeWriterSummary(state?.mergeWriter, now)),
    trialTests,
    // GY-5752: the last 24 h of trial compute — core-hours per merged item, cases per trial at the median and p90, and the five costliest cases beside why they were selected.
    trialCost: trialCostSummary(trialRunsDirectory(root), mergedAt, now),
    // GY-3412: test shards run on other hosts over the last 20 trials — the share run remotely, trial
    // wall time, waits while a host idled, this machine's peak CPU temperature and each host's latest probe (GY-3517).
    remoteShards: remoteShardSummary(remoteRuns, stateHosts.length ? stateHosts : undefined, listedMachines, factoriesByMachine, now),
    // GY-3119: the batch gate on main — the verified commit that serves, the gate in flight with its current step, the last run's outcome with its reason or failing check (GY-3141), a held batch and the revert rate over the last 20 merges.
    // GY-4960: and whether the release check runs the shared smoke (the install's gateSmoke setting), with who last changed it and when.
    batchGate: gateSummary(gateRecord, master.run.gateSmoke),
    // GY-5662: how many of the last 30 days' main breakages the culprit's own Builder check would have caught, and each miss.
    breakages: breakageReport(gateRecord?.breakages, now),
    // GY-4116: the deploy commands run for the latest verified commit: each run's commit, times, exit and masked output tail, or the line naming what to add.
    deploys: gateRecord?.deploy ? { lines: deployLines(gateRecord.deploy), runs: gateRecord.deploy.runs } : null,
    // GY-3833: non-blank lines in src/ and tests/ at the latest verified commit, with the seven-day change.
    codeSize: codeSizeSummary(gateRecord),
    // GY-4070: the loop's GitHub API calls in the last hour by source, the limit remaining, and the slowdown of its observation polling at the share.
    github,
    // GY-3399: the week's reverts beside the week's gates removed (lessons turned into code), with their items.
    thisWeek: await thisWeekReport(root, now),
    // GY-3146: what the latest verified batch changed and how to try it.
    releaseNote: latestReleaseNote(releaseNotesPath(root)),
    // GY-3285: worker sessions running of the number the registry worker role allows (master workers N sets it).
    // GY-3499: what each account has left, one plain sentence each.
    accounts: accountAllowances(fleet, now),
    // GY-5611: each registry cut the loop puts back once its item is live.
    stopgaps: fleet?.stopgaps?.map(stopgapLine(fleet)) ?? [],
    workers: `${sessions.filter(session => session.kind === 'implementation').length}/${workersAllowed(master, workerFleet(fleet))}`,
    sessions,
    // GY-3405: the latest sessions that ran on an added host, running or ended: which item, where, and how it stands.
    remoteSessions: remoteWorkerRuns(root).slice(0, 10),
    // GY-4004: builder sessions running on each host open to sessions, of its room, and on this machine; GY-4062: why one opened to sessions takes none, as the loop last read it; GY-4245: drop host add prompts for listed machines.
    // GY-5749: `lead` is the builders and reviews the lead host runs against its cap.
    builderSessions: builderSessionCounts(runningWorkerPlaces(root), { running: leadSessionsRunning(root), limit: leadSessionsOf(master.run) }, await Promise.all(listedHosts.map(async host => {
      const rawTakesNone = stateHosts.find(reading => machineName(reading.host) === machineName(host.target))?.takesNone;
      const takesNone = rawTakesNone ? stripHostAdd(rawTakesNone) : undefined;
      return { ...host, sessionCooldown: await sessionCooldown(host.target), ...(takesNone ? { takesNone } : {}) };
    }))),
    // GY-4131: each review running now and where: its build machine, or null on this machine.
    reviewSessions: runningReviewPlaces(root),
    freeWorkers: health.filter(entry => entry.healthy).map(entry => entry.profile.name),
  };
}
const setting = (value: unknown) => Array.isArray(value) ? value.join(', ') || 'no accounts' : String(value);
/** GY-5611: one pending restore: what is cut, what comes back, and the item that ends it. */
export const stopgapLine = (fleet: FleetView) => (stopgap: RegistryStopgap) => stopgap.field === 'enabled'
  ? `${stopgap.name} is ${stopgap.previous ? 'disabled' : 'enabled'} until ${stopgap.untilLive} is live`
  : `${stopgap.name} ${stopgap.field} is ${setting(fleet.roles.find(role => role.role === stopgap.name)?.[stopgap.field])} until ${stopgap.untilLive} is live, then ${setting(stopgap.previous)}`;
/** GY-4302: every remaining owner ask in one plain line with the reason it needs a person. */
export function ownerAskLines(input: {
  openHumanRequests: readonly { work: string; request: { kind: string; ask?: string | null; needed: string } }[];
  loggedOutAccounts: readonly { name: string; roles: readonly { role: string }[] }[];
  missingCommitOwner: boolean;
  hostOwnerAdds?: readonly { host: string; machine: string; command: string }[];
  appArmorNeeded?: boolean;
}): string[] {
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
  const lines: string[] = [];
  for (const row of input.openHumanRequests) {
    const reason = (humanDecisionLabel as Record<string, string>)[row.request.kind] ?? row.request.kind;
    lines.push(oneLine(`${row.work}: ${humanAsk(row.request)} (needs a person: ${reason})`));
  }
  for (const account of input.loggedOutAccounts) {
    const roles = account.roles.map(entry => entry.role).join(', ');
    lines.push(oneLine(`${account.name}: log in again${roles ? ` for ${roles}` : ''} (needs a person: account credential)`));
  }
  if (input.missingCommitOwner) {
    lines.push(oneLine(`Commit author: ${ownerAttentionLine} (needs a person: owner identity)`));
  }
  for (const entry of input.hostOwnerAdds ?? []) {
    lines.push(oneLine(`${entry.machine}: run ${entry.command} once to update its old helper (needs a person: sudo password once)`));
  }
  if (input.appArmorNeeded) {
    lines.push(oneLine(`Trial AppArmor profile: rerun mainworks up to load mainworks-trial (needs a person: sudo password once)`));
  }
  return lines;
}

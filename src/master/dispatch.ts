import { legacyName, legacyPrefix } from '../../bin/legacy-names.mjs';
// Concern: dispatching a worker — dispatchability, the worker launch, its prompt and environment.
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { ChildProcessError, defaultChildRun } from '../child-runner.js';
import { discover, assertRepository } from '../onboarding.js';
import { concurrentOverlap, plannedTestFileConflicts, resourceConflicts } from '../coordination.js';
import { type SandboxExec, environmentBlocker, WorkerSandboxError, verifyWorkerSandbox, workerPaths, writablePaths, grantWorkerPaths } from '../worker-sandbox.js';
import { assertNoApprovalOptOut } from '../harness.js';
import { parkedOnHuman, humanDecisionLabel, answerCommand, dispatchHumanWait } from '../model/human-request.js';
import { supersededByObservation } from '../model/park-withdrawal.js';
import { hostCauseRefusal, loopOwnedRefusal } from '../model/loop-owned.js';
import { workerPreference } from '../model-boundary/worker-preference.js';
import { loopObservation, loopObservationProofs, observationWindowHold, servingReleaseProof, type Work } from '../model.js';
import type { MasterConfig, WorkerProfile } from './profiles.js';
import { runtimeLoginHomes } from './profiles.js';
import { runtimeKinds } from './runtimes.js';
import { suffixedSessionName } from '../session-name.js';
import { loadMasterConfig, readWorkerCredential } from './config.js';
import { readCredentialFile } from '../private-file.js';
import { CredentialMaskError, type MaskProbe } from './confinement.js';
import { agentLaunchPlan, NoHealthyAccountError, onSelectedSession, recordObservedExhaustion, selectAccount, sharedGitDirectory } from './environments.js';
import { workerSessionLaunch } from '../runner/pi-launch.js';
import type { FleetProbe } from '../fleet.js';
import { repinPath, type CanaryOffer } from '../model/registry.js';
import { criteriaListing, featureCaseRule, reviewStandards } from '../review-prompt.js';
import { launcherCoordinatorRoot, preservePartialWork, prepareConfinedGitPaths, sessionConfinement } from './launch.js';
import { continuable, defaultHeadlessExec, HeadlessConfigurationError, liveSessionHosts, reserveLeadSession, remoteLoginFlags, runSessionId, startHeadlessWorker, type HeadlessExec, type HeadlessWorker } from '../headless-session.js';
import { clearContainedStepFailure, postContainedStepFailure } from '../contained-failure-client.js';
import { attachContainedStep, containedStepOf, type ContainedStepInput } from '../model/contained-step.js';
import { leadHostFullLine, leadRoomWait, leadSessionsOf, loadRefusal, remoteFallbackExit, remoteSessionHost, sourceCommit } from '../remote-session.js';
import { noRoomReason } from '../model/capacity.js';
import { coolSessionHost, remoteLaunchCooldownMs, sessionCooldown } from '../hosts.js';
import { checkLoginHomeRemote, createLoginHomeClient, defaultLoginHomeUrl, extractRefusedLoginHome, isLoginHomeRefusalError, isLoginUnavailableError, isLoginUnavailableMessage, LoginHomeRefusedError, LoginUnavailableError } from '../login-home.js';
import { setting } from '../setting.js';
import { readAttemptLaunch } from './session-resume.js';
import { liveProfileRun } from '../runner/registry.js';
import { activeCliRoot, releaseOfPath, resolvedLauncher } from '../install/cli-release.js';
import { cliServerSkew } from '../daemon/environment-blockers.js';
import { runTranscript } from '../model/sessions.js';
import { detectHeadlessExhaustion } from './runtime-prompt.js';
import { detectLoggedOut } from './logged-out.js';
import { cycleBaseTip, dependencyDirectories, failureText, preservedWorkNote, shareDependencies, type SharedDependencies } from './worktrees.js';
import { installWorkerHarness, prepareSessionHarness, sandboxFailureRule, sessionSlotsGrant, submissionPolicyRule, trialCheckRule } from './harness.js';
import { withVerificationPath } from './verification-slots.js';
import { holdRepeatedLimitAccount, repeatedLimitAccount } from './launch-account.js';
import { classifyRemoteLaunchFault, clearAccountStartFailures, describeStartFailures, recordAccountStartFailure, RemoteLaunchFaultError, type AccountStartFailure } from './launch-faults.js';
import { dispatchedFile, DispatchReservedError } from './dispatch-reservation.js';
import { projectMemoryDigest, type ProjectMemory } from '../model/project-memory.js';
import { landingBranchFor } from '../model/project-applications.js';
import { loadProjectDelivery } from '../model-boundary/project-applications.js';
import { seamWorkerSection } from '../model/goal-seam.js';
import { readProjectMemory } from '../project-memory.js';
import { readVerificationMaps, verificationMapDigest, type VerificationMap } from '../verification-maps.js';
import { namedPaths } from '../model/documentation-glob.js';
import { appliedReworkBrief, reworkBriefSection, reworkSender, type AppliedRework } from './rework-brief.js';
import { workerFastGatesPresent, workerFastGatesSentence } from './worker-fast-gates.js';
import { attemptBoundMs, attemptCeilingMs } from './attempt-bound.js';
import { lastIdleStoppedAccount } from '../model/attempt-bound.js';
import { quotedTextIsData, trustedSender } from '../trusted-sender.js';
import { stateDirectory } from '../install/layout.js';
import { loopAuthorEnvironment, sessionAuthorEnvironment, workerCommitterEnvironment } from '../check-in-author.js';
import { plannedComponentsDigest, type KnowledgeComponent } from '../architecture/knowledge.js';
import { touchedPages } from '../review-page-shots.js';
import { selfCaptureCommand } from '../guide/complete.js';

/** The launcher's own runner: the CLI as a child, and git. */
export type WorkerCommand = (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: ('ignore' | 'pipe' | 'inherit')[] }) => string | Buffer | Promise<string | Buffer>;
export type PreparedWorker = { epoch: number; path: string; base: string; branch?: string; dependencies?: SharedDependencies; reclaimed?: string[]; work?: Work };
type WorkerPreparer = (root: string, key: string, profileName: string, run?: WorkerCommand, claimBy?: number, onClaimed?: ClaimedHook, cycle?: string) => Promise<PreparedWorker>;
type WorkerRelease = (root: string, key: string, epoch: number, profileName: string, blocker?: string, run?: WorkerCommand, cause?: string, notStarted?: boolean) => Promise<void>;
type ClaimedHook = (epoch: number) => (() => Promise<void>) | void;

export interface DispatchOptions {
  probe?: FleetProbe; sandbox?: SandboxExec;
  allWork?: Work[]; observedAt?: string;
  prepare?: WorkerPreparer; release?: WorkerRelease;
  headless?: HeadlessExec; startupMs?: HeadlessWorker['startupMs'];
  capacity?: (event: Record<string, unknown>) => Promise<unknown>;
  onRun?: (run: WorkerRun) => Promise<unknown>;
  maskProbe?: MaskProbe;
  diagnosis?: string;
  claimBy?: number;
  coordinatorRoot?: string;
  renew?: LeaseRenewer;
  renewIntervalMs?: number;
  canaries?: CanaryOffer[];
  exclude?: string[];
  onRuntime?: (kind: string) => void;
  verificationMaps?: (root: string, baseBranch: string) => Promise<VerificationMap[]>;
  remoteHost?: (kind: string, account?: string | null) => Promise<string | null>;
}
export type LeaseRenewer = (root: string, key: string, epoch: number, profileName: string) => Promise<unknown>;
export const launchRenewalMs = 30_000;
/** Renews the claimed lease while the launch prepares until the supervisor takes over (GY-1287). */
export function launchLeaseKeepAlive(renew: (() => Promise<unknown>) | null, intervalMs = launchRenewalMs) {
  if (!renew) return { stop: async () => {} };
  let pending: Promise<unknown> | null = null, stopped = false;
  const beat = () => { if (!pending && !stopped) pending = renew().catch(() => {}).finally(() => { pending = null; }); };
  beat();
  const timer = setInterval(beat, intervalMs);
  timer.unref?.();
  return { stop: async () => { stopped = true; clearInterval(timer); await pending; } };
}
export function assertClaimDeadline(key: string, claimBy: number | undefined, now = Date.now()) {
  if (claimBy !== undefined && now >= claimBy)
    throw new Error(`${key}: the hand launch did not reach its lease claim before the item's backed-off dispatch action is offered to the executor again, so it claims nothing; the loop's dispatcher launches the item`);
}
export const describeOverlap = (overlap: ReturnType<typeof concurrentOverlap>) => overlap.map(ahead => `${ahead.key} (${ahead.state}, ${ahead.stage}) on ${ahead.paths.join(', ')}`).join('; ');
export function assertDispatchable(work: Work, allWork: Work[], observedAt: string) {
  const now = Date.parse(observedAt);
  if (!Number.isFinite(now)) throw new Error('Dispatch requires a valid Mainworks snapshot clock');
  if (parkedOnHuman(work)) throw new Error(`${dispatchHumanWait} (${humanDecisionLabel[work.humanRequest!.kind]}); ${answerCommand(work.key, work.humanRequest!)} resumes it`);
  if (!work.criteria.length) throw new Error('Waiting on the master: writing the criteria');
  if (!work.ready || work.blocker) throw new Error('Dispatch requires released work without a blocker');
  if (work.finishedBlockerHead) throw new Error(`Dispatch waits for the loop to resubmit the finished head ${work.finishedBlockerHead.head.slice(0, 12)} ${work.key}'s blocker named`);
  if (work.hold) throw new Error(`Dispatch skips ${work.key}: held by ${work.heldBy}: ${work.holdReason}`);
  const loopOwned = loopOwnedRefusal(work) ?? hostCauseRefusal(work);
  if (loopOwned) throw new Error(loopOwned);
  const unfinished = work.dependencies.map(id => allWork.find(item => item.id === id)).filter(dependency => !dependency || dependency.stage !== 'done');
  if (unfinished.length) throw new Error(`Dispatch blocked by unfinished dependencies: ${unfinished.map(dependency => dependency?.key ?? 'unknown').join(', ')}`);
  if (work.lease && Date.parse(work.lease.expiresAt) > now) throw new Error(`Dispatch blocked by active owner ${work.lease.owner}`);
  if (work.submission && !work.reworkRequested) throw new Error('Dispatch requires operator-authorized rework for a submitted item');
  const conflicts = resourceConflicts(work, allWork, now);
  if (conflicts.length) throw new Error(`Dispatch blocked by exclusive resources: ${conflicts.map(conflict => `${conflict.resource} held by ${conflict.key}`).join(', ')}`);
  const testFileConflicts = plannedTestFileConflicts(work, allWork, now);
  if (testFileConflicts.length) throw new Error(`Dispatch blocked by planned test file: ${testFileConflicts.map(conflict => `${conflict.file} held by ${conflict.key}`).join(', ')}`);
  const window = observationWindowHold(work, new Date(now));
  if (window) throw new Error(`Dispatch waits for its observation window: the reading it owes can first exist at ${window.notBefore} (${window.detail})`);
  const observing = loopObservation(work, new Date(now), allWork);
  if (observing) throw new Error(`Dispatch waits for the loop's observation: ${observing.waitingFor}`);
  if (loopObservationProofs(work)) throw new Error('Dispatch refused: the loop records this item\'s reading itself and no code worker can finish it');
}

export async function dispatchWork(root: string, work: Work, profile: WorkerProfile, options: DispatchOptions = {}) {
  const { allWork = [work], observedAt = new Date().toISOString(), prepare = prepareWorkerLaunch, release = releaseWorkerLaunch } = options;
  assertDispatchable(work, allWork, observedAt);
  const config = await loadMasterConfig(root);
  const coordinatorRoot = options.coordinatorRoot ?? (prepare === prepareWorkerLaunch ? root : undefined);
  let selected: Awaited<ReturnType<typeof selectAccount>> | undefined, launched: Awaited<ReturnType<typeof workerSessionLaunch>> | undefined;
  let prefer: 'fast' | 'strong' | null = null;
  let result: Awaited<ReturnType<typeof launchWorker>> | undefined;
  const startFailures: AccountStartFailure[] = [];
  const failedHosts = new Set<string>();
  let canary: { runtime: string; failed: string | null } | null = null;
  const repositoryRoot = dirname(await sharedGitDirectory(root) ?? root);
  if (profile.mode === 'existing') throw new Error('Existing sessions are observable but cannot be safely adopted for new work; use a launch profile so Mainworks supervises the agent process');
  await readCredentialFile(profile.credentialFile!);
  const busy = liveProfileRun(profile);
  if (busy) {
    const free = config.workers.filter(candidate => candidate.mode === 'launch' && candidate.name !== profile.name && !liveProfileRun(candidate)).map(candidate => candidate.name);
    const detail = busy.name !== profile.agentName || busy.agent
      ? ` (${busy.work} as ${busy.name}${busy.agent ? ` on ${busy.agent}` : ''}${busy.account ? `/${busy.account}` : ''})`
      : '';
    const pick = free.length ? `pick another profile (free: ${free.slice(0, 6).join(', ')}${free.length > 6 ? `, +${free.length - 6} more` : ''})` : 'pick another profile';
    throw new DispatchReservedError('profile', profile.name, `Launch profile agent name ${profile.agentName} is already running a worker${detail}; ${pick}`);
  }
  assertNoApprovalOptOut(profile.kind ?? 'unnamed', profile.approvals);
  const rework = appliedReworkBrief(work);
  const builder = rework ? await lastBuilder(root, work.key) : null;
  const idleAccount = lastIdleStoppedAccount(work);
  let allowIdleFallback = false;
  let continuing = builder && 'session' in builder && builder.account !== idleAccount ? builder : null, fresh = builder && 'fresh' in builder ? builder.fresh : null;
  const holdAt = options.probe?.now?.() ?? Date.parse(observedAt), clock = { now: () => holdAt };
  await holdRepeatedLimitAccount(config, work, holdAt, { registry: options.probe?.registry, smoke: options.probe?.smoke }).catch((error: unknown) => {
    throw new Error(`${work.key}'s last worker launches each ended on ${repeatedLimitAccount(work, holdAt)?.account ?? 'one account'}'s limit notice, and the hold that keeps the next launch off it could not be placed: ${failureText(error).slice(0, 300)}; nothing was claimed`, { cause: error });
  });
  const loginUnavailableAccounts: string[] = [];
  /** GY-5114: each account this dispatch passed over because it could not be borrowed, and why. */
  const passedOver: { account: string; reason: string }[] = [];
  let lastLoginUnavailable: string | null = null;
  let lastLoginError: LoginUnavailableError | null = null;
  let startError: unknown = null, lastContainedStep: ContainedStepInput | null = null;
  const failWorker = async <T>(error: T): Promise<T> => {
    const step = containedStepOf(error) ?? lastContainedStep;
    if (step) {
      if (error && typeof error === 'object' && !containedStepOf(error)) attachContainedStep(error, step);
      await postContainedStepFailure(config, work, { ...step, step: 'worker', sha: work.candidate?.sha ?? null }).catch(() => {});
    }
    return error;
  };
  const exhaustFallback = (detail: string, cause: unknown = startError) =>
    failWorker(new Error(`${describeStartFailures(startFailures, null)}; ${detail}`, { cause }));
  for (;;) {
    const excludedAccounts = [...startFailures.map(failure => failure.account), ...loginUnavailableAccounts];
    const accounts = profile.accounts?.length ? profile.accounts.filter(name => !excludedAccounts.includes(name)) : undefined;
    if (accounts && !accounts.length) {
      if (lastLoginUnavailable && !startFailures.length) throw lastLoginError ?? new LoginUnavailableError(lastLoginUnavailable);
      throw await exhaustFallback(`no further account of profile ${profile.name} to fall back to`);
    }
    try {
      prefer = workerPreference(work, startFailures.length);
      selected = await selectAccount(config, 'worker', accounts && accounts.length < (profile.accounts?.length ?? 0) ? { ...profile, accounts } : profile, { ...clock, ...options.probe, work: work.key, prefer, exclude: [...options.exclude ?? [], ...excludedAccounts, ...(idleAccount && !allowIdleFallback ? [idleAccount] : [])], ...(continuing ? { only: continuing.account } : {}), ...(coordinatorRoot !== undefined ? { coordinatorRoot } : {}) });
    } catch (error) {
      if (idleAccount && !allowIdleFallback && error instanceof NoHealthyAccountError) { allowIdleFallback = true; continue; }
      if (continuing && error instanceof NoHealthyAccountError) { fresh = `${continuing.account} is not available: ${failureText(error).slice(0, 300)}`; continuing = null; continue; }
      if (lastLoginUnavailable && !startFailures.length && error instanceof NoHealthyAccountError) throw lastLoginError ?? new LoginUnavailableError(lastLoginUnavailable, { cause: error });
      if (!startFailures.length || !(error instanceof NoHealthyAccountError)) throw error;
      throw await exhaustFallback(`no further account of profile ${profile.name} could be launched: ${failureText(error).slice(0, 300)}`, error);
    }
    const again = selected.account && startFailures.find(failure => failure.account === selected!.account!.name);
    if (again) {
      await selected.release?.(`worker launch for ${work.key}: ${again.account} already failed to start under this dispatch`);
      throw await exhaustFallback(`the agent registry chose ${again.account} again, so no further account of the worker role to fall back to`);
    }
    const chosen = selected;
    let launch = await onSelectedSession(chosen, `worker launch for ${work.key} failed`, async () => workerSessionLaunch(config, profile, chosen.account, { repositoryRoot }));
    const offer: CanaryOffer | undefined = !canary && chosen.account && 'fleet' in chosen.account ? options.canaries?.find(entry => entry.runtime === (chosen.account as { fleet: { runtime: string } }).fleet.runtime) : undefined;
    if (offer) {
      launch = { ...launch, environment: { ...launch.environment, PATH: repinPath(launch.environment.PATH ?? '', offer.entry) } };
      canary = { runtime: offer.runtime, failed: null };
    }
    launched = launch;
    options.onRuntime?.(launch.kind ?? profile.kind ?? 'unknown');
    try {
      assertClaimDeadline(work.key, options.claimBy);
      if (launch.loginHome) await verifyLoginHomeAllowed(launch.loginHome, config, Boolean(options.headless));
      result = await launchWorker(root, config, work, profile, launch, prepare, release, { mockedHeadless: Boolean(options.headless), probe: options.probe, settleReservation: async reason => chosen.release?.(reason), onRun: options.onRun, sandboxProbe: options.sandbox ?? (prepare === prepareWorkerLaunch ? 'host' : null), claimBy: options.claimBy, coordinatorRoot,
        renew: options.renew ?? (prepare === prepareWorkerLaunch ? renewWorkerLaunch : null), renewIntervalMs: options.renewIntervalMs, verificationMaps: options.verificationMaps ?? readVerificationMaps, rework, cycle: observedAt,
        diagnosis: options.diagnosis ?? '', maskProbe: options.maskProbe, headless: options.headless ?? defaultHeadlessExec(), startupMs: options.startupMs, capacity: options.capacity, continuing: chosen.account?.name === continuing?.account ? continuing : null, remoteHost: options.remoteHost, failedHosts });
      fresh = result.fresh ?? (continuing && !result.resumedFrom ? `${chosen.account?.name ?? 'the chosen account'} is not ${continuing.account}` : fresh);
    } catch (error) {
      if (error instanceof RemoteLaunchFaultError) {
        await chosen.release?.(`worker launch for ${work.key} retrying off ${error.host}: ${error.cooldownReason.slice(0, 300)}`);
        if (error.cool && !await sessionCooldown(error.host).catch(() => null)) {
          await coolSessionHost(error.host, error.cooldownReason, undefined, { durationMs: remoteLaunchCooldownMs, step: error.stepLabel }).catch(() => {});
        }
        failedHosts.add(error.host);
        continue;
      }
      const step = containedStepOf(error);
      if (step) lastContainedStep = step;
      await chosen.release?.(`worker launch for ${work.key} failed: ${failureText(error).slice(0, 300)}`);
      if (loadRefusal(error)) throw error;
      if (isLoginUnavailableError(error)) {
        lastLoginUnavailable = failureText(error).slice(0, 500);
        const refusedHome = isLoginHomeRefusalError(error) ? error.home : extractRefusedLoginHome(lastLoginUnavailable);
        lastLoginError = refusedHome
          ? (isLoginHomeRefusalError(error) ? error : new LoginHomeRefusedError(refusedHome, lastLoginUnavailable, { cause: error }))
          : new LoginUnavailableError(lastLoginUnavailable, { cause: error });
        if (chosen.account && !loginUnavailableAccounts.includes(chosen.account.name)) {
          loginUnavailableAccounts.push(chosen.account.name);
          passedOver.push({ account: chosen.account.name, reason: lastLoginUnavailable.slice(0, 300) });
          if (continuing) { fresh = `${continuing.account} could not borrow a login: ${lastLoginUnavailable}`; continuing = null; }
          continue;
        }
        throw lastLoginError;
      }
      if (!chosen.account || !(error instanceof HeadlessWorkerExit && error.moveOn || error instanceof HeadlessConfigurationError)) throw await failWorker(error);
      startError = error;
      const failure: AccountStartFailure = { account: chosen.account.name, kind: launch.kind ?? 'unknown', reason: failureText(error).slice(0, 500), at: new Date().toISOString() };
      if (offer && canary) canary.failed = failure.reason;
      await recordAccountStartFailure(config, failure.account, failure.kind, failure.reason).catch(() => {});
      startFailures.push(failure);
      if (continuing) { fresh = `${continuing.account} failed to start: ${failure.reason}`; continuing = null; }
      continue;
    }
    const at = new Date().toISOString();
    await mkdir(resolve(stateDirectory(root), 'dispatch'), { recursive: true }).catch(() => {});
    await writeFile(dispatchedFile(root, work.key), JSON.stringify({ epoch: result.epoch, at, runtime: launch.kind ?? null, account: chosen.account?.name ?? null, run: result.run, path: result.path,
      ...(result.resumedFrom ? { resumedFrom: result.resumedFrom } : {}), ...(fresh ? { fresh } : {}) }), { mode: 0o600 }).catch(() => {});
    if (chosen.account) await clearAccountStartFailures(config, chosen.account.name).catch(() => {});
    if (work.containedFailures?.some(entry => entry.step === 'worker') || lastContainedStep) {
      await clearContainedStepFailure(config, work, 'worker').catch(() => {});
    }
    break;
  }
  const concurrent = concurrentOverlap(work, allWork, Date.parse(observedAt));
  return { work: work.key, epoch: result.epoch, run: result.run, runtime: launched?.kind ?? null,
    continued: result.resumedFrom && continuing ? { from: result.resumedFrom, session: continuing.session, account: continuing.account, path: result.path } : null, fresh, initialHead: result.initialHead, runtimeStartedAt: result.runtimeStartedAt, canary, profile: profile.name, principal: profile.principal, agentName: result.agentName, approvals: profile.approvals,
    launch: launched?.plan ?? agentLaunchPlan(profile.kind, profile.approvals, profile.agentArgs, profile.environment), ownership: 'worker launcher claimed and is supervising the agent process', harness: result.harness, dependencies: result.dependencies, sandbox: result.sandbox, mergeWriter: result.mergeWriter, pushCredential: result.pushCredential, ...(result.reclaimed.length ? { reclaimed: result.reclaimed } : {}),
    account: selected?.account ? { environment: selected.account.name, kind: selected.account.kind, quota: selected.health?.quota ?? null, skipped: selected.skipped, prefer } : null,
    fallback: selected && startFailures.length ? { failed: startFailures, note: describeStartFailures(startFailures, selected.account?.name ?? null) } : null,
    ...(passedOver.length ? { passedOver } : {}),
    overlap: concurrent.length ? { concurrent, note: `Dispatched beside ${describeOverlap(concurrent)}; the merge queue orders them and whichever lands second is re-integrated by base refresh, or sent back for a sync on a real conflict` } : null };
}

export const herdrAttach = (pane: string, workspace?: string | null) => `herdr pane attach ${pane}${workspace ? ` --workspace ${workspace}` : ''}`;


/** GY-5115: preflight the login-home service before claiming an attempt so a 403 refusal never burns an epoch. GY-5114: `remote` asks too, before a build machine takes the session. */
async function verifyLoginHomeAllowed(
  loginHome: { url: string; host: string; home: string; tokenFile: string; account?: string },
  config: Pick<MasterConfig, 'loginHome'>,
  mockedHeadless: boolean,
  remote = false,
) {
  const configured = Boolean(config.loginHome?.url || config.loginHome?.tokenFile || setting('LOGIN_HOME_URL') || setting('LOGIN_HOME_TOKEN_FILE') || loginHome.url !== defaultLoginHomeUrl);
  if (mockedHeadless && !configured) return;
  if (remote) {
    try { await checkLoginHomeRemote(loginHome); }
    catch (error) { if (!mockedHeadless || isLoginHomeRefusalError(error)) throw error; }
    return;
  }
  if (!existsSync(loginHome.tokenFile)) {
    if (mockedHeadless) return;
    throw new LoginUnavailableError(`login home token file ${loginHome.tokenFile} is missing`);
  }
  const client = createLoginHomeClient({ url: loginHome.url, host: loginHome.host, token: readFileSync(loginHome.tokenFile, 'utf8').trim() });
  try {
    await client.checkHome(loginHome.home);
  } catch (error) {
    if (isLoginHomeRefusalError(error) || !mockedHeadless) throw error;
  }
}

/** GY-5875: the host helper's own refusal of a session because every slot on the host is taken (run-session, exit 75). The session then ended as no room, or started on the lead host: capacity, never a fault of the host. */
const noSessionSlotLine = 'mainworks-host-shim: no session slot is free on this host';
/** The fault of the host in what a run printed before its agent started, or null. The helper's no-slot refusal line alone makes it null: only the helper's own line, at the head of its line, counts. */
export const remoteLaunchFaultOf = (output: string) => output.split('\n').some(line => line.trim().startsWith(noSessionSlotLine)) ? null : classifyRemoteLaunchFault(output);
interface WorkerLaunchOptions { mockedHeadless: boolean; probe?: FleetProbe; settleReservation?: (reason: string) => Promise<unknown>; onRun?: DispatchOptions['onRun']; sandboxProbe: SandboxExec | 'host' | null; claimBy?: number; coordinatorRoot?: string; renew: LeaseRenewer | null; renewIntervalMs?: number; verificationMaps: NonNullable<DispatchOptions['verificationMaps']>; rework: AppliedRework | null; cycle?: string; diagnosis: string; maskProbe?: MaskProbe; headless: HeadlessExec; startupMs?: HeadlessWorker['startupMs']; capacity?: DispatchOptions['capacity']; continuing?: Builder | null; remoteHost?: DispatchOptions['remoteHost']; failedHosts?: ReadonlySet<string> }
async function launchWorker(root: string, config: MasterConfig, work: Work, profile: WorkerProfile, launch: Awaited<ReturnType<typeof workerSessionLaunch>>, prepare: WorkerPreparer, release: WorkerRelease, { mockedHeadless, probe, settleReservation, onRun, sandboxProbe, claimBy, coordinatorRoot, renew, renewIntervalMs, verificationMaps, rework, cycle, diagnosis, maskProbe, headless, startupMs, capacity, continuing, remoteHost, failedHosts }: WorkerLaunchOptions) {
  const mergeWriter = 'control-plane' as const;
  let keepAlive = null as ReturnType<typeof launchLeaseKeepAlive> | null;
  const keep = (epoch: number) => { keepAlive ??= launchLeaseKeepAlive(renew ? () => renew(root, work.key, epoch, profile.name) : null, renewIntervalMs); return () => keepAlive!.stop(); };
  const loginHomes = launch.loginHome ? undefined : runtimeLoginHomes(launch.environment, launch.contract?.homeVariable, launch.kind);
  const hostReasons: string[] = [];
  const rawHost = await (remoteHost
    ? remoteHost(launch.kind!, launch.account ?? null)
    : remoteSessionHost(launch.kind!, () => liveSessionHosts(root), defaultChildRun, undefined, {
        account: launch.account ?? undefined,
        homes: loginHomes,
        hasLoginHome: Boolean(launch.loginHome),
        factory: config.repository,
        failedHosts,
        reasons: hostReasons,
      })
  ).catch(() => null);
  const host = rawHost && !failedHosts?.has(rawHost) ? rawHost : null;
  // GY-5114: the login home is asked before the claim costs an attempt, so a home it refuses (403) is known here.
  if (host && launch.loginHome) await verifyLoginHomeAllowed(launch.loginHome, config, mockedHeadless, true);
  // GY-5749, GY-5836: with no compute host taking it, the Builder starts on the lead host only under its cap and with no load hold standing; else it waits naming each host's own refusal.
  const leadPlace = host ? null : reserveLeadSession(root, leadSessionsOf(config.run), hostReasons);
  // GY-5185: a session on a build machine takes an item's source refs from this repository; one it lacks refuses before the claim spends an attempt.
  // GY-5865: the commit an interrupted attempt's work is kept as rides with them, so a resumed Builder on a build machine can read what its brief names.
  if (host) for (const source of sessionSources(work)) await sourceCommit(defaultChildRun, root, source);
  let prepared: PreparedWorker;
  try { prepared = await prepare(root, work.key, profile.name, undefined, claimBy, keep, cycle); }
  catch (error) { leadPlace?.(); await keepAlive?.stop(); throw error; }
  keep(prepared.epoch);
  let limitCheck: ReturnType<typeof checkStoppedLimit> | undefined;
  // GY-5069: the launch's own facts, read before the runtime starts and recorded with its session, so the loop can judge how the session ended.
  let initialHead: string | null = null, runtimeStartedAt = '';
  try {
    const confinementCredential = { ownGitHubCredential: false, secretsBus: null };
    const credentialMask = launch.credentialMask;
    const confinementRoot = coordinatorRoot ?? launcherCoordinatorRoot();
    if (confinementRoot) prepareConfinedGitPaths(confinementRoot);
    const paths = workerPaths(prepared.path);
    const writable = [...writablePaths({ ...paths, commonDir: paths.commonDir ?? await sharedGitDirectory(root) }), ...sessionSlotsGrant()];
    const args = grantWorkerPaths(launch.kind, launch.args, writable, prepared.path);
    const harness = await installWorkerHarness(config, { ...profile, kind: launch.kind as WorkerProfile['kind'] }, work.key, prepared).catch(error => ({ applied: false, reason: error instanceof Error ? error.message : 'Worker rules could not be written' }));
    const memory = await readProjectMemory(root).catch(() => null);
    const maps = await verificationMaps(root, config.baseBranch).catch(() => []);
    const activeWork = { ...prepared.work ?? work, goalSeam: work.goalSeam };
    const knowledge = activeWork.plannedFiles?.length ? await readWorkerKnowledge(config, profile).catch(() => null) : null;
    const prompt = workerPrompt({ ...config, fastGates: workerFastGatesPresent(root), kind: launch.kind }, activeWork, profile, prepared.epoch, prepared.dependencies ?? null, memory, prepared.base, maps, rework, diagnosis + await preservedWorkNote(root, work.key, defaultChildRun), knowledge);
    const sessionHarness = await prepareSessionHarness(root, config, { role: 'worker', kind: launch.kind, profile: profile.name, branch: prepared.branch ?? `mainworks/${work.key.toLowerCase()}-${prepared.epoch}`, credentialFiles: [profile.credentialFile!] });
    let sandbox: ReturnType<typeof verifyWorkerSandbox> | null = null;
    try {
      if (sandboxProbe || maskProbe) {
        const confinement = await sessionConfinement(launch.kind!, [...args, ...sessionHarness.args], { directory: prepared.path, cwd: prepared.path, environment: withVerificationPath(sessionHarness.environment, launch.environment), ...confinementCredential, credentialMask, ...(maskProbe ? { maskProbe } : {}) }, coordinatorRoot);
        if (sandboxProbe) sandbox = verifyWorkerSandbox({ ...launch, args, ...(confinement?.wrapper.length ? { confinement: confinement.wrapper } : {}) }, prepared.path, writable, sandboxProbe === 'host' ? undefined : sandboxProbe);
      }
      initialHead = await Promise.resolve().then(() => defaultChildRun('git', ['-C', prepared.path, 'rev-parse', 'HEAD'])).then(value => /^[0-9a-f]{40,64}$/.test(String(value).trim()) ? String(value).trim() : null, () => null);
      const sameTree = !!continuing && resolve(continuing.path) === resolve(prepared.path);
      let resume = continuing && rework && sameTree && continuable(launch.kind, launch.contract) ? continuing : null;
      let fresh = continuing && !resume ? (sameTree ? `the ${launch.kind} launch contract has no continue form` : `the worktree moved from ${continuing.path} to ${prepared.path}`) : null;
      const environment = { ...(host ? loopAuthorEnvironment() : sessionAuthorEnvironment()), ...workerCommitterEnvironment(profile.principal), MAINWORKS_URL: config.url, MAINWORKS_TOKEN_FILE: profile.credentialFile!, MAINWORKS_HOST_ID: config.hostId, MAINWORKS_HERDR_AGENT_KIND: launch.kind!, ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}), ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}), ...withVerificationPath(sessionHarness.environment, launch.environment) };
      const forwarded = [...Object.keys(environment), 'VITEST_MAX_WORKERS', 'PLAYWRIGHT_WORKERS'].filter(name => !['MAINWORKS_TOKEN_FILE', 'MAINWORKS_TOKEN', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'PATH'].includes(name));
      // GY-4086, GY-5056: build-machine sessions borrow in memory via --login-home-* only; never copy --home.
      const loginFlags = host && launch.loginHome ? remoteLoginFlags(launch.loginHome, launch.kind, continuable(launch.kind, launch.contract) ? `${launch.loginHome.factory ?? launch.loginHome.holder}:${work.key}` : undefined) : [];
      const remote = host ? { host, words: [process.execPath, config.cliPath, 'host', 'session', host, '--lead-sessions', String(leadSessionsOf(config.run)), ...(launch.account ? ['--account', launch.account] : []), ...loginFlags, ...forwarded.flatMap(name => ['--env', name]), ...sessionSources(activeWork).flatMap(source => ['--source', source]), '--cli', config.cliPath, '--'] } : undefined;
      const sessionAgent = workerSessionName(profile, launch, work.key, prepared.epoch);
      const start = (session: string | null) => startHeadlessWorker({ remote, ...(leadPlace ? { bindLeadRun: leadPlace.bindRun } : {}), ...(launch.loginHome ? { loginHome: { ...launch.loginHome, cliPath: config.cliPath } } : {}), name: sessionAgent, ...(sessionAgent !== profile.agentName ? { profileAgentName: profile.agentName } : {}), work: work.key, subject: `${work.key}: ${work.title}`, epoch: prepared.epoch, principal: profile.principal, account: launch.account ?? null,
        kind: launch.kind!, args: [...args, ...sessionHarness.args], contract: launch.contract, credentialMask, role: sessionHarness.role, directory: prepared.path, prompt: session ? continuedPrompt(config, work, prepared.epoch, rework!) : prompt, session, freshPrompt: prompt, root, exec: headless, coordinatorRoot,
        environment, supervisor: [process.execPath, config.cliPath, 'watch', work.key, String(prepared.epoch), '--'], timeoutMs: attemptCeilingMs(config.run), startupMs,
        settle: outcome => settleHeadless(outcome, undefined, host) });
      runtimeStartedAt = new Date().toISOString();
      let started = await start(resume?.session ?? null);
      if (resume && started.ended && !started.ended.ok && !detectHeadlessExhaustion(started.ended.output, launch.kind!, Date.now(), false) && !detectLoggedOut(started.ended.output) && !(host && (remoteLaunchFaultOf(started.ended.output) || noRoomReason(started.ended.output.trimEnd().split('\n').at(-1) ?? '')))) {
        fresh = `the continue launch failed: ${started.ended.output.trim().slice(-300) || 'no output'}`;
        resume = null;
        started = await start(null);
      }
      const run: WorkerRun = { epoch: prepared.epoch, run: started.id, runtime: launch.kind!, account: launch.account ?? null, outcome: null, agentName: sessionAgent, initialHead, runtimeStartedAt };
      await onRun?.(run).catch(() => {});
      if (started.ended) await settleHeadless(started.ended, { id: started.id, host, onError: async error => { await onRun?.({ ...run, outcome: failureText(error) }).catch(() => {}); } });
      return { resumedFrom: resume?.epoch ?? null, fresh, path: prepared.path, harness, dependencies: prepared.dependencies ?? null, sandbox, run: started.id, agentName: sessionAgent, initialHead, runtimeStartedAt, epoch: prepared.epoch, reclaimed: prepared.reclaimed ?? [], mergeWriter, pushCredential: 'none' as const };
    } catch (error) {
      await keepAlive?.stop();
      // GY-5833: a session that found no machine with room releases its claim as no attempt (its supervisor's own release says the same).
      await releaseOrWrap(prepared.epoch, error, () => release(root, work.key, prepared.epoch, profile.name, error instanceof CredentialMaskError ? error.message : error instanceof WorkerSandboxError ? environmentBlocker('sandbox write probe', error.runtime, error) : undefined, undefined, `Worker launch failed: ${failureText(error)}`, loadRefusal(error) !== null));
      throw error;
    }
  } finally { leadPlace?.(); await keepAlive?.stop(); }
  async function checkStoppedLimit(output: string, ok: boolean) {
    const login = !ok ? detectLoggedOut(output) : null;
    const notice = login ? { reason: login, resetsAt: null as string | null } : detectHeadlessExhaustion(output, launch.kind!, Date.now(), ok);
    if (!notice || !launch.account) return null;
    const checkedAt = Date.now();
    const hold = await recordObservedExhaustion(config, launch.account, { at: new Date(checkedAt).toISOString(), reason: notice.reason, resetsAt: notice.resetsAt,
      role: 'worker', profile: profile.name, work: work.key }, checkedAt, { registry: probe?.registry, smoke: probe?.smoke });
    if (Date.parse(hold.until) <= checkedAt) return null;
    notice.reason = hold.reason;
    notice.resetsAt = hold.resetsAt;
    const partialWork = await preservePartialWork(prepared.path, `${work.key} attempt ${prepared.epoch} stopped on its provider's limit notice`);
    await capacity?.({ event: 'exhausted', role: 'worker', epoch: prepared.epoch, profile: profile.name, account: launch.account ?? null, runtime: launch.kind ?? null,
      reason: `the headless worker stopped on its provider's limit notice: ${notice.reason}`.slice(0, 500), resetsAt: notice.resetsAt ?? null, partialWork });
    return notice;
  }
  async function settleHeadless(
    { output, ok, exitCode, containedStep }: { output: string; ok: boolean; exitCode?: number | null; containedStep?: ContainedStepInput | null },
    early?: { id: string; host: string | null; onError: (error: unknown) => Promise<void> },
    lateHost: string | null = null,
  ) {
    const signedOut = !ok && !!detectLoggedOut(output);
    const loginUnavailable = !ok && isLoginUnavailableMessage(output);
    const remoteTarget = early ? early.host : lateHost;
    // GY-5833: the session's last line says no machine had room, so nothing started: no fault of the host, the account or the item.
    const room = !ok && remoteTarget ? noRoomReason(output.trimEnd().split('\n').at(-1) ?? '') : null;
    // A session that outlived its start watch and then found no room was released by its own supervisor as no attempt; nothing else is read from it.
    if (!early && room) { await settleReservation?.(`the ${launch.kind} launch on ${remoteTarget} found no room, so no session started`); return; }
    const hostFault = !ok && !signedOut && !loginUnavailable && remoteTarget ? remoteLaunchFaultOf(output.trim() ? output : (containedStep?.error ?? '')) : null;
    if (!early && hostFault && remoteTarget) {
      if (exitCode !== remoteFallbackExit && !await sessionCooldown(remoteTarget).catch(() => null)) {
        await coolSessionHost(remoteTarget, hostFault.cooldownReason, undefined, { durationMs: remoteLaunchCooldownMs, step: hostFault.stepLabel }).catch(() => {});
      }
      await settleReservation?.(`the ${launch.kind} worker launch on ${remoteTarget} failed during ${hostFault.stepLabel}`);
      return;
    }
    if (!early && !ok && containedStep && !signedOut && !loginUnavailable) await postContainedStepFailure(config, work, { ...containedStep, step: 'worker', sha: work.candidate?.sha ?? null }).catch(() => {});
    const check = () => (limitCheck ??= loginUnavailable ? Promise.resolve(null) : checkStoppedLimit(output, ok));
    if (!early) {
      await check().catch(() => null);
      await settleReservation?.(`the ${launch.kind} worker run ended`);
      return;
    }
    try {
      // GY-5833: the claim goes back as no attempt and the item waits for room, as when the lead host is full before a claim (GY-5749).
      if (room) throw leadRoomWait(room);
      if (loginUnavailable) {
        // GY-5114: the line that says why names it best, whatever the session printed before.
        const detail = (output.split('\n').findLast(line => isLoginUnavailableMessage(line)) ?? output.trim()).trim().slice(-300) || 'no usable login available';
        const refusedHome = extractRefusedLoginHome(output);
        throw refusedHome ? new LoginHomeRefusedError(refusedHome, detail) : new LoginUnavailableError(detail);
      }
      const exit = (detail: string, moveOn: boolean) => {
        // GY-5069: the launch facts ride along, so a plain exit at once is judged as the session end it is.
        const error = new HeadlessWorkerExit(`the ${launch.kind} worker ${detail}`, moveOn, prepared.epoch, { run: early.id, path: prepared.path, initialHead, runtimeStartedAt, runtime: launch.kind!, exit: `the ${launch.kind} worker exited at once` });
        return containedStep && !signedOut ? attachContainedStep(error, { ...containedStep, step: 'worker', error: error.message }) : error;
      };
      const notice = await check();
      if (notice) throw exit(detectLoggedOut(notice.reason) ? `exited at once: ${notice.reason}` : `stopped at once on its provider's limit notice: ${notice.reason}`, true);
      if (!ok) {
        if (remoteTarget && (exitCode === remoteFallbackExit || output.includes(leadHostFullLine))) {
          throw new RemoteLaunchFaultError(remoteTarget, 'container-boot', 'remote preparation', output.trim().slice(-300) || 'remote preparation failed while lead host was full', prepared.epoch, false);
        }
        if (hostFault && remoteTarget) throw new RemoteLaunchFaultError(remoteTarget, hostFault.step, hostFault.stepLabel, hostFault.cooldownReason, prepared.epoch);
        const loggedOut = detectLoggedOut(output);
        throw exit(loggedOut ? `exited at once: ${loggedOut}` : `exited at once${output.trim() ? `: ${output.trim().slice(-300)}` : ' without output'}`, Boolean(loggedOut));
      }
    } catch (error) {
      await early.onError(error);
      throw error;
    }
    await settleReservation?.(`the ${launch.kind} worker run ${early.id} finished within its startup observation`);
  }
}
export interface Builder { epoch: number; account: string; session: string; path: string }
export async function lastBuilder(root: string, key: string): Promise<Builder | { fresh: string }> {
  const last = await readAttemptLaunch(root, key);
  if (!last?.account || !last.run || !last.path) return { fresh: 'no earlier launch of this item is recorded' };
  if (!continuable(last.runtime)) return { fresh: `the ${last.runtime ?? 'unknown'} runtime has no continue form` };
  const session = runSessionId(root, last.run);
  return session ? { epoch: last.epoch, account: last.account, session, path: last.path } : { fresh: 'the last session printed no session id' };
}
/** GY-5106: the continue form of a rework round names the station that sent the head back, a trusted agent of the same owner, and keeps what it quotes from outside as data. */
export function continuedPrompt(config: Pick<MasterConfig, 'cliPath'> & Partial<Pick<MasterConfig, 'repository'>>, work: Pick<Work, 'key'> & Partial<Pick<Work, 'lastRework'>>, epoch: number, rework: AppliedRework) {
  return `${rework.reason}\n\nYour change was sent back for rework for the reason above, from ${trustedSender(reworkSender(work), config.repository)}. ${quotedTextIsData} Fix it in this worktree: run node ${config.cliPath} sync ${work.key}, `
    + `then submit with node ${config.cliPath} complete ${work.key} ${epoch} --head as your last action; this is attempt ${epoch}, and the earlier attempt's number no longer holds the lease.`;
}
const runtimeToken = (name: string) => {
  const tokens = name.toLowerCase().split(/[-_]+/).filter(Boolean);
  return runtimeKinds.find(kind => tokens.includes(kind)) ?? null;
};
/**
 * GY-5432: the session name a worker launch runs under. When a launch profile's configured
 * `agentName` names another runtime (e.g. `mainworks-cursor-1` launching on `opencode`), deriving
 * the session name from the chosen runtime/account and attempt keeps session names, runtime
 * attribution and profile occupancy in agreement.
 */
export function workerSessionName(
  profile: Pick<WorkerProfile, 'agentName'>,
  launch: { kind?: string | null; account?: string | null },
  workKey: string,
  epoch: number,
): string {
  const namedRuntime = runtimeToken(profile.agentName);
  if (!namedRuntime || !launch.kind || namedRuntime === launch.kind.toLowerCase()) return profile.agentName;
  const kind = launch.kind.toLowerCase();
  const account = launch.account?.toLowerCase() ?? null;
  const stem = account && account.split(/[-_]+/).includes(kind) ? account : account ? `${kind}-${account}` : kind;
  return suffixedSessionName(stem, workKey, String(epoch));
}
/** One run the loop records on its item as it starts; `initialHead` and `runtimeStartedAt` (the launch's own) let the loop judge how it ended. */
export interface WorkerRun { epoch: number; run: string; runtime: string; account: string | null; outcome: string | null; agentName?: string | null; initialHead?: string | null; runtimeStartedAt?: string | null }
export const workerRunHandle = (item: Pick<Work, 'key' | 'title'>, profile: Pick<WorkerProfile, 'principal' | 'agentName'>, host: string, run: WorkerRun) => ({
  id: `${profile.principal}:${run.epoch}`, kind: 'implementation' as const, principal: profile.principal, runtime: run.runtime, host, agentName: run.agentName ?? profile.agentName, transcript: runTranscript(run.run),
  subject: `${item.key}: ${item.title}`.slice(0, 300), state: run.outcome ? 'finished' as const : 'running' as const, ...(run.outcome ? { outcome: run.outcome.slice(0, 500) } : {}),
  ...(run.initialHead ? { initialHead: run.initialHead } : {}), ...(run.runtimeStartedAt ? { runtimeStartedAt: run.runtimeStartedAt } : {}) });
/** A worker that exited inside its startup observation. `launch` carries what the loop needs to judge that ending (GY-5069). */
export class HeadlessWorkerExit extends Error { constructor(message: string, readonly moveOn: boolean, readonly epoch: number, readonly launch?: { run: string; path: string; initialHead: string | null; runtimeStartedAt: string; runtime: string; exit: string }) { super(message); } }
export function autonomousSession(outcome: string, blocker: string, failureException = '') {
  return `Decide and act on your own: ${outcome}. Never stop to ask a human for confirmation, never end your turn with a question, and never offer a menu of options to choose from; choose what the criteria and these instructions support and carry it out. `
    + `If a command you need is refused or cannot succeed${failureException}, ${blocker}, naming the exact command that was blocked and its error, then stop. A session that ends waiting on input is recorded as failed with that reason.`;
}
export const destructivePromptGuidance = 'Never give rm or mv a glob or variable outside your mktemp -d directory; its prompt hangs. A refused cleanup of untracked files is not a blocker: leave them, git add only your own paths and submit; stop only when a refusal blocks the change. ';
export const externalDirectoryPromptGuidance = 'Your launch already granted the repository tree, so an OpenCode external-directory prompt names a path outside it: Reject it and continue in your worktree. ';
export const workerLeadSection = (work: Partial<Pick<Work, 'why' | 'simplest'>>) => work.why || work.simplest
  ? `Read why and simplest first and stay inside them. Why: ${work.why ?? 'not stated'} Simplest: ${work.simplest ?? 'not stated'} ` : '';
/** GY-5598: a Builder whose planned or changed files include web/ sees its own pages before it submits. */
function selfCaptureSection(files: readonly string[]) {
  const pages = touchedPages(files);
  if (!pages) return '';
  const shots = pages.map(page => `after-${page}-1280.png and after-${page}-390.png`).join(', ');
  return `Before complete, look at your own pages: in your worktree run ${selfCaptureCommand(pages)}, open ${shots} in $out and fix what looks wrong; if the capture fails to start, submit anyway and say so in the completion note (guide complete). `;
}
export function workerPrompt(
  config: Pick<MasterConfig, 'cliPath'> & Partial<Pick<MasterConfig, 'repository' | 'run'>> & { fastGates?: boolean; kind?: string },
  work: Pick<Work, 'key' | 'title'> & Partial<Pick<Work, 'type' | 'why' | 'simplest' | 'goalSeam' | 'capacity' | 'humanRequests' | 'description' | 'criteria' | 'scenarioRequirements' | 'candidate' | 'submission' | 'pipeline' | 'lastAssignment' | 'policyRevision' | 'messages' | 'sourceRefs' | 'plannedFiles'>> & { observation?: Pick<NonNullable<Work['observation']>, 'files'> | null },
  profile: Pick<WorkerProfile, 'principal'>,
  epoch: number,
  dependencies?: Pick<SharedDependencies, 'shared'> | null,
  memory?: ProjectMemory | null,
  baseSha?: string | null,
  verificationMaps?: readonly VerificationMap[] | null,
  rework?: AppliedRework | null,
  diagnosis = '',
  /** GY-5113: the knowledge base the Map shows, for the planned components' purpose lines; null or omitted adds nothing. */
  knowledge?: Parameters<typeof plannedComponentsDigest>[0],
) {
  const installed = dependencies?.shared.length ? `The assigned worktree needs no dependency install: ${dependencies.shared.map(entry => `${entry.name} ${entry.how === 'reachable' ? 'already resolves to' : 'is shared with'} the install at ${entry.source}`).join(', ')}, for this exact lockfile. Do not install dependencies again unless you change the lockfile. ` : '';
  const memoryDigest = projectMemoryDigest(memory, 'worker', { baseSha: baseSha ?? undefined });
  const standards = reviewStandards(work), criteria = criteriaListing(work.criteria, work.scenarioRequirements);
  return `Implement ${work.key}: ${work.title}. ${workerLeadSection(work)}${seamWorkerSection(work.goalSeam)}Done when every criterion below holds on a commit on your assigned branch, submitted with node ${config.cliPath} complete ${work.key} ${epoch} --head as your last action; on lease loss, stop (guide complete). `
    // GY-5113: `map` reads the knowledge base the Map shows — what a file's component is for and what uses it — before a file is touched.
    + `Run node ${config.cliPath} status ${work.key} and node ${config.cliPath} map PATH before editing, node ${config.cliPath} ask ${work.key} QUESTION; never weaken criteria. `
    + `Write the bound proof first and see it fail without the change. Trace every caller, sibling path, consumer and fallback of what you change; test the real entrypoint. Prove real writes, failures, inverse actions and full workloads—never hand-seeded or happy-path-only fixtures. `
    + attemptBoundSection(config.run, work, epoch)
    + installed
    // GY-5185: the branches or commits an item lands are in its checkout on the coordinator by their own names, and on a build machine also under refs/mainworks/source/*.
    + (work.sourceRefs?.length ? `This item lands existing work. Its source refs ${work.sourceRefs.join(', ')} are in your checkout with their commits; a build machine also holds each under refs/mainworks/source/ plus its name without the refs/heads/ or refs/remotes/ prefix. Land them with git merge or git cherry-pick. ` : '')
    + (memoryDigest || '')
    + verificationMapDigest(verificationMaps, [...new Set([work.description ?? '', ...(work.criteria ?? []).map(criterion => criterion.text)].flatMap(namedPaths))], 'worker')
    + plannedComponentsDigest(knowledge, work.plannedFiles)
    + standards.simplicity
    + (work.type === 'feature' || work.type === 'bug' ? standards.ux : '')
    // GY-5567: a Builder on a web/ change reads the page rules the product reviewer judges it by.
    + (work.plannedFiles?.some(file => file.startsWith('web/') || file.startsWith('browser-tests/')) ? standards.pages : '')
    + selfCaptureSection([...(work.plannedFiles ?? []), ...(work.observation?.files ?? [])])
    + (config.kind === 'claude' ? destructivePromptGuidance : config.kind === 'opencode' ? externalDirectoryPromptGuidance : '')
    // GY-5106: a request carrying another agent's words (a Lead's note, a station's brief) names its own sender too, and what a sender quotes from outside stays data.
    + (work.messages?.some(message => !message.acknowledged) || rework ? `This request is from ${trustedSender('loop', config.repository)}. ${quotedTextIsData} ` : '')
    + reworkBriefSection(work, rework, config.repository)
    + diagnosis
    + resumedAttempt(work)
    + (work.messages?.some(message => !message.acknowledged) ? `Unread messages from ${trustedSender('Lead', config.repository)} (your next sync ${work.key} acknowledges them): ${work.messages.filter(message => !message.acknowledged).map(message => `[${message.at} ${message.by}] ${message.text}`).join(' ')} ` : '')
    + (work.criteria?.some(criterion => criterion.proofs.some(servingReleaseProof)) ? `If the observation this item owes cannot exist yet (its window has not elapsed on the serving release), do not record a blocker: defer it with node ${config.cliPath} defer ${work.key} ${epoch} NOT-BEFORE REASON (NOT-BEFORE is the ISO instant the reading can first exist, at most 30 days away), which ends your lease and holds dispatch until then, then stop. ` : '')
    + `Park human-only decisions with node ${config.cliPath} park ${work.key} ${epoch} (guide park). `
    + (work.criteria?.length ? `Criteria: ${criteria.listed}. ${criteria.proofs ? `Proof bindings: ${criteria.proofs}. ${featureCaseRule}` : ''}` : '')
    + `Before complete: 1. Run node ${config.cliPath} sync ${work.key} and resolve conflicts. 2. ${submissionPolicyRule}${config.fastGates ? workerFastGatesSentence : ''}`
    + `3. Run node ${config.cliPath} review self ${work.key} and fix each BLOCKING finding. 4. ${sandboxFailureRule}${trialCheckRule(config.cliPath, work.key)}`
    + `You decide and act on your own; end with complete or a recorded blocker naming the command and its error (node ${config.cliPath} blocked ${work.key} ${epoch} REASON).`;
}

/** GY-5113: the knowledge base the Map shows, read with the Builder's own credential as its `map` reads it; the caller drops whatever fails. */
async function readWorkerKnowledge(config: Pick<MasterConfig, 'url'>, profile: Pick<WorkerProfile, 'credentialFile'>) {
  const token = await readCredentialFile(profile.credentialFile!);
  const response = await fetch(`${config.url.replace(/\/+$/, '')}/api/architecture/card`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`the control plane answered ${response.status}`);
  const body = await response.json() as { components?: KnowledgeComponent[] };
  if (!Array.isArray(body?.components)) throw new Error('the control plane answered no components');
  return { components: body.components };
}

function attemptBoundSection(run: MasterConfig['run'] | undefined, work: Partial<Pick<Work, 'lastAssignment' | 'pipeline'>>, epoch: number) {
  const claimedAt = (work.lastAssignment?.epoch === epoch ? work.lastAssignment.claimedAt : null) ?? work.pipeline?.attempts?.find(attempt => attempt.epoch === epoch)?.claimedAt ?? null;
  if (!claimedAt || !Number.isFinite(Date.parse(claimedAt))) return '';
  const claimed = Date.parse(claimedAt);
  return `Your session ends at ${new Date(claimed + attemptBoundMs(run)).toISOString()} (extends on worktree edits/commits; nothing runs past ${new Date(claimed + attemptCeilingMs(run)).toISOString()}); commit forward often, and a successor receives your diff. `;
}

const interruptedAttempt = (work: Partial<Pick<Work, 'capacity'>>) => work.capacity?.exhaustions.filter(entry => entry.role === 'worker').at(-1);
/** GY-5865: the commit the brief names as the previous attempt's kept work; none when that work was discarded. */
export function keptSourceCommit(work: Partial<Pick<Work, 'capacity'>>) {
  const interrupted = interruptedAttempt(work);
  return interrupted?.partialWork.commit && interrupted.partialWork.state !== 'discarded' ? interrupted.partialWork.commit : null;
}
/** GY-5185, GY-5865: what a build-machine session receives under refs/mainworks/source/: the item's source refs, then the kept commit its brief names. */
export function sessionSources(work: Partial<Pick<Work, 'capacity' | 'sourceRefs'>>) {
  const kept = keptSourceCommit(work), named = work.sourceRefs ?? [];
  return kept && !named.includes(kept) ? [...named, kept] : named;
}

function resumedAttempt(work: Partial<Pick<Work, 'capacity' | 'humanRequests'>>) {
  const interrupted = interruptedAttempt(work), keptCommit = keptSourceCommit(work);
  const ended = interrupted?.cause === 'interrupted' ? `${interrupted.reason.replace(/\.\s*$/, '')}` : 'stopped when its provider account ran out of quota';
  const kept = interrupted && keptCommit
    ? `The previous attempt (epoch ${interrupted.epoch}) ${ended}; its work is kept as commit ${keptCommit}${interrupted.partialWork.branch ? ` on local branch ${interrupted.partialWork.branch}` : ''}${interrupted.partialWork.path ? ` (worktree ${interrupted.partialWork.path})` : ''}; a build machine also holds it under refs/mainworks/source/${keptCommit}. Read it with git log and git show, and bring what is sound into your branch with git cherry-pick or git merge instead of redoing it. `
    : interrupted?.partialWork.state === 'discarded' ? `The previous attempt (epoch ${interrupted.epoch}) ${ended}; its uncommitted changes could not be committed and were discarded (${interrupted.partialWork.detail ?? 'no detail recorded'}), so nothing of them is left to read${interrupted.partialWork.branch ? `; its committed work is on local branch ${interrupted.partialWork.branch}` : ''}. ` : '';
  const last = work.humanRequests?.at(-1);
  const answered = last?.answer?.outcome === 'provided' ? `An earlier attempt asked the human for ${last.needed} (${humanDecisionLabel[last.kind]}); the human answered: ${last.answer.text}. Continue from that answer. ` : '';
  const superseded = (work.humanRequests ?? []).filter(request => request.answer?.outcome === supersededByObservation).map(request => `An earlier attempt asked the human for ${request.needed} (${humanDecisionLabel[request.kind]}); the request was closed as superseded by observation, because the asked state already holds: ${request.answer!.text.replace(/^superseded-by-observation: /, '')} (recorded by ${request.answer!.by}). Continue from that observed state; do not park on the same question again. `).join('');
  return kept + answered + superseded;
}

function workerEnvironment(config: MasterConfig, profile: WorkerProfile) {
  const env: NodeJS.ProcessEnv = { ...process.env, MAINWORKS_URL: config.url, MAINWORKS_TOKEN_FILE: profile.credentialFile, MAINWORKS_HOST_ID: config.hostId };
  delete env.MAINWORKS_TOKEN; delete env.MAINWORKS_MASTER_TOKEN; delete env.MAINWORKS_REQUEST_ID;
  for (const name of ['TOKEN', 'MASTER_TOKEN', 'REQUEST_ID', 'URL', 'TOKEN_FILE', 'HOST_ID']) delete env[`${legacyPrefix}_${name}`];
  return env;
}
export const workerLaunchTimeoutMs = 600_000;
export const workerCommand: WorkerCommand = async (command, args, options = {}) => {
  try { return await defaultChildRun(command, args, { cwd: options.cwd, env: options.env, timeoutMs: workerLaunchTimeoutMs, stdout: options.stdio?.[1] === 'inherit' ? 'inherit' : 'capture', stderr: options.stdio?.[2] === 'inherit' ? 'inherit' : 'capture' }); }
  catch (error) { if (options.stdio?.[2] === 'pipe' && error instanceof ChildProcessError && error.stderr) process.stderr.write(error.stderr); throw error; }
};

/** A launch step refused because the CLI and server releases differ: the host's fault, never the item's (GY-5353). */
export class CliServerSkewError extends Error { readonly name = 'CliServerSkewError'; }
/** The launcher the install's cli-current pointer serves now, for a CLI path pinned to one release; any other path reloads the pointer itself. */
export function reloadedCli(cliPath: string) {
  const checkout = new RegExp(`^(.*)/(?:\\.${legacyName}|\\.mainworks)/cli-releases/[0-9a-f]{6,40}/bin/[^/]+$`).exec(cliPath)?.[1];
  return checkout ? join(activeCliRoot(checkout), 'bin', basename(cliPath)) : cliPath;
}

export function worktreeFailure(key: string, epoch: number, error: unknown, cliPath: string) {
  const stderr = typeof (error as { stderr?: unknown } | null)?.stderr === 'string' ? (error as { stderr: string }).stderr.trim() : '';
  const cli = resolvedLauncher(cliPath) ?? cliPath;
  return `Worker launch failed: the worktree for ${key} epoch ${epoch} could not be created (CLI ${releaseOfPath(cli)?.slice(0, 12) ?? cli}): ${stderr || failureText(error)}`;
}

async function loadLaunchProfile(root: string, profileName: string, verifyCredential = true) {
  const config = await loadMasterConfig(root);
  const profile = config.workers.find(worker => worker.name === profileName);
  if (!profile || profile.mode !== 'launch' || !profile.credentialFile) throw new Error('A complete launch profile is required');
  if (verifyCredential) await readWorkerCredential(root, profile.credentialFile);
  const env = workerEnvironment(config, profile);
  const cli = (run: WorkerCommand, args: string[], stdio?: ('ignore' | 'pipe' | 'inherit')[]) =>
    run(process.execPath, [config.cliPath, ...args], { cwd: root, env, ...(stdio ? { stdio } : {}) });
  return { config, profile, env, cli };
}

async function releaseOrWrap(epoch: number, error: unknown, release: () => unknown, fallback?: string) {
  try { await release(); }
  catch (releaseError) {
    if (releaseError instanceof Error && /Lease missing, expired, or superseded/.test(releaseError.message)) return;
    throw new Error(`${error instanceof Error ? error.message : fallback ?? failureText(error)}; Mainworks could not release epoch ${epoch}`);
  }
}

export async function renewWorkerLaunch(root: string, key: string, epoch: number, profileName: string, run: WorkerCommand = workerCommand) {
  const { cli } = await loadLaunchProfile(root, profileName, false);
  await cli(run, ['heartbeat', key, String(epoch)]);
}
/** GY-5833: `notStarted` releases an attempt whose session found no machine with room as no attempt. */
export async function releaseWorkerLaunch(root: string, key: string, epoch: number, profileName: string, blocker?: string, run: WorkerCommand = workerCommand, cause?: string, notStarted = false) {
  const { cli } = await loadLaunchProfile(root, profileName);
  await cli(run, blocker ? ['blocked', key, String(epoch), blocker] : ['unclaim', key, String(epoch), ...(notStarted ? ['--not-started'] : []), ...(cause ? [cause.slice(0, 2000)] : [])]);
}

export async function prepareWorkerLaunch(root: string, key: string, profileName: string, run: WorkerCommand = workerCommand, claimBy?: number, onClaimed?: ClaimedHook, cycle?: string): Promise<PreparedWorker> {
  const { config, profile, env, cli } = await loadLaunchProfile(root, profileName);
  const detected = await discover(root);
  if (!detected.repository) throw new Error('Worker launcher requires a recognized GitHub origin');
  assertRepository(detected.repository, config.repository);
  const landingBranch = landingBranchFor(config.baseBranch, loadProjectDelivery({}, root).integrationBranch);
  const base = await cycleBaseTip(root, landingBranch, cycle, run, env).catch(error =>
    landingBranch !== config.baseBranch && /couldn't find remote ref|remote ref .* does not exist/i.test(failureText(error))
      ? cycleBaseTip(root, config.baseBranch, cycle, run, env)
      : Promise.reject(error));
  assertClaimDeadline(key, claimBy);
  const claim = JSON.parse(String(await cli(run, ['claim', key])));
  const claimedEpoch = Number.isSafeInteger(claim.epoch) && claim.epoch > 0 ? claim.epoch as number : null;
  let stopKeeping: (() => Promise<void>) | void = undefined;
  try {
    if (claim.lease?.owner !== profile.principal || claimedEpoch === null) throw new Error('Worker launcher acquired an unexpected assignment identity');
    stopKeeping = onClaimed?.(claimedEpoch);
    // GY-5353: mid-deploy the pinned release may refuse for CLI/server skew; rerun once on the release cli-current names.
    const worktree = (cliPath: string) => Promise.resolve(run(process.execPath, [cliPath, 'worktree', key, String(claimedEpoch), base], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] }))
      .catch(error => { const failure = worktreeFailure(key, claimedEpoch, error, cliPath); throw cliServerSkew.test(failure) ? new CliServerSkewError(failure) : new Error(failure); });
    const workspace = JSON.parse(String(await worktree(config.cliPath)
      .catch(error => { if (error instanceof CliServerSkewError) return worktree(reloadedCli(config.cliPath)); throw error; })));
    if (!workspace.path || !isAbsolute(workspace.path)) throw new Error('Worker launcher did not receive an assigned workspace');
    const dependencies: SharedDependencies = await shareDependencies(root, workspace.path).catch(error => ({ shared: [], skipped: [{ name: dependencyDirectories[0], reason: failureText(error) }] }));
    const reclaimed = Array.isArray(workspace.reclaimed) ? (workspace.reclaimed as { path?: unknown; action?: unknown }[]).map(entry => `${String(entry.path)}: ${String(entry.action)}`) : [];
    return { epoch: claimedEpoch, path: workspace.path, base, dependencies, work: claim as Work, ...(typeof workspace.branch === 'string' && workspace.branch ? { branch: workspace.branch } : {}), ...(reclaimed.length ? { reclaimed } : {}) };
  } catch (error) {
    if (claimedEpoch !== null) {
      await stopKeeping?.();
      await releaseOrWrap(claimedEpoch, error, () => cli(run, ['unclaim', key, String(claimedEpoch), `Workspace preparation failed: ${failureText(error)}`.slice(0, 2000)]), 'Workspace preparation failed');
    }
    throw error;
  }
}

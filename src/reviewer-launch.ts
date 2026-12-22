import { legacyPrefix } from '../bin/legacy-names.mjs';
import { Refusal } from './model/refusal.js';
import { writeFailure } from './disk-space.js';
import { pageShotsFor, servedPageShotsFor, touchedPages, type PageShots } from './review-page-shots.js';
import { changesPages } from './model/product-review.js';
import { referenceCheckFor, referenceFindings, referenceRefusal, referenceScreenshots, type ReferenceCheck } from './review-reference.js';
import { extractChangedAssertions, type ChangedAssertion } from './model/changed-assertions.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { defaultChildRun, type ChildRun } from './child-runner.js';
import { type PromptDelivery, type StartBounds, type RequestDelivery } from './master/launch.js';
import { accountLaunch, NoHealthyAccountError, profileAccount, recordEnvironmentLog, recordObservedExhaustion, onSelectedSession, registrySessionOf, selectAccount, type AccountSkip, type LaunchAccount } from './master/environments.js';
import { piLaunchKeyEnvironment } from './runner/roles.js';
import { mergeSubject, trialMerge } from './merge-writer/trial.js';
import { allocateManagedCheckout, lockfiles, shareDependencies } from './master/worktrees.js';
import { containedInstall, npmCiEnvironment } from './cli/test-isolation.js';
import { buildArgv, declaredBuildArgv, installArgv, packageManager } from './package-manager.js';
import { LauncherUnavailableError, loadMasterConfig } from './master/config.js';
import { holdRepeatedLimitAccount } from './master/launch-account.js';
import { prepareSessionHarness } from './master/harness.js';
import { defaultReviewerProfile, runtimeLoginHomes, selectReviewerProfile, sessionAgentName, type MasterConfig, type ReviewerProfile } from './master/profiles.js';
import { credentialMaskFor, insideMasterConfinement, reviewerCredentialDirectory } from './master/confinement.js';
import { moveOffLoggedOutAccount } from './master/logged-out.js';
import { tryTakeHeavySlot, withVerificationPath, type HeldSlot } from './master/verification-slots.js';
import { projectVariable, slotsDirectoryVariable } from './master/verification-budget.js';
import { setting } from './setting.js';
import { findingLocation } from './review-cap.js';
import { postReview, writeReviewBinding } from './review-post.js';
import { defaultHeadlessExec, liveSessionHosts, reserveLeadSession, startHeadlessSession, type HeadlessExec, type HeadlessSession } from './headless-session.js';
import { liveRun, whilePreparing } from './runner/registry.js';
import type { FleetProbe } from './fleet.js';
import { implementerIdentities, type Work } from './model.js';
import { removeSessionCheckout, type FilesystemProbe } from './install/worktree-root.js';
import { readVerificationMaps, type VerificationMap } from './verification-maps.js';
import { namedPaths } from './model/documentation-glob.js';
import { readProjectMemory } from './project-memory.js';
import { reviewLaunchKind } from './model/post-merge-review.js';
import { servingReport } from './deploy-watch.js';
import { serveReviewHead, ServeTurnTakenError } from './review-serve.js';
import { runEnvironment } from './runner/pi.js';
import { provisionBrowserTool } from './browser-tool.js';
import { endRegistrySessionById } from './master/registry-slot.js';
import { leadSessionsOf, remoteRuntimes, remoteSessionHost } from './remote-session.js';
import { freePort } from './serve-app.js';
import { containedStepOf, type ContainedStepInput } from './model/contained-step.js';
import { postContainedStepFailure } from './contained-failure-client.js';
import { recentReviewSnapshot, type ReviewSnapshot } from './review-snapshot.js';
import { refusalCode, reviewRecordSchema, updateReviewLedger, type ReviewRecord } from './reviewer-ledger.js';
import { headlessReviewAnswer, launcherPath, productTrialEvidence, reviewDiff, reviewPrompt } from './reviewer-prompt.js';
import { anchorSessionCheckout, sessionCoordinatorRoot, sessionWritable, verifySessionSandbox, type SessionSandboxProbe } from './session-sandbox.js';
import { type HeadlessReviewContext, type ReviewBinding, ReviewSessionPending, UnknownReviewerProfileError, answeringRecord, assertReviewCandidate, clearReviewerProfileRefusal, cliUnreachableRefusal, closeReviewSession, configuredProfileFingerprint, earlierChangeRequest, errorMessage, failedStepTail, headServeDeclaration, postHeadlessReview, postWorkRoute, productLaunchRefusal, readReviewerProfileRefusal, recordCouldNotRunReview, recordKind, recordProductVerdict, recordReviewerProfileRefusal, requestSessionInHerdr, reviewHistory, reviewKindSpec, reviewLive, reviewerProfileRefusalLimit, reviewerProfileRetryMs, serveStarter, settleHeadlessReview, staleReviewReason } from './reviewer.js';
import { checkLoginHomeRemote, isLoginUnavailableError, type LoginHomeCheck } from './login-home.js';

async function reviewBuildArgv(worktree: string): Promise<string[] | null> {
  const manager = packageManager(worktree), declaredBuild = declaredBuildArgv(worktree, manager), build = declaredBuild ?? buildArgv(manager, null);
  const scripts = await readFile(join(worktree, 'package.json'), 'utf8').then(text => JSON.parse(text)?.scripts, () => undefined);
  return build && (declaredBuild || scripts?.build || (manager.name === 'pnpm' && manager.workspace)) ? build : null;
}

/** GY-5738: why a Pi account cannot run a review (no key for its model), or null when it can. */
async function keyRefusal(account: LaunchAccount | null): Promise<string | null> {
  if (account?.kind !== 'pi' || !('fleet' in account)) return null;
  return piLaunchKeyEnvironment(account, account.fleet.modelId, account.fleet.contract.environment ?? {}).then(() => null, (error: unknown) => errorMessage(error));
}

export async function launchReview(root: string, work: Work, profileName: string | undefined, agents: { name?: string }[], observedAt: string, dependencies: {
  run?: ChildRun;
  coordinatorRoot?: string;
  now?: () => Date;
  requestId?: string;
  request?: { sha: string; baseSha: string; policyRevision: number };
  probe?: FleetProbe;
  prompt?: PromptDelivery;
  start?: StartBounds;
  filesystem?: FilesystemProbe;
  sandbox?: SessionSandboxProbe;
  verificationMaps?: (root: string, baseBranch: string) => Promise<VerificationMap[]>;
  postMerge?: { mergeSha: string; baseTip?: string };
  product?: boolean;
  refuseServeTurn?: boolean;
  browserTool?: (environment: { PATH?: string }) => string | null;
  recordCouldNotRun?: (config: Pick<MasterConfig, 'url' | 'credentialFile'>, work: Work, review: { reviewer: string; sha: string; baseSha: string; reason: string }) => Promise<unknown>;
  registerLaunch?: (work: Work, launch: ControlPlaneLaunchInput) => Promise<{ launch: string }>;
  headless?: HeadlessExec | null;
  headlessStartupMs?: HeadlessSession<unknown>['startupMs'];
  replaceDead?: boolean;
  sessionHost?: (kind: string) => Promise<string | null>;
  /** GY-5447: ask whether the account's login may be lent to a build machine; default talks to the login home as dispatch.ts does. */
  loginHomeCheck?: LoginHomeCheck;
  /** GY-5200: runs the hand-off to the runtime — the dispatcher's launch bound — once the head is served and captured. */
  handoff?: <T>(start: () => Promise<T>) => Promise<T>;
  /** GY-5505: how long the page capture may run; default pageShotsLimitMs. */
  pageShotsLimitMs?: number;
} = {}) {
  dependencies = { ...dependencies, coordinatorRoot: sessionCoordinatorRoot(root, dependencies) };
  const now = dependencies.now ?? (() => new Date()), run = dependencies.run ?? defaultChildRun;
  if (insideMasterConfinement()) throw new Error('Review execution belongs to the unconfined host master run loop; the durable control-plane review request remains queued.');
  const headless = dependencies.headless ?? defaultHeadlessExec();
  const config = await loadMasterConfig(root), cli = config.cliPath ?? launcherPath;
  const postMerge = dependencies.postMerge, product = !!dependencies.product;
  if (product && postMerge) throw new Error('A product review judges a candidate head, never a delivered merge commit');
  const kind = reviewLaunchKind({ postMerge: !!postMerge, product }), spec = reviewKindSpec[kind];
  const profile: ReviewerProfile | undefined = profileName ? config.reviewers.find(item => item.name === profileName) : selectReviewerProfile(config).profile ?? defaultReviewerProfile;
  if (!profile) {
    if (profileName) {
      const at = now().getTime(), known = await readReviewerProfileRefusal(config);
      if (known && known.profile === profileName && known.profiles === configuredProfileFingerprint(config)
        && known.refusals >= reviewerProfileRefusalLimit && at - Date.parse(known.at) < reviewerProfileRetryMs)
        throw new UnknownReviewerProfileError(profileName, `Unknown reviewer profile ${profileName}: refused ${known.refusals} launches in a row (last at ${known.at}); backing off to one attempt every ${reviewerProfileRetryMs / 60_000} minutes until the profiles change — write them with mainworks master environments --apply`);
      await recordReviewerProfileRefusal(config, profileName, at);
      throw new UnknownReviewerProfileError(profileName, `Unknown reviewer profile ${profileName}`);
    }
    throw new Error('Add a reviewer profile with master reviewer add before launching a review');
  }
  if (await readReviewerProfileRefusal(config)) await clearReviewerProfileRefusal(config);
  const binding = postMerge ? await postMergeBinding(root, work, postMerge, dependencies.run) : assertReviewCandidate(work, observedAt, dependencies.request);
  const reviewerIdentity = profile.agentName;
  if (spec.checkImplementer && implementerIdentities(work).includes(reviewerIdentity)) throw new Error(`${reviewerIdentity} implemented ${work.key}; an identity cannot independently review its own work`);
  // GY-5068: a product review builds the head merged onto current main — the merge writer's own merge, with no ref
  // written — so a build fix main gained after the head was cut never sends the head back; a conflict does, naming its files.
  const mainSha = product ? work.observation?.baseTip ?? binding.baseSha : null;
  const onMain = mainSha ? await trialMerge(async (args, env) => String(await run('git', ['-C', root, ...args], env ? { env: { ...process.env, ...env } } : undefined)),
    { head: binding.sha, baseTip: mainSha, subject: mergeSubject(work), ref: null }) : null;
  if (onMain && 'conflict' in onMain) {
    const reason = `Head ${binding.sha.slice(0, 12)} conflicts with main ${mainSha!.slice(0, 12)} in ${onMain.conflict.join(', ')}; merge main into the head and resolve them.`;
    await recordProductVerdict(config, work, { reviewer: reviewerIdentity, sha: binding.sha, baseSha: binding.baseSha, mainSha: mainSha!, verdict: 'changes-requested', reason });
    throw new Error(`The product review of ${work.key} sent it back: ${reason}`);
  }
  const reviewedSha = onMain?.mergeSha ?? binding.sha;
  const verdictToken = randomBytes(32).toString('hex');
  const verdictTokenHash = createHash('sha256').update(verdictToken, 'utf8').digest('hex');
  const id = randomUUID(), sessionDirectory = resolve(reviewerCredentialDirectory(config), 'sessions', id), requestId = dependencies.requestId;
  const pendingRefusal = (message: string, agentName: string, extra?: Partial<ReviewSessionPending['pending']>) =>
    ({ refusal: new ReviewSessionPending(message, work.key, { sha: binding.sha, agentName, ...extra }) });
  const reservation = await updateReviewLedger(root, async ledger => {
    const pendings = ledger.reviews.filter(record => record.state === 'pending' && record.key === work.key && recordKind(record) === kind);
    const current = pendings.find(pending => !staleReviewReason(pending, [work]));
    let replacedSession: string | undefined;
    if (current) {
      if (dependencies.replaceDead && !reviewLive(current, agents)) {
        replacedSession = current.session;
        await closeReviewSession(root, current, { run: dependencies.run, now }, { state: 'failed', resolution: 'replaced by master review: the reviewer session was not live', force: true });
      } else return pendingRefusal(`A reviewer session for ${work.key} is already ${current.launching ? 'being launched' : 'pending'} on ${current.sha.slice(0, 7)} (${current.agentName}${current.requestId ? `, request ${current.requestId}` : ''}); one review request is answered by one session, so no second one is launched`, current.agentName, { sha: current.sha, ...(current.requestId ? { requestId: current.requestId } : {}) });
    }
    const answered = requestId ? answeringRecord(ledger.reviews, requestId, binding.sha, work.observation) : null;
    if (answered) return pendingRefusal(`Reviewer session ${answered.agentName} already answered ${work.key} review request ${requestId} on ${binding.sha.slice(0, 7)} with ${answered.verdict!.state} (review ${answered.verdict!.reviewId}); one request yields one verdict, so no second session is launched and the control plane settles the request once it observes that verdict`, answered.agentName, { requestId: requestId!, answered: { state: answered.verdict!.state, reviewId: answered.verdict!.reviewId, at: answered.closedAt ?? answered.verdict!.submittedAt } });
    for (const pending of pendings) if (pending.state === 'pending') await closeReviewSession(root, pending, { run: dependencies.run, now }, { state: 'cancelled', resolution: staleReviewReason(pending, [work])!, force: true });
    const failedAccounts = requestId ? [...new Set(ledger.reviews.filter(entry => entry.requestId === requestId && entry.state === 'failed' && entry.account).map(entry => entry.account!))] : [];
    const serving = requestSessionInHerdr(ledger.reviews, agents, config.reviewers, { key: work.key, sha: binding.sha, requestId });
    if (serving) return pendingRefusal(`Reviewer session ${serving} is already visible in Herdr for ${work.key}${requestId ? ` review request ${requestId}` : ` on ${binding.sha.slice(0, 7)}`}; one review request is answered by one session`, serving, requestId ? { requestId } : undefined);
    const attempt = requestId ? ledger.reviews.filter(entry => entry.requestId === requestId).length + 1 : undefined;
    const agentName = sessionAgentName(profile, { id, requestId, attempt });
    if (agents.some(agent => agent.name === agentName)) return { refusal: new Error(`Reviewer agent ${agentName} is already visible in Herdr`) };
    if (ledger.reviews.some(entry => entry.state === 'pending' && entry.launching && entry.agentName === agentName)) return { refusal: new Error(`Reviewer agent ${agentName} is already being launched for another request`) };
    const requestedAt = now().toISOString();
    const reviewRound = reviewHistory(ledger.reviews, binding, reviewerIdentity, spec.trackEarlierRound ? earlierChangeRequest(work.observation, binding.sha) : null);
    const record: ReviewRecord = reviewRecordSchema.parse({ id, key: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, reviewRound, reviewInputs: { criteria: work.criteria, scenarioRequirements: work.scenarioRequirements, ...(work.goalSeam ? { seam: work.goalSeam } : {}) },
      profile: profile.name, agentName, pane: null, sessionDirectory, requestedAt, tokenExpiresAt: new Date(Date.parse(requestedAt) + 3_600_000).toISOString(), state: 'pending', launching: true,
      ...(requestId ? { requestId, attempt } : {}), mode: 'control-plane', verdictTokenHash, ...spec.recordFlags });
    ledger.reviews.push(record);
    return { record, failedAccounts, replacedSession };
  }).catch(error => {
    if (refusalCode(error) !== 'review-reserved') throw error;
    return pendingRefusal(`A reviewer session for ${work.key} on ${binding.sha.slice(0, 7)} is already reserved by another launch; one review request is answered by one session, so no second one is launched`, String((error as Refusal).details?.agentName ?? 'unknown'));
  });
  if ('refusal' in reservation) throw reservation.refusal;
  const { agentName } = reservation.record;
  const excludeAccounts = [...new Set([...(dependencies.probe?.exclude ?? []), ...reservation.failedAccounts])];
  if (reservation.replacedSession) await (dependencies.probe?.registry ? dependencies.probe.registry.end(reservation.replacedSession, 'replaced by master review: the reviewer session was not live') : endRegistrySessionById(config, reservation.replacedSession, 'replaced by master review: the reviewer session was not live')).catch(() => {});
  const release = () => updateReviewLedger(root, ledger => { ledger.reviews = ledger.reviews.filter(entry => entry.id !== id); }).catch(() => {});

  // GY-5512: until its run starts, the launch reads as a live session under its name (a product review builds and captures its head first).
  try { return await whilePreparing(agentName, profile.kind ?? 'claude', async () => {
    await holdRepeatedLimitAccount(config, work, now().getTime(), { registry: dependencies.probe?.registry }, 'reviewer').catch((error: unknown) => {
      throw new Error(`${work.key}'s last reviewer sessions each ended on one account's limit notice, and the hold that keeps the next launch off it could not be placed: ${errorMessage(error)}`.slice(0, 500), { cause: error });
    });
    const pickAccount = (exclude?: string[]) => selectAccount(config, 'reviewer', profile, { ...dependencies.probe, ...(exclude?.length ? { exclude } : {}), work: work.key, ...(spec.group ? { group: spec.group } : {}) });
    let selected = await pickAccount(excludeAccounts).catch(error => {
      if (!reservation.failedAccounts.length || !(error instanceof NoHealthyAccountError)) throw error;
      return pickAccount();
    });
    // GY-5738: a Pi account with no key for the review's model is skipped before launch, naming why, and the next eligible account is used.
    const keySkips: AccountSkip[] = [];
    for (let refusal = await keyRefusal(selected.account); refusal; refusal = await keyRefusal(selected.account)) {
      const name = selected.account!.name;
      await selected.release?.(refusal);
      keySkips.push({ at: now().toISOString(), role: 'reviewer', profile: profile.name, environment: name, reason: refusal, work: work.key, cause: 'unconfigured' });
      excludeAccounts.push(name);
      // GY-5784: with no account left, the refusal names each key skip's own reason, not "already failed to start".
      selected = await pickAccount(excludeAccounts).catch(error => {
        if (!(error instanceof NoHealthyAccountError)) throw error;
        const skipped = [...keySkips, ...error.skipped.filter(skip => !keySkips.some(key => key.environment === skip.environment))];
        throw Object.assign(new NoHealthyAccountError(`No healthy agent account for reviewer profile ${profile.name}: ${skipped.map(skip => skip.reason).join('; ')}`, skipped), 'roleAtCapacity' in error ? { roleAtCapacity: error.roleAtCapacity } : {});
      });
    }
    if (keySkips.length) {
      selected = { ...selected, skipped: [...keySkips, ...selected.skipped] };
      await recordEnvironmentLog(config, [], keySkips).catch(() => {});
    }
    return await onSelectedSession(selected, `reviewer launch for ${work.key} failed`, async () => {
      const cliRefusal = cliUnreachableRefusal(config, credentialMaskFor(config, {}));
      if (cliRefusal) throw new LauncherUnavailableError(cliRefusal);
      const checkout = await allocateManagedCheckout(root, config, 'review', binding.key, binding.sha, id, dependencies.filesystem);
      await anchorSessionCheckout(root, checkout.directory, dependencies.run);
      const discard = () => removeSessionCheckout(root, dirname(checkout.directory), checkout.directory).catch(() => {});
      const cleanupSession = async () => { await rm(sessionDirectory, { recursive: true, force: true }); await discard(); };
      const couldNotRun = (reason: string, containedStep?: ContainedStepInput) =>
        (dependencies.recordCouldNotRun ?? recordCouldNotRunReview)(config, work, { reviewer: reviewerIdentity, sha: binding.sha, baseSha: binding.baseSha, reason, ...(containedStep ? { containedStep } : {}) }).catch(() => {});
      const reportProductFailure = async (error: unknown) => {
        const failedStep = containedStepOf(error);
        if (product && failedStep) await postContainedStepFailure(config, work, { ...failedStep, step: 'review', sha: binding.sha }).catch(() => {});
      };
      const tokenExpiresAt = new Date(now().getTime() + 3_600_000).toISOString();
      try { await mkdir(sessionDirectory, { recursive: true, mode: 0o700 }); } catch (error) { await discard(); throw error; }
      const changedAssertions = spec.collectChangedAssertions ? await Promise.resolve()
        .then(() => run('git', ['-C', root, 'diff', '--no-color', '--no-ext-diff', binding.baseSha, binding.sha]))
        .then(raw => extractChangedAssertions(String(raw)).slice(0, 200), () => [] as ChangedAssertion[]) : [];
      let registered: { launch: string } | null = null;
      try {
        const earlierPaths = earlierBindingPaths(reservation.record.reviewRound?.earlierFindings);
        await writeReviewBinding(sessionDirectory, { repository: config.repository, key: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, criteriaOnly: true,
          mode: 'control-plane' as const, head: binding.sha, baseTip: binding.baseSha, verdictToken,
          ...(spec.trackEarlierRound && reservation.record.reviewRound?.previousHead ? { previousHead: reservation.record.reviewRound.previousHead, ...(earlierPaths.length ? { earlierPaths } : {}) } : {}),
          ...(changedAssertions.length ? { changedAssertions } : {}) });
        registered = await (dependencies.registerLaunch ?? registerControlPlaneLaunch(config))(work, { reviewer: reviewerIdentity, head: binding.sha, baseTip: binding.baseSha, tokenHash: verdictTokenHash, expiresAt: tokenExpiresAt, ...spec.launchFlags, ...(mainSha ? { mainSha } : {}), ...(changedAssertions.length ? { changedAssertions } : {}) });
      } catch (error) { await cleanupSession(); throw error; }
      const writable = await sessionWritable(root, config, checkout.directory);
      const prepareAccountLaunch = async (account: Parameters<typeof accountLaunch>[1]) => {
        const launch = accountLaunch(profile, account, { writable, headless: true });
        // GY-5464: resolve a Pi auth.json `!` key command on the host into ZAI_API_KEY, as workerSessionLaunch
        // and smokeRegistryAccount already do, so a confined reviewer does not start keyless while the live probe passes.
        const environment = { ...launch.environment, ...(launch.kind === 'pi' && account && 'fleet' in account ? await piLaunchKeyEnvironment({ ...account, home: launch.home }, account.fleet.modelId, launch.environment) : {}) };
        const harness = await prepareSessionHarness(root, config, { role: 'reviewer', kind: launch.kind, profile: profile.name, pr: binding.pr, checkout: checkout.worktree });
        return {
          kind: launch.kind!, account: account?.name ?? null, args: [...launch.args, ...harness.args],
          environment: withVerificationPath(harness.environment, environment), launchEnvironment: environment,
          contract: launch.contract, role: harness.role, plan: launch.plan,
          ...(launch.loginHome ? { loginHome: { ...launch.loginHome, cliPath: config.cliPath } } : {}),
          credentialMask: credentialMaskFor(config, { credentialFile: null, runtimeHomes: runtimeLoginHomes(environment, launch.contract?.homeVariable, launch.kind) }),
        };
      };
      const patchRecord = (patch: (record: ReviewRecord) => void) => updateReviewLedger(root, ledger => { const record = ledger.reviews.find(entry => entry.id === id); if (record) patch(record); });
      const ensureWorktree = () => !existsSync(checkout.worktree) ? run('git', ['-C', root, 'worktree', 'add', '--detach', checkout.worktree, reviewedSha]) : Promise.resolve();
      /** One step of a review checkout's install or build; a failure is recorded as the review's environment failing, never the head's. */
      const runStep = async (worktree: string, labelArgv: string[], command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => {
        const startedAt = Date.now();
        try { await run(command, args, { cwd: worktree, env, timeoutMs }); }
        catch (error) {
          const reason = `${labelArgv.join(' ')} failed in the review checkout of ${binding.sha.slice(0, 12)}: ${failedStepTail(error, Date.now() - startedAt)}`;
          await couldNotRun(reason, { step: 'review', label: labelArgv.join(' '), argv: [command, ...args], cwd: worktree, env, error: reason, sha: binding.sha });
          throw new Error(reason);
        }
      };
      /**
       * A detached checkout's own build — the dependencies shared or installed, then its declared
       * build command — answering the built dashboard's directory (null when it declares no build)
       * and the environment it ran in, which its serve runs in too. The head's serve and its
       * whole-page screenshots (GY-4790) run the same build once.
       */
      const buildDashboard = async (worktree: string, directory: string): Promise<{ dist: string | null; env: ReturnType<typeof runEnvironment> }> => {
        const buildEnv = runEnvironment(process.env, { TMPDIR: join(directory, 'tmp'), XDG_CACHE_HOME: join(directory, 'cache'), npm_config_cache: join(directory, 'npm') });
        await Promise.all([buildEnv.TMPDIR, buildEnv.XDG_CACHE_HOME].map(path => mkdir(path, { recursive: true })));
        if ((await shareDependencies(root, worktree)).skipped.length && lockfiles.some(name => existsSync(join(worktree, name)))) {
          const argv = installArgv(packageManager(worktree)), install = containedInstall(worktree, argv);
          await runStep(worktree, argv, install.command, install.args, npmCiEnvironment(), 600_000);
        }
        const build = await reviewBuildArgv(worktree);
        if (build) await runStep(worktree, build, build[0]!, build.slice(1), buildEnv, 1_200_000);
        return { dist: build ? join(worktree, 'dist') : null, env: buildEnv };
      };
      let built: Promise<{ dist: string | null; env: ReturnType<typeof runEnvironment> }> | null = null;
      const buildHead = () => (built ??= (async () => { await ensureWorktree(); return buildDashboard(checkout.worktree, checkout.directory); })());
      const on = { current: selected }, delivery: RequestDelivery = 'request';
      const activeAccount = () => on.current.account?.name ?? profileAccount(profile.name);
      const accountFields = () => ({ ...(registrySessionOf(on.current) ? { session: registrySessionOf(on.current) } : {}), ...(on.current.account?.name ? { account: on.current.account.name } : {}) });
      let transcript: string | null = null, headlessContext: HeadlessReviewContext | null = null;
      let finishLedger!: (ok: boolean) => void;
      const ledgerWritten = new Promise<boolean>(resolve => { finishLedger = resolve; });
      const settle = (outcome: Awaited<ReturnType<typeof postReview>> | string) => settleHeadlessReview(root, headlessContext!, outcome, { run: dependencies.run, now });
      // GY-5103: a serve on the install's own data carries the snapshot of its database it reads.
      let serving: { url: string; directory: string; close: () => Promise<void>; snapshot?: ReviewSnapshot | null } | null = null, noApp = false;
      // The head's own observation. GY-5103: a head whose pages or their API changed is served on the install's own data — its repository checkout (this checkout) and a snapshot of its database — in place of a preview or the install's app, so the review walks and captures the pages as the owner sees them, never an empty database's.
      const observed = product && work.observation?.candidate.sha === binding.sha ? work.observation : null;
      const realData = !!observed && changesPages(observed.files);
      const preview = !realData && work.preview?.state === 'running' ? work.preview : null;
      let remoteServe: { url: string; prefix: string[]; prepareLocal: () => Promise<{ url: string; directory: string; close: () => Promise<void> }> } | null = null;
      // GY-5517: the heavy-job slot the head's serve holds from its start until it stops.
      let serveSlot: HeldSlot | null = null;
      let leadPlace: ReturnType<typeof reserveLeadSession> | null = null;
      const abortLaunch = async (reason: string) => { leadPlace?.(); await serving?.close(); serveSlot?.release(); await on.current.release?.(reason); await cleanupSession(); };
      let approvals: ReturnType<typeof accountLaunch>['plan']['approvals'];
      try {
        const prepared = await prepareAccountLaunch(selected.account);
        approvals = prepared.plan.approvals;
        await verifySessionSandbox('reviewer', { kind: prepared.kind, args: prepared.args, environment: prepared.launchEnvironment }, checkout.directory, writable, dependencies.sandbox, true, prepared.credentialMask, dependencies.coordinatorRoot);
        // GY-5103: a head that changes the pages is served on the install's own data, which is on this machine, so its
        // review runs here too: a session host could serve the head only on the e2e template's empty database.
        // GY-5447: ask the login home whether the account may be lent before choosing a build machine; if refused, run on the Lead.
        const askLoginHome = dependencies.loginHomeCheck ?? (async (loginHome, ask) => {
          if (ask?.remote) await checkLoginHomeRemote({ ...loginHome, account: ask.account ?? loginHome.account });
        });
        let host: string | null = null, remoteAllowed = false;
        const hostReasons: string[] = [];
        if (realData) hostReasons.push('pages review runs on lead host');
        else {
          const loginHome = prepared.loginHome;
          let lendable = true;
          if (loginHome) {
            try { await askLoginHome(loginHome, { remote: true, account: loginHome.account }); }
            catch (error) {
              if (!isLoginUnavailableError(error)) throw error;
              lendable = false;
            }
          }
          remoteAllowed = lendable && remoteRuntimes.includes(prepared.kind);
          if (lendable) host = await (dependencies.sessionHost ?? (kind => remoteSessionHost(kind, () => liveSessionHosts(root), undefined, undefined, { account: activeAccount() ?? undefined, reasons: hostReasons })))(prepared.kind).catch(() => null);
          else hostReasons.push('login not lent to compute hosts');
        }
        if (host) await ensureWorktree();
        if (product) {
          let installError: string | null = null;
          const tool = dependencies.browserTool ? dependencies.browserTool({ PATH: process.env.PATH })
            : await provisionBrowserTool().catch((error: Error) => { installError = error.message; return null; });
          const refusal = productLaunchRefusal(config, prepared.credentialMask, tool, installError);
          if (refusal) { await couldNotRun(refusal); throw new Error(`The product review of ${binding.key} could not run: ${refusal}`); }
          Object.assign(prepared.environment, { PATH: [dirname(tool!), prepared.environment.PATH ?? process.env.PATH ?? ''].filter(Boolean).join(':'), MAINWORKS_URL: config.url, MAINWORKS_CLI: cli });
          // GY-5103: the head served on the install's own data stands in for the install's app; one that declares no serve command walks it as before.
          const report = preview ? null : await servingReport(root, config.repository, config.baseBranch, args => Promise.resolve(run('git', ['-C', root, ...args])).then(String)).catch(() => null);
          if (!preview && (realData || !report?.serve?.url)) {
            const declared = await headServeDeclaration(root, reviewedSha, dependencies.run);
            if (!declared) noApp = !report?.serve?.url;
            else {
              // GY-5517: the serve takes a heavy-job slot first — this machine's, else a ready build machine's when the review may run there; with none free it waits for the next cycle.
              const slots = setting(slotsDirectoryVariable);
              if (slots) {
                serveSlot = await tryTakeHeavySlot(slots, `product review ${binding.key}`, { project: setting(projectVariable), step: 'product review', host: remoteAllowed });
                if (!serveSlot) throw new ServeTurnTakenError('every heavy-job slot is taken; it serves its head when one frees');
                if (serveSlot.host) { host = serveSlot.host; await ensureWorktree(); }
              }
              // GY-5749, GY-5836: a review the lead host runs (no compute host took it, or it serves the install's own data) takes a place under its cap first, else waits naming each host's refusal.
              if (!host) leadPlace = reserveLeadSession(root, leadSessionsOf(config.run), hostReasons);
              const prepareLocalServe = async () => {
                const { env } = await buildHead();
                // A snapshot that cannot be taken is the review's environment failing, never the head's: could not run, and another reviewer is tried.
                const snapshot = realData ? await recentReviewSnapshot(root, config.repository, run)
                  .catch(async error => { await couldNotRun(`the snapshot of the install's database for ${binding.key}'s review could not be taken: ${errorMessage(error)}`); throw error; }) : null;
                // GY-5333: the snapshot and the repository root ride under MAINWORKS_ beside the former prefix, so a head's serve reads them before and after GY-5025's rename.
                const served = await serveReviewHead({ root, id, worktree: checkout.worktree, serve: declared, refuseTurn: dependencies.refuseServeTurn,
                  env: snapshot ? { ...env, MAINWORKS_E2E_SNAPSHOT: snapshot.directory, MAINWORKS_E2E_REPOSITORY_ROOT: root, [`${legacyPrefix}_E2E_SNAPSHOT`]: snapshot.directory, [`${legacyPrefix}_E2E_REPOSITORY_ROOT`]: root } : env });
                return { ...served, snapshot };
              };
              if (host) {
                const port = String(await freePort()), target = new URL(declared.url.replace('{port}', port));
                target.port = port;
                remoteServe = { url: target.origin, prefix: serveStarter(declared, target.href, port, await reviewBuildArgv(checkout.worktree)), prepareLocal: prepareLocalServe };
              } else serving = await prepareLocalServe();
            }
          }
        }
        if (!host && !leadPlace) leadPlace = reserveLeadSession(root, leadSessionsOf(config.run), hostReasons);
        headlessContext = { id, sha: binding.sha, reviewer: reviewerIdentity, kind: prepared.kind, cliPath: cli,
          GH_CONFIG_DIR: sessionDirectory, MAINWORKS_REVIEW: `${binding.key}@${binding.sha}`, MAINWORKS_URL: config.url,
          ...(serving ? { serve: serving.directory } : {}) };
        if (product) await mkdir(headlessContext.screenshots = host ? join(checkout.worktree, '.mainworks-screenshots') : join(checkout.directory, 'screenshots'), { recursive: true });
        // GY-4790: a change to the dashboard (web/) is judged on whole-page screenshots of every page
        // it touches, before (the base tip's build) and after (the head's), on the realistic seed — or,
        // when the head is served on the install's own data (GY-5103), after only, read from that served head.
        let pageShots: PageShots | null = null;
        const pages = product && observed ? touchedPages(observed.files) : null;
        if (pages) {
          try {
            if (serving?.snapshot) pageShots = await servedPageShotsFor({ run, cwd: root, pages, out: join(headlessContext.screenshots!, 'pages'), url: serving.url, head: binding.sha, snapshotAt: serving.snapshot.takenAt, limitMs: dependencies.pageShotsLimitMs });
            else {
              const after = (await buildHead()).dist;
              const baseTip = observed!.baseTip ?? binding.baseSha;
              const base = await allocateManagedCheckout(root, config, 'review', binding.key, baseTip, id, dependencies.filesystem);
              try {
                await run('git', ['-C', root, 'worktree', 'add', '--detach', base.worktree, baseTip]);
                const before = (await buildDashboard(base.worktree, base.directory)).dist;
                if (!after || !before) throw new Error(`neither the base tip ${baseTip.slice(0, 12)} nor the head ${binding.sha.slice(0, 12)} declares a build command, so the dashboard pages cannot be captured`);
                pageShots = await pageShotsFor({ run, cwd: root, pages, out: join(headlessContext.screenshots!, 'pages'), before, after, baseTip, head: binding.sha, limitMs: dependencies.pageShotsLimitMs });
              } finally { await removeSessionCheckout(root, dirname(base.directory), base.directory, run).catch(() => {}); }
            }
          } catch (error) {
            const reason = `the whole-page screenshots of ${pages.join(', ')} could not be captured: ${errorMessage(error)}`;
            await couldNotRun(reason);
            throw new Error(reason);
          }
        }
        // GY-5107: a change captured on a page, in a goal with an approved reference design, is
        // judged against it. The reference is rendered beside the change's screenshots and compared
        // cell by cell; a change that is clearly not the reference at every width is refused here,
        // the differences named, and no reviewer session is spent on it. A nearer one goes to the
        // reviewer with the picture.
        let reference: ReferenceCheck | null = null;
        if (product && pageShots && work.goal) {
          try { reference = await referenceCheckFor({ config, goal: work.goal, run, cwd: root, sha: reviewedSha, out: join(headlessContext.screenshots!, 'reference'), pages: pageShots }); }
          catch (error) {
            const reason = `the approved reference design of the goal "${work.goal}" could not be read or compared: ${errorMessage(error)}`;
            await couldNotRun(reason);
            throw new Error(reason);
          }
          if (reference && !reference.alike) {
            const reason = referenceRefusal(reference);
            await recordProductVerdict(config, work, { reviewer: reviewerIdentity, sha: binding.sha, baseSha: binding.baseSha, mainSha: mainSha!, verdict: 'changes-requested', reason, screenshots: await referenceScreenshots(reference, pageShots) });
            throw new Error(`The product review of ${work.key} sent it back: ${reason}`);
          }
          if (reference) headlessContext.reference = referenceFindings(reference);
        }
        const memory = await readProjectMemory(root).catch(() => null);
        const maps = await (dependencies.verificationMaps ?? ((r, b) => readVerificationMaps(r, b, dependencies.run)))(root, config.baseBranch).catch(() => []);
        const request = (answer?: string) => reviewPrompt(config, binding, checkout, undefined, reservation.record.reviewInputs!.criteria, reservation.record.reviewRound, work.observation?.candidate.sha === binding.sha ? work.observation.files : null, null, memory, { maps, paths: [...new Set([work.description, ...work.criteria.map(criterion => criterion.text)].flatMap(namedPaths))] }, { head: binding.sha, baseTip: binding.baseSha, ...(postMerge ? { postMerge: { mergeSha: postMerge.mergeSha } } : {}), ...(mainSha ? { mainSha } : {}), ...(changedAssertions.length ? { changedAssertions } : {}), ...(product ? { product: true, trialEvidence: productTrialEvidence(work, binding.sha), ...(preview ? { previewUrl: `${config.url}${preview.path}/` } : {}), ...(serving ? { servedUrl: serving.url, ...(serving.snapshot ? { snapshotAt: serving.snapshot.takenAt } : {}) } : remoteServe ? { servedUrl: remoteServe.url } : {}), ...(noApp ? { noApp: true } : {}), ...(pageShots ? { pageShots } : {}), ...(reference ? { reference } : {}) } : {}), ...(answer ? { answer } : {}), ...(reservation.record.reviewInputs?.seam ? { seam: reservation.record.reviewInputs.seam } : {}) }, reservation.record.reviewInputs?.scenarioRequirements);
        const moveAccount = moveOffLoggedOutAccount(config, profile, work.key, on, dependencies.probe, next => prepareAccountLaunch(next.account));
        const diffAndAnswer = `${await reviewDiff(root, binding.baseSha, binding.sha, dependencies.run)}\n${headlessReviewAnswer(binding.key, product, headlessContext.screenshots)}`;
        const context = headlessContext;
        const startSession = () => startHeadlessSession({ name: agentName, work: binding.key, subject: id, kind: prepared.kind, account: activeAccount(), args: prepared.args, environment: prepared.environment, directory: host ? checkout.worktree : checkout.directory,
          ...(leadPlace ? { bindLeadRun: leadPlace.bindRun } : {}),
          ...(prepared.loginHome ? { loginHome: prepared.loginHome } : {}),
          contract: prepared.contract, coordinatorRoot: dependencies.coordinatorRoot, credentialMask: prepared.credentialMask, role: prepared.role, exec: headless, moveAccount,
          ...(dependencies.headlessStartupMs !== undefined ? { startupMs: dependencies.headlessStartupMs } : {}),
          ...(host ? { remote: { host, cli, leadSessions: leadSessionsOf(config.run), ...(remoteServe ? { prefix: remoteServe.prefix, onLocalFallback: async () => {
            serving = await remoteServe!.prepareLocal();
            headlessContext!.serve = serving.directory;
            await patchRecord(record => { record.serve = serving!.directory; }).catch(() => {});
            return request(diffAndAnswer);
          } } : {}) } } : {}),
          onRun: async runInfo => { headlessContext!.kind = runInfo.kind; await patchRecord(record => { Object.assign(record, { headless: runInfo }, accountFields()); }); },
          holdAccount: notice => recordObservedExhaustion(config, activeAccount(), { at: now().toISOString(), resetsAt: notice.resetsAt, reason: notice.reason, role: 'reviewer', profile: profile.name, work: binding.key }, now().getTime(), { registry: dependencies.probe?.registry, smoke: dependencies.probe?.smoke }),
          prompt: request(diffAndAnswer),
          answer: output => postHeadlessReview(root, headlessContext!, output, dependencies.run),
          settle: async outcome => {
            if (!await ledgerWritten) return;
            await outcome
              .then(settle, async failure => { await reportProductFailure(failure); return settle(errorMessage(failure)); })
              .finally(() => { void (serving?.close() ?? Promise.resolve()).finally(() => serveSlot?.release()); return on.current.release?.(`the headless review of ${work.key} finished`); });
          },
          root, route: 'review', context });
        ({ transcript } = await (dependencies.handoff ? dependencies.handoff(startSession) : startSession()));
        leadPlace?.();
      } catch (error) {
        finishLedger(false);
        await reportProductFailure(error);
        await abortLaunch(`reviewer launch failed: ${String(error)}`.slice(0, 400));
        throw writeFailure(error, `Launching the ${binding.key} reviewer session (${String((error as Error)?.message ?? error).split('\n')[0]})`, checkout.directory);
      }
      let record: ReviewRecord;
      try {
        record = await updateReviewLedger(root, ledger => {
          const index = ledger.reviews.findIndex(entry => entry.id === id);
          const { launching: _launching, ...reserved } = index >= 0 ? ledger.reviews[index] : reservation.record;
          const settled: ReviewRecord = reviewRecordSchema.parse({ ...reserved, pane: null, tokenExpiresAt, delivery, ...accountFields(), checkout: checkout.directory, ...(serving ? { serve: serving.directory } : {}), criteriaOnly: true, ...(registered ? { launch: registered.launch } : {}), acknowledgedAt: reserved.acknowledgedAt ?? now().toISOString() });
          if (index >= 0) ledger.reviews[index] = settled; else ledger.reviews.push(settled);
          return settled;
        });
        finishLedger(true);
      } catch (error) {
        finishLedger(false);
        liveRun(agentName)?.run.cancel('its ledger record could not be written');
        await abortLaunch('the review ledger could not be written');
        throw error;
      }
      return { review: record.id, requestId: record.requestId ?? null, work: binding.key, pr: binding.pr, sha: binding.sha, baseSha: binding.baseSha, policyRevision: binding.policyRevision, profile: profile.name, agentName,
        pane: record.pane, transcript, checkout: checkout.directory, reviewer: reviewerIdentity, tokenExpiresAt, approvals, delivery, mode: 'control-plane' as const, launch: registered?.launch ?? null,
        account: on.current.account ? { environment: on.current.account.name, kind: on.current.account.kind, quota: on.current.health?.quota ?? null, skipped: on.current.skipped } : null,
        recorded: 'the request is recorded; master status reconciles the verdict and closes the session' };
    });
  }); } catch (error) { await release(); throw error; }
}

export interface ControlPlaneLaunchInput { reviewer: string; head: string; baseTip: string; tokenHash: string; expiresAt: string; postMerge: boolean; product?: boolean; mainSha?: string; changedAssertions?: ChangedAssertion[] }
function earlierBindingPaths(findings: readonly string[] | undefined): string[] {
  return [...new Set((findings ?? []).map(finding => findingLocation(finding)?.path).filter((path): path is string => !!path))].slice(0, 10);
}
function registerControlPlaneLaunch(config: Pick<MasterConfig, 'url' | 'credentialFile'>) {
  return async (work: Work, launch: ControlPlaneLaunchInput): Promise<{ launch: string }> => {
    const response = await postWorkRoute(config, work, 'review-launch', `review-launch:${launch.tokenHash}`, launch);
    const result = await response.json().catch(() => ({})) as { launch?: string; error?: string };
    if (!response.ok) throw new Error(`The control plane refused the reviewer launch of ${work.key} (${response.status}): ${result?.error ?? 'no reason given'}`);
    if (typeof result.launch !== 'string') throw new Error(`The control plane registered the reviewer launch of ${work.key} without a launch id`);
    return { launch: result.launch };
  };
}
async function postMergeBinding(root: string, work: Work, postMerge: { mergeSha: string; baseTip?: string }, run: ChildRun = defaultChildRun): Promise<ReviewBinding> {
  if (work.stage !== 'done' || work.delivery?.mergeSha !== postMerge.mergeSha) throw new Error(`${work.key} is not delivered as ${postMerge.mergeSha.slice(0, 12)}; a post-merge review judges the delivered merge commit`);
  if (work.postMergeReview !== 'owed') throw new Error(`${work.key} owes no post-merge review${work.postMergeReview === 'reviewed' ? ': its verdict is recorded' : ''}`);
  let baseTip = postMerge.baseTip;
  if (!baseTip) {
    const parent = String(await run('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `${postMerge.mergeSha}^1`])).trim();
    if (!/^[0-9a-f]{40}$/.test(parent)) throw new Error(`The coordinator checkout does not hold ${postMerge.mergeSha.slice(0, 12)}; a post-merge review reads the merge commit from the shared object store`);
    baseTip = parent;
  }
  const pr = work.candidate?.pr || work.submission?.pr || 1;
  return { key: work.key, pr, sha: postMerge.mergeSha, baseSha: baseTip, policyRevision: work.policyRevision, author: work.candidate?.author ?? submittingPrincipal(work) ?? 'unknown', branch: work.candidate?.branch ?? '' };
}
function submittingPrincipal(work: Work): string | null {
  const epoch = work.submission?.epoch;
  if (epoch === undefined) return null;
  return work.lastAssignment?.epoch === epoch ? work.lastAssignment.owner : work.workspaces.find(entry => entry.epoch === epoch)?.owner ?? null;
}

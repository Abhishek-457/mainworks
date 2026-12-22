// Concern: the control-plane merge executor's cycle step (GY-1524) — reconcile open intents, land every approved head onto main's tip with no trial, and run the reverts beside the cycle.
import { trialStepMedians } from './trial-timings.js';
import { mergeWriterKeptQueue, mergeWriterKeptRefusals, mergeWriterKeptReworks, mergeWriterKeptUnconfirmed, mergeWriterUnconfirmedReplays, type PendingRework, type UnconfirmedRecord, type MergeWriterState } from './merge-writer-state.js';
export { type MergeWriterState } from './merge-writer-state.js';
import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { readFile } from 'node:fs/promises';
import { githubApiUrl, githubCall, isGithubHttps, noteGithubCycle, readGithubRateLimit, type GithubRateLimit, type GithubCallSource } from './github-calls.js';
import type { ChildRun } from '../child-runner.js';
import type { MasterConfig } from '../master/profiles.js';
import type { Work } from '../model.js';
import { isReworkCause, type MergeLedgerState, type MergeRefusalCause } from '../model/merge-ledger.js';
import { mergeWriterTrialGround } from '../model/rework-ground.js';
import { installIdFor } from '../install/types.js';
import { defaultMergeWriterParallel, mergeWriterSettings, trialTimeoutMinutes } from '../master/merge-writer-settings.js';
import { mergeStallMs, mergeStepWaiting } from '../model/merge-ledger.js';
import { mergeSubject, trialMerge } from '../merge-writer/trial.js';
import { trialHiddenPaths } from '../merge-writer/trial-environment.js';
import { itemPreviewStep, type ItemPreviewPorts, type LivePreview } from '../merge-writer/preview.js';
import type { PreviewCaseRun } from '../merge-writer/served-previews.js';
import type { RelandInput } from '../merge-writer/serve-revert.js';
import { heavyJobsDirectory, readHeavyDrain, slotsDirectoryVariable, testMergeLabel, waitStep, withHeavyJob, withTrialHeavyJob, type HeavyDrain } from '../master/verification-slots.js';
import { adoptTrialRun, launchTrialRun, stopTrialRun, trialRunsDirectory, type TrialRunHandle, type TrialRunRequest } from '../merge-writer/trial-run.js';
import { landingBranchFor } from '../model/project-applications.js';
import { loadProjectDelivery } from '../model-boundary/project-applications.js';
import { gateFailedNamingNoTest, gateRecordPath, mainRed, readGateRecord, waitsForGreenMain } from '../batch-gate.js';
import { afterGateRevert, gatePushHold, notePushHeld } from './gate-revert-hold.js';
import { isBaseRepair, isGateRepair, isHotfix, checkProofsOf, criterionProofs, e2eProofsOf, firstParentHolds, keyReusedRefusal, mergeOne, mergeRecordStatus, mergeQueue, previewRecordEvent, proofTestFiles, pushArgs, pushEnvironment, mergeWriterRemote, pushFailureWithStderr, reconcileIntents, runMergeTrial, smokeStepCount, staleLeaseRejection, conflictRefusalHeld, type MergeOutcome, type MergePorts, type MergeRecordEvent } from '../merge-writer/executor.js';
import { baseRevertAttempt, fileOwedRelands, reconcileServeRevert, reworkOwedCulprits, serveRevertAttempt, settleFlights, syncServeRevertLedger, type Flight } from './cycle-merge-reverts.js';
export { answeredBaseFailures, mergeWriterKeptBaseReverts, oweServeRevertRecord, quietedBaseFailures } from './cycle-merge-reverts.js';
import { mainworksVerifiedRef, publishedVersion } from '../release.js';
import { storeAction, type DaemonActionKind, type DaemonState } from './state.js';
import { reworkReasonMax } from './rework.js';
import type { Cycle } from './cycle.js';
import { setting } from '../setting.js';
import { formatAge } from '../model/duration.js';

/** The merge writer's ports (merge-writer/executor.ts). */
export interface MergeWriterReads extends MergePorts {
  ensureTrialImage?(): Promise<void>;
  drain?(): HeavyDrain | null;
  parallel?: number;
  cores?: number;
  revertStartMs?: number;
  revertWatchMs?: number;
  /** GY-3545: records `text` as a note on `item` under `idempotencyKey`. */
  note?(item: Pick<Work, 'id' | 'key'>, text: string, idempotencyKey: string): Promise<unknown>;
  /** GY-4436: current machine load and reachability readings for flake-burst reporting. */
  machines?(): readonly import('../model/flake-burst.js').FlakeBurstMachine[];
  itemPreviews?: ItemPreviewPorts;
  git?: (args: string[], env?: Record<string, string>) => Promise<string>;
  serveRecord?(): Promise<{ commit: string; check: { verified: boolean; case: string | null; step: string | null; reason: string | null } | null } | null>;
  createWork?(input: RelandInput, idempotencyKey: string): Promise<{ key?: string } | null>;
  attest?(work: Work, proof: string, reason: string, idempotencyKey: string): Promise<unknown>;
  /** GY-4732: record a completed batch-gate E2E case run with step evidence and screenshots. */
  recordCaseRun?(id: string, body: unknown, idempotencyKey: string): Promise<unknown>;
  gate?: { root: string; repository: string; environments?: ReturnType<typeof import('../app-environments.js').environmentLifecycle>; previews?(commit: string): Promise<PreviewCaseRun[]>; onboarding?(commit: string): Promise<import('../onboarding-time.js').OnboardingRun>; slots?: string; warmImage?(commit: string): Promise<unknown>; deploy?(commit: string): Promise<import('../deploy-commands.js').DeployAttempt>; deployBranch?(branch: string, commit: string): Promise<import('../deploy-commands.js').BranchDeployRecord | null>; catalogHosts?(commit: string, deadline: number, signal?: AbortSignal): Promise<{ hosts: import('../merge-writer/remote-shards.js').HostReading[]; run(host: string, index: number, cases: readonly string[], signal?: AbortSignal): Promise<import('../merge-writer/e2e-trial.js').TrialE2eCase[]>; close(): Promise<void> }> };
  pushVerified?(commit: string): Promise<void>;
  /** GY-5888: the commit refs/mainworks/verified holds on the remote — read with the push's own remote and credential — or null when the remote holds none. */
  remoteVerifiedRef?(): Promise<string | null>;
  /** GY-5364: fast-forward the base branch (e.g. main) to a batch-gate-verified integration commit. */
  fastForwardBase?(commit: string): Promise<void>;
  pushReleaseTag?(commit: string): Promise<string>;
  githubRateLimit?(): Promise<GithubRateLimit | null>;
  launchTrialRun?(request: TrialRunRequest): TrialRunHandle;
  adoptTrialRun?(ref: { key: string; head: string; mergeSha: string; directory: string }): Promise<TrialRunHandle | null>;
  stopTrialRun?(ref: { directory: string }): void;
}
export const trialImageKey = 'merge-writer:trial-image';
export { mergeRecordKey } from '../merge-writer/executor.js';

type ActionCycle = Pick<Cycle, 'state' | 'now' | 'performed'>;
export const nowIso = (cycle: Pick<Cycle, 'now'>) => new Date(cycle.now()).toISOString();
const output = (error: unknown) => { const failed = error as { stdout?: unknown; stderr?: unknown; message?: string }; return `${typeof failed.stdout === 'string' ? failed.stdout : ''}${typeof failed.stderr === 'string' ? failed.stderr : ''}` || String(failed.message ?? error); };
/** One action the merge writer stores under `key`, its attempts the key's next unless given. */
export const writerAction = (state: DaemonState, key: string, work: string | null, actionState: 'done' | 'failed', detail: string, at: string, attempts = (state.actions[key]?.attempts ?? 0) + 1, kind: DaemonActionKind = 'merge') =>
  storeAction(state, key, { kind, work, principal: null, state: actionState, detail: detail.slice(0, 1900), attempts, epoch: null, cycle: state.cycle, at });
/** Records and appends one merge-writer action to `cycle.performed`. */
export const recordAction = (cycle: ActionCycle, key: string, work: string | null, actionState: 'done' | 'failed', detail: string, attempts?: number, kind?: DaemonActionKind) =>
  cycle.performed.push(writerAction(cycle.state, key, work, actionState, detail, nowIso(cycle), attempts, kind));
/** Owes the rework a refusal of `rework.key`'s head grounds (AC-3), once per head; it is asked for until the server confirms it. */
const oweRework = (writer: MergeWriterState, rework: Omit<PendingRework, 'attempts' | 'lastError'>) => {
  if (!writer.reworks.some(entry => entry.key === rework.key && entry.head === rework.head)) writer.reworks = [...writer.reworks, { ...rework, attempts: 0, lastError: null }].slice(-mergeWriterKeptReworks);
};
/** A refusal the writer settled for `key`'s head, newest in place of any earlier one of it, owing its rework (AC-3) when `owesRework`. */
const keepRefusal = (writer: MergeWriterState, { key, id, head, reason, cause }: Pick<PendingRework, 'key' | 'id' | 'head' | 'reason' | 'cause'>, at: string, owesRework: boolean) => {
  writer.refusals = [...writer.refusals.filter(entry => entry.key !== key || entry.head !== head), { key, head, reason: reason.slice(0, 2000), cause, at }].slice(-mergeWriterKeptRefusals);
  if (owesRework) oweRework(writer, { key, id, head, reason: reason.slice(0, 2000), cause, refusedAt: at });
};

/** What a trial reads of the item it carries (the batch gate's cases, or a revert's none), in this process or detached, and the host it runs on. */
const trialItemInputs = (item: Parameters<MergePorts['trial']>[2], trialHost: string | undefined) =>
  ({ proofs: criterionProofs(item), e2eProofs: e2eProofsOf(item), checkProofs: checkProofsOf(item), reproduce: item.type !== 'chore', ...(trialHost ? { trialHost } : {}), ...(item.sweep ? { sweep: true } : {}) });

/** GY-3290: every trial (merge, batch gate, diagnostic, revert; in process or detached) is one heavy job: it waits for a slot of the host budget every project shares, naming the holders as its step. */
export const heavyTrial = <T>(key: string, onStep: ((step: string) => void) | undefined, signal: AbortSignal | undefined, trial: (host?: string) => Promise<T>, until?: AbortSignal, gate?: boolean) =>
  gate
    ? withHeavyJob(testMergeLabel(key), () => trial(undefined), { onWait: () => onStep?.(waitStep(setting(slotsDirectoryVariable)!)), signal, until, reserved: true, step: 'batch gate' })
    : withTrialHeavyJob(testMergeLabel(key), trial, { onWait: () => onStep?.(waitStep(setting(slotsDirectoryVariable)!)), signal, until, step: 'merge trial' });

/** GY-4070: the loop's cursor, on which these reads count the GitHub API calls they make; `sleep` is how a slowed observation poll waits. */
export interface GithubCallsOptions { state: Pick<DaemonState, 'github'>; sleep?: (ms: number) => Promise<void> }

/**
 * The reads over the coordinator checkout `root` (its object store holds every submitted head, GY-1523). Git writes are the
 * trial ref and the one leased push to `origin`, whose environment is `pushEnvironment` (the deploy key alone); a trial
 * checkout under `base` is the only worktree. Wired in effects.ts; with `github` they count GitHub API calls (GY-4070).
 */
export function mergeWriterReads(config: Pick<MasterConfig, 'baseBranch' | 'run' | 'repository'>, root: string, run: ChildRun,
  options: { base: string; record: MergePorts['record']; hold?: MergePorts['hold']; trial?: typeof runMergeTrial; environment?: NodeJS.ProcessEnv; now?: () => number;
    itemPreviews?: Partial<ItemPreviewPorts>; github?: GithubCallsOptions; githubApi?: string }): MergeWriterReads {
  const git = async (...args: string[]) => String(await run('git', ['-C', root, ...args]));
  const gitAs = async (args: string[], env?: Record<string, string>) => String(await run('git', ['-C', root, ...args], env ? { env: { ...(options.environment ?? process.env), ...env } } : undefined));
  const settings = mergeWriterSettings(config.run, installIdFor(config.repository));
  // GY-2997: the trial's children run the merge's code, so they never read the deploy key the push uses, nor any coordinator credential.
  const hidden = trialHiddenPaths(settings.tokenFile ?? settings.deployKeyFile, options.environment);
  // GY-3220, GY-3269: with a token or the gh login the merge writer alone fetches and pushes over the repository's https URL; origin stays SSH.
  const remote = mergeWriterRemote(config.repository, settings, options.environment);
  const base = config.baseBranch;
  const landing = landingBranchFor(base, loadProjectDelivery({}, root).integrationBranch);
  const hasIntegration = landing !== base;
  const ref = `refs/remotes/origin/${landing}`;
  const tipFor = async (branchRef: string) => {
    const sha = (await git('rev-parse', '--verify', '--quiet', `${branchRef}^{commit}`)).trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`The coordinator checkout holds no ${branchRef} to merge onto`);
    return sha;
  };
  const tip = () => tipFor(ref);
  // GY-4070: a git call spends the GitHub API limit when it carries the token: with a token or the gh login every remote call
  // does; with the deploy key alone a push never does, and a fetch only when origin is GitHub over https (the credential helper's token).
  const tokenRemote = !!(settings.tokenFile || settings.pushAuth);
  let githubHttpsOrigin: Promise<boolean> | undefined;
  const counted = async (source: GithubCallSource, carriesToken: boolean | Promise<boolean>) => {
    if (options.github && await carriesToken) await githubCall(options.github.state.github, source, { sharePercent: config.run.githubCallSharePercent, now: options.now, sleep: options.github.sleep });
  };
  const fetchBranch = async (branch: string) => {
    const branchRef = `refs/remotes/origin/${branch}`;
    // `git remote get-url` names the URL a fetch of origin uses (its insteadOf rewrites applied) and reaches no remote.
    await counted('observation', tokenRemote || (githubHttpsOrigin ??= git('remote', 'get-url', 'origin').then(url => isGithubHttps(url.trim()), () => false)));
    if (tokenRemote) await gitAs(['fetch', '--no-tags', remote, `+refs/heads/${branch}:${branchRef}`], pushEnvironment(settings, options.environment));
    else await git('fetch', '--no-tags', 'origin', branch);
    return tipFor(branchRef);
  };
  // A release publication (the verified ref, a release tag) pushed with the deploy key alone, like every other push.
  const publish = async (refspec: string) => {
    await counted('releasePublish', tokenRemote);
    await run('git', ['-C', root, 'push', remote, refspec], { env: pushEnvironment(settings, options.environment) });
  };
  // The token git sends GitHub: the merge writer's token file, else the gh login's.
  const githubToken = async () => settings.tokenFile
    ? readFile(settings.tokenFile, 'utf8').then(text => text.trim() || null, () => null)
    : Promise.resolve(run('gh', ['auth', 'token'], { timeoutMs: 15_000 })).then(text => text.trim() || null, () => null);
  return {
    baseBranch: landing, parallel: settings.parallel, now: options.now ?? Date.now, record: options.record, drain: () => readHeavyDrain(heavyJobsDirectory()), ...(options.hold ? { hold: options.hold } : {}),
    git: (args, env) => gitAs(args, env),
    fetch: async () => {
      if (!hasIntegration) return fetchBranch(base);
      try { return await fetchBranch(landing); }
      catch (error) {
        if (!/couldn't find remote ref|remote ref .* does not exist/i.test(output(error))) throw error;
        // Bootstrap the integration branch from baseBranch on first use when origin does not hold it yet.
        const baseTip = await fetchBranch(base);
        await counted('other', tokenRemote);
        await run('git', ['-C', root, 'push', `--force-with-lease=refs/heads/${landing}:`, remote, `${baseTip}:refs/heads/${landing}`], { env: pushEnvironment(settings, options.environment) });
        return fetchBranch(landing);
      }
    },
    // The head itself when its first-parent chain holds the tip (main fast-forwards), else the merge commit `Merge GY-N: <title>`.
    merge: async (head, baseTip, item) => {
      const merged = await trialMerge(gitAs, { head, baseTip, ...(item ? { subject: mergeSubject(item) } : {}) });
      if ('conflict' in merged) return merged;
      const changes = (await git('diff', '--name-status', '--no-renames', baseTip, merged.mergeSha)).split('\n').filter(line => line.trim()).map(line => line.trim().split('\t') as [string, string]);
      return { mergeSha: merged.mergeSha, files: changes.map(([, path]) => path), addedOrModified: changes.filter(([status]) => status === 'A' || status === 'M').map(([, path]) => path), added: changes.filter(([status]) => status === 'A').map(([, path]) => path) };
    },
    // Proof files are discovered inside each retried attempt (GY-1832), so a git grep that fails or times out is timed and retried like the trial's other reads.
    // GY-5795: the diagnostics sweep's suite runs on the build-machine slot the sweep already holds (`item.trialHost`), never queuing for another.
    trial: async (mergeSha, files, item, baseTip, onStep, onTiming, heads, share, signal, timeoutMs) => {
      const trialOn = (trialHost?: string) => (options.trial ?? runMergeTrial)({ root, base: options.base, caches: true, mergeSha, changedFiles: files, ...trialItemInputs(item, item.localOnly ? undefined : trialHost), ...(item.localOnly ? { remote: { hosts: [] } } : {}), ...(item.boundOnly ? { boundOnly: true } : {}), proofFiles: [],
      discoverProofFiles: runOptions => proofTestFiles(run, root, mergeSha, criterionProofs(item), runOptions), ...(item.environments ? { e2eOrigins: item.environments } : {}), key: item.key, run, environment: options.environment, hidden, ...(baseTip ? { baseTip } : {}), ...(onStep ? { onStep } : {}), ...(onTiming ? { onTiming } : {}), ...(signal ? { signal } : {}), ...trialShareAllowance(share, timeoutMs) });
      return item.trialHost ? trialOn(item.trialHost) : heavyTrial(item.key, onStep, signal, trialOn);
    },
    // GY-1902: an item citing a case bound to a declared static application is previewed from the coordinator checkout, its record written through the merge-record route.
    itemPreviews: { root, base: options.base, timeoutMs: trialTimeoutMinutes * 60_000, run, hostEnvironment: options.environment, now: options.now,
      delivery: () => loadProjectDelivery(options.environment ?? process.env, root), baseTip: tip, record: (item, preview, site) => options.record(item, previewRecordEvent(preview, site)), ...options.itemPreviews },
    // Only git's own stale-lease wording is a rejection the executor re-reads the tip for; a remote's refusal (a branch rule, a hook) or a transport failure is thrown as it came, with git's stderr in the message (GY-2940).
    push: async (mergeSha, baseTip) => {
      await counted('other', tokenRemote);
      try { await run('git', ['-C', root, ...pushArgs(landing, baseTip, mergeSha, remote)], { env: pushEnvironment(settings, options.environment) }); return 'pushed'; }
      catch (error) { if (staleLeaseRejection(output(error))) return 'rejected'; throw pushFailureWithStderr(error); }
    },
    // GY-3199: the batch gate's own publication, the verified commit at refs/mainworks/verified.
    pushVerified: commit => publish(`${commit}:${mainworksVerifiedRef}`),
    // GY-5888: the verified ref as the remote holds it, read as its push goes: the same remote and credential.
    remoteVerifiedRef: async () => {
      await counted('observation', tokenRemote);
      const listing = await run('git', ['-C', root, 'ls-remote', remote, mainworksVerifiedRef], { env: pushEnvironment(settings, options.environment) });
      return /^([0-9a-f]{40})\s+refs\/mainworks\/verified\s*$/m.exec(listing)?.[1]?.toLowerCase() ?? null;
    },
    ...(hasIntegration ? {
      fastForwardBase: async (commit: string) => {
        const currentBase = await fetchBranch(base);
        if (currentBase === commit.toLowerCase()) return;
        const ancestor = await gitAs(['merge-base', '--is-ancestor', currentBase, commit]).then(() => true, () => false);
        if (!ancestor) throw new Error(`Cannot fast-forward ${base} (${currentBase.slice(0, 12)}) to ${commit.slice(0, 12)}: ${base} is not an ancestor of ${commit.slice(0, 12)}`);
        await publish(`${commit}:refs/heads/${base}`);
        await fetchBranch(base).catch(() => null);
      },
    } : {}),
    pushReleaseTag: async commit => {
      const tag = `v${publishedVersion(commit, new Date(Number((await git('show', '-s', '--format=%ct', commit)).trim()) * 1000))}`;
      await publish(`${commit}:refs/tags/${tag}`);
      return tag;
    },
    // GY-4070: GitHub's remaining limit from its response headers, read with git's token by reads that count their calls; no answer is no reading, never a limit.
    ...(options.github ? { githubRateLimit: async () => { const token = await githubToken(); return token ? readGithubRateLimit(options.githubApi ?? githubApiUrl, token, options.now?.()) : null; } } : {}),
    // The whole first-parent history, not a window of it: an intent older than any bound is still a push (AC-5).
    holds: sha => firstParentHolds(args => git(...args), ref, sha),
    smokeSteps: commit => smokeStepCount(git, commit),
    // GY-3159: the batch gate's trials run detached, so a restart onto a new release leaves them for the next loop to adopt; a substituted trial runs in process.
    ...(options.trial ? {} : {
      launchTrialRun: (request: TrialRunRequest) => launchTrialRun({ runsRoot: trialRunsDirectory(root), spec: { version: 1, ...request, root, base: options.base, hidden, startedAt: new Date((options.now ?? Date.now)()).toISOString() } }),
      adoptTrialRun: (ref: { key: string; head: string; mergeSha: string; directory: string }) => adoptTrialRun(ref),
      stopTrialRun: (ref: { directory: string }) => { void stopTrialRun(ref); },
    }),
  };
}

/** The batch gate's record while its last run failed naming no failing test, else null. */
const gateRedRecord = (reads: MergeWriterReads) => {
  const record = reads.gate ? readGateRecord(gateRecordPath(reads.gate.root)) : null;
  return record?.lastOutcome?.outcome === 'error' && /naming no failing test/i.test(record.lastOutcome.reason ?? '') ? record : null;
};

type TipHold = { red: boolean; held: Set<string>; reason: string; tip?: string };
/** GY-3140, GY-3451, GY-3563, GY-4159: heads held from landing while a standing batch-gate failure holds main's tip. */
async function tipFailureHolds(reads: MergeWriterReads, due: readonly Work[], exempt: (work: Work) => boolean, check: (tip: string) => Promise<string | null> | string | null): Promise<TipHold> {
  const none: TipHold = { red: false, held: new Set<string>(), reason: '' };
  if (!due.length) return none;
  try {
    const tip = (await reads.fetch()).toLowerCase();
    const reason = await check(tip);
    return reason === null ? { ...none, tip } : { red: true, held: new Set(due.filter(work => !exempt(work)).map(work => work.id)), reason, tip };
  } catch { return none; }
}
const gateFailureHolds = (reads: MergeWriterReads, due: readonly Work[]): Promise<TipHold> => {
  const record = due.length ? gateRedRecord(reads) : null;
  if (record) return tipFailureHolds(reads, due, work => isHotfix(work) || isGateRepair(work) || isBaseRepair(work), tip => gateFailedNamingNoTest(record, tip) ? (record.lastOutcome?.reason ?? 'the batch gate failed naming no failing test') : null);
  // GY-5632: stop the line — while main's release check last failed a case (or held), only priority-0 heads land.
  const red = due.length && reads.gate ? mainRed(readGateRecord(gateRecordPath(reads.gate.root))) : null;
  return Promise.resolve(red ? { red: true, held: new Set(due.filter(waitsForGreenMain).map(work => work.id)), reason: `main red (${red})` } : { red: false, held: new Set<string>(), reason: '' });
};

/** A revert running beside the cycle: a serve revert (GY-2990) or a base-failure revert (GY-4779). */
/** GY-4802, GY-5294: how long the merge writer step waits on synchronous reconciliation/landings and item previews before letting them finish beside the cycle. */
export const mergeLandingWaitMs = 10_000;
export const itemPreviewWaitMs = 5_000;
const landingFlights = new WeakMap<DaemonState, Promise<void>>();
const previewFlights = new WeakMap<DaemonState, Promise<void>>();
const flights = new WeakMap<DaemonState, Set<Flight>>();
export const flightsOf = (state: DaemonState) => { let live = flights.get(state); if (!live) flights.set(state, live = new Set()); return live; };
export const flying = (state: DaemonState) => (flights.get(state)?.size ?? 0) > 0 || landingFlights.has(state);
export const revertWaiting = new WeakSet<DaemonState>();
const turns = new WeakMap<DaemonState, { turn: Promise<unknown> }>();

/** GY-3182: serializes fetch, merge and push across concurrent flights so refs are never written at once. */
export function sharedTurns(state: DaemonState, reads: MergeWriterReads, options: { holdForGate?: boolean } = {}): MergeWriterReads {
  let held = turns.get(state);
  if (!held) turns.set(state, held = { turn: Promise.resolve() });
  const serial = <A extends unknown[], T>(call: (...args: A) => Promise<T>) => (...args: A): Promise<T> => {
    const next = held.turn.then(() => call(...args));
    held.turn = next.catch(() => {});
    return next;
  };
  const push = serial(reads.push);
  const waiting: MergeWriterReads['push'] = options.holdForGate === false ? push : async (sha, baseTip) => {
    if (gatePushHold(state)) await afterGateRevert(state, (await reads.git?.(['log', '-1', '--format=%s', sha]).catch(() => ''))?.trim() || sha.slice(0, 12));
    return push(sha, baseTip);
  };
  return { ...reads, fetch: serial(reads.fetch), merge: serial(reads.merge), push: waiting, ...(reads.pushVerified ? { pushVerified: serial(reads.pushVerified) } : {}), ...(reads.fastForwardBase ? { fastForwardBase: serial(reads.fastForwardBase) } : {}) };
}

/** How long an in-flight position's step has run on the cycle's clock; null when it names no moment. */
const stepAge = (position: { startedAt: string; stepStartedAt?: string; step?: string }, now: number): number | null => {
  if (mergeStepWaiting(position.step)) return null;
  const at = Date.parse(position.stepStartedAt ?? position.startedAt);
  return Number.isFinite(at) ? Math.max(0, now - at) : null;
};

const itemPreviews = new WeakMap<DaemonState, Map<string, LivePreview>>();
export const mergeWriterInFlight = (state: DaemonState) => [...flights.get(state) ?? []].some(flight => !flight.settled) || landingFlights.has(state) || previewFlights.has(state);
export const mergeWriterIdle = async (state: DaemonState) => {
  const deadline = Date.now() + 600_000;
  while (mergeWriterInFlight(state)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    const pending = [
      ...[...flights.get(state) ?? []].filter(flight => !flight.settled && flight.done).map(flight => flight.done!),
      ...(landingFlights.get(state) ? [landingFlights.get(state)!] : []),
      ...(previewFlights.get(state) ? [previewFlights.get(state)!] : []),
    ];
    if (pending.length) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(pending), new Promise<void>(resolve => { timer = setTimeout(resolve, remaining); })]).finally(() => clearTimeout(timer));
    } else {
      await new Promise(resolve => setTimeout(resolve, Math.min(5, remaining)));
    }
  }
};
export const mergeWriterActionKey = (key: string, head: string) => `merge-writer:${key}:${head}`;
export const snapshotLedger = (work: readonly Work[]): Record<string, MergeLedgerState> => Object.fromEntries(work.flatMap(item => item.mergeLedger ? [[item.key, item.mergeLedger] as const] : []));

/** The rework a merge refusal grounds: a conflict, or a trial failure an older writer recorded (AC-3, GY-3150, GY-3488). */
export const trialFailureRework = (work: Work, head: string, reason: string, cause: MergeRefusalCause = 'trial-failed') => {
  const lead = cause === 'trial-failed' ? `${work.key}: the merge writer's trial of candidate ${head.slice(0, 12)} failed: ` : `${work.key}: the merge writer could not land candidate ${head.slice(0, 12)}: `, tail = cause === 'conflict'
    ? `. The base moved: run sync ${work.key}, resolve the files above keeping both sides' intent, rerun your bound tests, then complete ${work.key} EPOCH --head NEWSHA.`
    : `. Reproduce with node --import tsx tests/helpers/run-tests.ts FILES (the files named above), fix the cause rather than the test, then complete ${work.key} EPOCH --head NEWSHA.`;
  const room = reworkReasonMax - lead.length - tail.length, marker = '\nlog tail:\n', at = reason.indexOf(marker) + marker.length;
  const fitted = reason.length <= room ? reason : at >= marker.length && at < room ? `${reason.slice(0, at)}${reason.slice(at - room)}` : reason.slice(0, room);
  return { reason: `${lead}${fitted}${tail}`, input: { previousWorkerStopped: true as const, binding: `${head}:${mergeWriterTrialGround}` } };
};

// ---- Record writes that converge (GY-1852) ------------------------------------------------------------

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const replyUnknown = (error: unknown) => { const status = mergeRecordStatus(error); return status === null || status >= 500 || status === 408 || status === 429; };

/** GY-3183, GY-3509: scales default deadline and cores by concurrent trial `share`, preserving explicit deadlines. */
export function trialShareAllowance(share: number | undefined, timeoutMs?: number, cores = availableParallelism()): { timeoutMs: number; cores?: number } {
  const deadline = timeoutMs ?? trialTimeoutMinutes * 60_000;
  return !share || share <= 1 ? { timeoutMs: deadline } : { timeoutMs: timeoutMs ?? deadline * share, cores: Math.max(2, Math.floor(cores / share)) };
}

const mergeWriterFlightBoundMs = (run: { intervalSeconds?: number; mergeWriter?: { parallel?: number } }) =>
  ((run.mergeWriter?.parallel ?? defaultMergeWriterParallel) + 1) * (trialTimeoutMinutes * 60_000 + (run.intervalSeconds ?? 20) * 1000);

const attemptProgressLine = (item: { key: string }, event: MergeRecordEvent): string => {
  const sha = (value: unknown) => typeof value === 'string' && value ? value.slice(0, 12) : null;
  switch (event.kind) {
    case 'intent': return `${item.key}'s head ${sha(event.head)} recorded its merge intent on base tip ${sha(event.baseTip)} as merge ${sha(event.mergeSha)}`;
    case 'trial': return `${item.key}'s merge ${sha(event.mergeSha)} recorded its trial (${event.outcome})`;
    case 'pushed': return `${item.key}'s merge ${sha(event.mergeSha)} was recorded pushed`;
    case 'reconciled': return `${item.key}'s merge ${sha(event.mergeSha)} was reconciled: the base holds it`;
    case 'refused': return `${item.key}'s head ${sha(event.head)} recorded its refusal: ${event.reason.slice(0, 300)}`;
    case 'trial-step': return `${item.key}'s merge trial is now at ${event.step}`;
    default: return `${item.key} recorded a ${(event as { kind: string }).kind} step`;
  }
};

const unconfirmedWaiters = new WeakMap<MergeWriterState, Map<string, Set<() => void>>>();
const hasUnconfirmed = (writer: MergeWriterState, id: string) => (writer.unconfirmed ?? []).some(entry => entry.id === id);
const waitForConfirmed = (writer: MergeWriterState, id: string) => new Promise<void>(resolve => {
  const byItem = unconfirmedWaiters.get(writer) ?? new Map<string, Set<() => void>>();
  unconfirmedWaiters.set(writer, byItem.set(id, (byItem.get(id) ?? new Set()).add(resolve)));
});
const notifyConfirmed = (writer: MergeWriterState) => {
  const byItem = unconfirmedWaiters.get(writer);
  if (!byItem) return;
  for (const [id, set] of byItem) if (!hasUnconfirmed(writer, id)) { byItem.delete(id); for (const resolve of set) resolve(); }
};

/** GY-1852, GY-3981: per-attempt ordered recorder that queues unknown-reply writes for `replayUnconfirmed`. */
function attemptRecorder(writer: MergeWriterState, record: MergePorts['record'], attempt: string, at: () => string): MergePorts['record'] {
  const nextByItem = new Map<string, number>(), inFlightByItem = new Map<string, Set<Promise<unknown>>>();
  return async (item, event) => {
    let active = inFlightByItem.get(item.id);
    if (event.kind !== 'trial-step' && active?.size) await Promise.allSettled([...active]);
    while (hasUnconfirmed(writer, item.id)) await waitForConfirmed(writer, item.id);
    const write = nextByItem.get(item.id) ?? 0;
    nextByItem.set(item.id, write + 1);
    const mergeAttempt = { id: attempt, write };
    writer.progress = { at: at(), what: attemptProgressLine(item, event) };
    if (!active) inFlightByItem.set(item.id, active = new Set());
    const pending = Promise.resolve().then(() => record({ ...item, mergeAttempt }, event)).catch(error => {
      if (!keyReusedRefusal(error) && replyUnknown(error)) {
        writer.unconfirmed = [...writer.unconfirmed ?? [], { key: item.key, id: item.id, attempt, write: mergeAttempt.write, event: { ...event }, sentAt: at(), replays: 0, lastError: errorText(error).slice(0, 2000) }].slice(-mergeWriterKeptUnconfirmed);
      }
      throw error;
    });
    active.add(pending);
    try { return await pending; }
    finally { active.delete(pending); }
  };
}

type RetryCycle = Pick<Cycle, 'state' | 'now' | 'snapshot' | 'performed'>;
export type ServeRevertCycle = Pick<Cycle, 'state' | 'effects' | 'now' | 'snapshot' | 'performed'>;

/** Drains a persisted retry queue: runs `step` per entry, records its action, and returns entries kept for the next cycle. */
export async function drainRetryQueue<T>(
  cycle: RetryCycle,
  entries: readonly T[],
  actionFor: (entry: T) => { key: string; work: string; attempts: number; kind?: DaemonActionKind },
  step: (entry: T, kept: readonly T[], action: (actionState: 'done' | 'failed', detail: string) => void) => Promise<T | void>,
): Promise<T[]> {
  const kept: T[] = [];
  for (const entry of entries) {
    const meta = actionFor(entry);
    const keep = await step(entry, kept, (actionState, detail) => recordAction(cycle, meta.key, meta.work, actionState, detail, meta.attempts, meta.kind));
    if (keep !== undefined) kept.push(keep);
  }
  return kept;
}

/** GY-1852, GY-3981: replays every unconfirmed write with identical input/key; adopts the ledger on refusal or replay exhaustion. */
export async function replayUnconfirmed(cycle: RetryCycle, record: MergePorts['record']): Promise<boolean> {
  const writer = cycle.state.mergeWriter;
  if (!writer.unconfirmed?.length) return false;
  const pendingList = writer.unconfirmed, handled = new Set(pendingList);
  const kept = await drainRetryQueue(
    cycle,
    pendingList,
    pending => ({ key: `merge-writer-replay:${pending.key}:${pending.attempt}:${pending.write}`, work: pending.key, attempts: pending.replays + 1 }),
    async (pending, alreadyKept, action) => {
      if (alreadyKept.some(entry => entry.id === pending.id)) return pending;
      const kind = String(pending.event.kind), item = cycle.snapshot.work.find(entry => entry.id === pending.id);
      const ledger = item?.mergeLedger ? `${item.mergeLedger.state}${item.mergeLedger.mergeSha ? ` ${item.mergeLedger.mergeSha.slice(0, 12)}` : ''}` : 'empty';
      const adopt = (why: string) => action('done', `The ${kind} record of ${pending.key} (attempt ${pending.attempt}, write ${pending.write}) ${why}; it is never sent again: the item's merge ledger (${ledger}) is adopted and the next merge runs under a new attempt id`);
      if (!item) { adopt('names an item the snapshot no longer holds'); return; }
      const head = String(pending.event.head ?? '').toLowerCase(), reason = String(pending.event.reason ?? '');
      const cause = typeof pending.event.cause === 'string' ? pending.event.cause as MergeRefusalCause : undefined;
      const owe = () => { if (kind === 'refused' && isReworkCause(cause)) oweRework(writer, { key: pending.key, id: pending.id, head, reason: reason.slice(0, 2000), ...(cause ? { cause } : {}), refusedAt: nowIso(cycle) }); };
      try {
        await record({ ...item, mergeAttempt: { id: pending.attempt, write: pending.write } }, pending.event as unknown as MergeRecordEvent);
        owe();
        action('done', `Replayed the ${kind} record of ${pending.key} (attempt ${pending.attempt}, write ${pending.write}) with its exact input; the server answered its receipt and the merge proceeds from the ledger`);
      } catch (error) {
        if (item.mergeLedger?.state === 'refused' && item.mergeLedger.head?.toLowerCase() === head && item.mergeLedger.refusal?.reason === reason) owe();
        if (keyReusedRefusal(error)) adopt('was refused as a key reused with different input');
        else if (!replyUnknown(error)) adopt(`was refused: ${errorText(error).slice(0, 500)}`);
        else if (pending.replays + 1 >= mergeWriterUnconfirmedReplays) adopt(`was still unanswered after ${pending.replays + 1} replays: ${errorText(error).slice(0, 500)}`);
        else {
          action('failed', `The ${kind} record of ${pending.key} (attempt ${pending.attempt}, write ${pending.write}) is still unanswered (replay ${pending.replays + 1}); it is replayed with its exact input next cycle and ${pending.key}'s next write waits: ${errorText(error)}`);
          return { ...pending, replays: pending.replays + 1, lastError: errorText(error).slice(0, 2000) };
        }
      }
    },
  );
  const remaining = [...kept, ...(writer.unconfirmed ?? []).filter(entry => !handled.has(entry))].slice(-mergeWriterKeptUnconfirmed);
  if (remaining.length) writer.unconfirmed = remaining; else delete writer.unconfirmed;
  notifyConfirmed(writer);
  return true;
}

/** The action key a pending rework of `key`'s `head` is recorded under. */
export const mergeWriterReworkKey = (key: string, head: string) => `${mergeWriterActionKey(key, head)}:rework`;

/** Re-checks a conflict refusal against main (GY-4016) and applies its rework immediately (GY-4819); returns true once settled, false to fall back to `writer.reworks`. */
async function reworkConflictRefusal(cycle: Pick<Cycle, 'state' | 'effects' | 'now' | 'performed'>, reads: MergeWriterReads, item: Work, head: string, reason: string): Promise<boolean> {
  const writer = cycle.state.mergeWriter;
  if (!cycle.effects.rework || hasUnconfirmed(writer, item.id)) return false;
  const key = mergeWriterReworkKey(item.key, head), attempts = (cycle.state.actions[key]?.attempts ?? 0) + 1;
  try {
    const tip = await reads.fetch(), merged = await reads.merge(head, tip, item);
    if (!('conflict' in merged)) {
      await attemptRecorder(writer, reads.record, randomUUID(), () => nowIso(cycle))(item, { kind: 'refused', head, reason: `${reads.baseBranch} moved to ${tip.slice(0, 12)}, onto which head ${head.slice(0, 12)} merges without conflict, so the head is queued again to land there`, cause: 'stale' });
      recordAction(cycle, key, item.key, 'done', `${item.key} head ${head.slice(0, 12)} now merges cleanly onto ${reads.baseBranch} ${tip.slice(0, 12)}: it lands there instead of returning to a worker`, attempts, 'judgement');
      return true;
    }
  } catch { return false; }
  const rework = trialFailureRework(item, head, reason, 'conflict');
  try {
    await cycle.effects.rework(item, rework.reason, rework.input.binding);
    recordAction(cycle, key, item.key, 'done', `Returned ${item.key} to a worker on the merge writer's refusal of head ${head}`, attempts, 'judgement');
    return true;
  } catch { return false; }
}

/** Requests every owed rework (AC-3) unless already applied; re-checks conflicts against main (GY-4016). */
async function requestPendingReworks(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const { state, effects, snapshot } = cycle, writer = state.mergeWriter;
  for (const item of snapshot.work) {
    const refused = conflictRefusalHeld(item.candidate, item.mergeLedger);
    if (!refused || item.reworkRequested) continue;
    oweRework(writer, { key: item.key, id: item.id, head: item.candidate!.sha.toLowerCase(), reason: refused.reason.slice(0, 2000), cause: refused.cause, refusedAt: nowIso(cycle) });
  }
  if (!writer.reworks.length) return false;
  writer.reworks = await drainRetryQueue(
    cycle,
    writer.reworks,
    pending => ({ key: mergeWriterReworkKey(pending.key, pending.head), work: pending.key, attempts: pending.attempts + 1, kind: 'judgement' }),
    async (pending, _kept, action) => {
      const item = snapshot.work.find(entry => entry.key === pending.key);
      if (!item || item.stage === 'done' || item.reworkRequested || item.candidate?.sha.toLowerCase() !== pending.head) {
        action('done', `The rework the merge writer's refusal of ${pending.key} head ${pending.head} grounds is applied: the snapshot shows the item ${!item || item.stage === 'done' ? 'done' : item.reworkRequested ? 'returned to a worker' : 'on a new head'}`);
        return;
      }
      const retry = (lastError: string): PendingRework => ({ ...pending, attempts: pending.attempts + 1, lastError: lastError.slice(0, 2000) });
      if (!effects.rework) {
        action('failed', `The rework the merge writer's refusal of ${pending.key} head ${pending.head} grounds waits: this loop runs without the master identity, so apply it with mainworks master rework ${pending.key} REASON`);
        return retry('this loop runs without the master identity');
      }
      if (pending.cause === 'conflict') {
        if (hasUnconfirmed(writer, item.id) || landingFlights.has(state)) return pending;
        try {
          const tip = await reads.fetch(), merged = await reads.merge(pending.head, tip, item);
          if (!('conflict' in merged)) {
            await attemptRecorder(writer, reads.record, randomUUID(), () => nowIso(cycle))(item, { kind: 'refused', head: pending.head, reason: `${reads.baseBranch} moved to ${tip.slice(0, 12)}, onto which head ${pending.head.slice(0, 12)} merges without conflict, so the head is queued again to land there`, cause: 'stale' });
            action('done', `${pending.key} head ${pending.head.slice(0, 12)} now merges cleanly onto ${reads.baseBranch} ${tip.slice(0, 12)}: it lands there instead of returning to a worker`);
            return;
          }
        } catch (error) { return retry(errorText(error)); }
      }
      const rework = trialFailureRework(item, pending.head, pending.reason, pending.cause);
      try {
        await effects.rework(item, rework.reason, rework.input.binding);
        action('done', `Returned ${pending.key} to a worker on the merge writer's refusal of head ${pending.head}`);
      } catch (error) {
        action('failed', `The rework the merge writer's refusal of ${pending.key} head ${pending.head} grounds was not applied (attempt ${pending.attempts + 1}); it is applied again next cycle: ${errorText(error)}`);
        return retry(errorText(error));
      }
    },
  );
  return true;
}

/** GY-4070: GitHub's remaining limit, asked at most once a minute; no answer keeps the last reading. */
async function refreshGithubRateLimit(cycle: Pick<Cycle, 'state' | 'now'>, reads: Pick<MergeWriterReads, 'githubRateLimit'>) {
  const calls = cycle.state.github, now = cycle.now();
  if (!reads.githubRateLimit || (calls.limitAskedAt && Date.parse(calls.limitAskedAt) + 60_000 > now)) return;
  calls.limitAskedAt = new Date(now).toISOString();
  const reading = await reads.githubRateLimit().catch(() => null);
  if (reading) calls.rateLimit = reading;
}

/** Records what one landing did: delivered, or refused (a conflict returns the head to its worker at once). */
async function settleLanding(cycle: Cycle, reads: MergeWriterReads, item: Work, outcome: MergeOutcome) {
  const writer = cycle.state.mergeWriter, head = item.candidate!.sha.toLowerCase(), at = nowIso(cycle);
  const action = (actionState: 'done' | 'failed', detail: string) => recordAction(cycle, mergeWriterActionKey(item.key, head), item.key, actionState, detail);
  if (outcome.outcome === 'merged' || outcome.outcome === 'reconciled') {
    writer.lastMergeAt = at;
    action('done', outcome.outcome === 'merged'
      ? `Merged ${item.key} head ${head} as ${outcome.mergeSha} with ${outcome.pushes} push(es); ${reads.baseBranch} observed at ${outcome.observedTip} and the item delivered`
      : `Reconciled ${item.key} head ${head}: ${reads.baseBranch} already held ${outcome.mergeSha} (observed at ${outcome.observedTip}), so it was delivered without a second push`);
    return;
  }
  const reworked = outcome.outcome === 'refused' && outcome.cause === 'conflict' && await reworkConflictRefusal(cycle, reads, item, head, outcome.reason);
  keepRefusal(writer, { key: item.key, id: item.id, head, reason: outcome.reason, cause: outcome.cause }, at, outcome.outcome === 'refused' && !reworked);
  action('failed', outcome.outcome === 'requeued'
    ? `Merge of ${item.key} head ${head} waits: ${outcome.reason}; the head stays queued`
    : `Merge of ${item.key} head ${head} refused: ${outcome.reason}; ${reworked ? 'the item went back to its worker' : 'the rework it grounds is requested'}`);
}

/** Cycle step 6b': settles finished reverts, requests owed reworks, reconciles open intents, then lands every approved head onto main's tip in queue order, with no trial: the batch gate tests main after. */
export async function mergeWriterStep(cycle: Cycle) {
  const { state, effects, now, snapshot } = cycle;
  if (!effects.mergeWriter) return;
  const reads = sharedTurns(state, effects.mergeWriter), writer = state.mergeWriter, at = () => nowIso(cycle);
  noteGithubCycle(state.github);
  await refreshGithubRateLimit(cycle, reads);
  if (reads.itemPreviews && !previewFlights.has(state)) {
    const live = itemPreviews.get(state) ?? new Map<string, LivePreview>();
    itemPreviews.set(state, live);
    const preview = itemPreviewStep(live, snapshot.work, reads.itemPreviews)
      .then(() => {}, error => { console.error(`The item preview step failed: ${errorText(error)}`); })
      .finally(() => { previewFlights.delete(state); });
    previewFlights.set(state, preview);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        preview,
        new Promise<void>(resolve => { timer = setTimeout(resolve, itemPreviewWaitMs); timer.unref?.(); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  await syncServeRevertLedger(state, snapshot, reads);
  writer.refusals = snapshot.work.flatMap(item => item.mergeLedger?.state === 'refused' && item.mergeLedger.head && item.mergeLedger.refusal
    ? [{ key: item.key, head: item.mergeLedger.head, reason: item.mergeLedger.refusal.reason, ...(item.mergeLedger.refusal.cause ? { cause: item.mergeLedger.refusal.cause } : {}), at: item.updatedAt }] : []).slice(-mergeWriterKeptRefusals);
  let changed = false;
  const motionBoundMs = mergeWriterFlightBoundMs(cycle.config?.run ?? {});
  if (writer.motionBoundMs !== motionBoundMs) { writer.motionBoundMs = motionBoundMs; changed = true; }
  // A landing runs no trial, so nothing of a merge is left in flight across cycles.
  if (writer.inFlights || (writer.inFlight && !writer.inFlight.revert)) { delete writer.inFlights; if (!writer.inFlight?.revert) writer.inFlight = null; changed = true; }
  const live = flightsOf(state);
  if (await settleFlights(cycle, reads, live)) changed = true;
  if (await requestPendingReworks(cycle, reads)) changed = true;
  if (await reconcileServeRevert(cycle, reads)) changed = true;
  if (await fileOwedRelands(cycle, reads)) changed = true;
  revertWaiting.delete(state);
  if (await serveRevertAttempt(cycle, reads)) changed = true;
  const unconfirmedBefore = new Set((writer.unconfirmed ?? []).map(entry => entry.key));
  if (await replayUnconfirmed(cycle, reads.record)) changed = true;
  const heldByUnconfirmed = (key: string) => unconfirmedBefore.has(key) || (writer.unconfirmed ?? []).some(entry => entry.key === key);
  const revertHolds = [...live].some(flight => flight.revert || flight.baseFailure) || revertWaiting.has(state) || !!writer.inFlight?.revert;
  const persistUnconfirmed = async (error: unknown) => { if (writer.unconfirmed?.length) await effects.persist(state); throw error; };
  if (!revertHolds && !landingFlights.has(state)) {
    const free = snapshot.work.filter(item => !heldByUnconfirmed(item.key));
    const ledger = snapshotLedger(free);
    const attempts = new Map<string, MergePorts['record']>();
    const record: MergePorts['record'] = (item, event) => { const recorder = attempts.get(item.id) ?? attemptRecorder(writer, reads.record, randomUUID(), at); attempts.set(item.id, recorder); return recorder(item, event); };
    let inCycle = true, timer: NodeJS.Timeout | undefined;
    const sink = () => (inCycle ? cycle : { ...cycle, performed: [] });
    const landing = (async () => {
      let landedChanged = false;
      try {
        const reconciled = await reconcileIntents({ ...reads, record }, free, ledger).catch(persistUnconfirmed);
        for (const entry of reconciled) {
          if (entry.outcome === 'reconciled') writer.lastMergeAt = at();
          const heldItem = entry.outcome === 'held' ? free.find(item => item.key === entry.key) : undefined;
          if (entry.outcome === 'held' && heldItem?.candidate) keepRefusal(writer, { key: heldItem.key, id: heldItem.id, head: heldItem.candidate.sha.toLowerCase(), reason: entry.reason, cause: 'stale' }, at(), false);
          recordAction(sink(), `merge-writer-reconcile:${entry.key}:${entry.mergeSha}`, entry.key, entry.outcome === 'held' ? 'failed' : 'done', entry.outcome === 'held'
            ? `Recovery of ${entry.key} for ${entry.mergeSha} remains held: ${entry.reason}; original intent retained, head excluded from fresh merges`
            : entry.outcome === 'reconciled' ? `Reconciled an open intent of ${entry.key}: ${reads.baseBranch} holds ${entry.mergeSha}, so it is recorded pushed and reconciled and the item delivered without a second push`
            : `Settled an open intent of ${entry.key} for ${entry.mergeSha}: it is refused and the current head queued again`, 1);
          landedChanged = true;
        }
        if (reconciled.every(entry => entry.outcome === 'held')) {
          const held = new Set(reconciled.map(entry => entry.key)), closed = Object.fromEntries(Object.entries(ledger).filter(([key]) => !held.has(key)));
          const queue = mergeQueue(free.filter(item => !held.has(item.key)), closed, now());
          const gateHolding = await gateFailureHolds(reads, queue.due);
          const summary = queue.queue.slice(0, mergeWriterKeptQueue).map(entry =>
            gateHolding.held.has(entry.id) ? { ...entry, waiting: `the batch gate on ${reads.baseBranch}: ${gateHolding.reason}`.slice(0, 500) } : entry);
          if (JSON.stringify(summary) !== JSON.stringify(writer.queue)) { writer.queue = summary; landedChanged = true; }
          const toLand: Work[] = [];
          for (const item of queue.due) {
            if (gateHolding.held.has(item.id)) continue;
            if (gatePushHold(state)) { notePushHeld(state, item.key); continue; }
            toLand.push(item);
          }
          for (const item of toLand) {
            if (gatePushHold(state)) { notePushHeld(state, item.key); continue; }
            let outcome: MergeOutcome;
            try { outcome = await mergeOne({ ...reads, record: attemptRecorder(writer, reads.record, randomUUID(), at) }, item); }
            catch (error) {
              if (writer.unconfirmed?.length) await effects.persist(state);
              const head = item.candidate!.sha.toLowerCase(), refused = mergeRecordStatus(error) === 409 && !keyReusedRefusal(error);
              // GY-4688: merge admission refused this item; the refusal is kept on it and the other due items still land.
              if (refused) { keepRefusal(writer, { key: item.key, id: item.id, head, reason: errorText(error), cause: 'stale' }, at(), false); writer.queue = writer.queue.filter(entry => entry.key !== item.key); }
              recordAction(sink(), mergeWriterActionKey(item.key, head), item.key, 'failed', keyReusedRefusal(error)
                ? `Merge of ${item.key} head ${head} was refused a record key reused with different input; that key is never sent again: the item's merge ledger is adopted and the head is tried again under a new attempt id`
                : refused ? `Merge of ${item.key} head ${head} was refused admission: ${errorText(error)}; dropped from this cycle so other items proceed`
                : `Merge of ${item.key} head ${head} failed before it was recorded, so the head stays queued and is tried again: ${errorText(error)}`);
              landedChanged = true;
              continue;
            }
            await settleLanding(sink(), reads, item, outcome);
            writer.queue = writer.queue.filter(entry => entry.key !== item.key);
            landedChanged = true;
          }
        }
      } catch (error) {
        if (inCycle) throw error;
        cycle.log?.(`[mainworks-master] the background merge landing failed: ${errorText(error)}`);
      } finally {
        try {
          if (landedChanged) {
            if (inCycle) changed = true;
            else await effects.persist(state).catch(() => {});
          }
        } finally { landingFlights.delete(state); }
      }
    })();
    landingFlights.set(state, landing);
    try {
      await Promise.race([
        landing,
        new Promise<void>(resolve => { timer = setTimeout(() => { inCycle = false; resolve(); }, mergeLandingWaitMs); timer.unref?.(); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  // GY-4779: after the landings, so the bisect takes main as it stands.
  if (await baseRevertAttempt(cycle, reads)) changed = true;
  if (await reworkOwedCulprits(cycle)) changed = true;
  const pushHold = gatePushHold(state) ?? undefined;
  if (JSON.stringify(pushHold) !== JSON.stringify(writer.pushHold)) { writer.pushHold = pushHold; changed = true; }
  if (changed) await effects.persist(state);
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const unconfirmedWriteLine = (entry: UnconfirmedRecord, now: number) =>
  `${entry.key}: unconfirmed merge write for ${formatAge(entry.sentAt, now)}: ${oneLine(entry.lastError)}`;
export const unconfirmedWriteAttention = (writer: MergeWriterState | null | undefined, now: number) =>
  (writer?.unconfirmed ?? []).map(entry => ({ subject: entry.key, text: unconfirmedWriteLine(entry, now), next: 'Wait for the next replay or check the control plane if it repeats' }));

export type MergeWriterSummary = {
  trials?: MergeWriterState['trials']; stepMedians?: Record<string, number>;
  queue: MergeWriterState['queue']; inFlight: (MergeWriterState['inFlight'] & { stepMs?: number; stalled?: boolean }) | null; lastMergeAt: string | null;
  untrialledLandings?: number;
  inFlights?: (NonNullable<MergeWriterState['inFlights']>[number] & { stepMs?: number; stalled?: boolean })[];
  refusals: MergeWriterState['refusals']; reworks: MergeWriterState['reworks'];
  progress?: MergeWriterState['progress']; motionBoundMs?: MergeWriterState['motionBoundMs'];
  serveRevert?: MergeWriterState['serveRevert']; unconfirmed?: string[]; pushHold?: MergeWriterState['pushHold'];
  /** GY-4779: the base failures this writer answered, and the failure it is bisecting now. */
  baseRevert?: MergeWriterState['baseRevert'];
};
export const mergeWriterSummary = (writer: MergeWriterState | null | undefined, now?: number): MergeWriterSummary => {
  if (!writer) return { queue: [], inFlight: null, lastMergeAt: null, refusals: [], reworks: [] };
  const timed = <T extends { startedAt: string; stepStartedAt?: string; step?: string }>(entry: T) => {
    const age = now === undefined ? null : stepAge(entry, now);
    return age === null ? entry : { ...entry, stepMs: age, stalled: age >= mergeStallMs };
  };
  const inFlight = writer.inFlight && timed(writer.inFlight);
  return { trials: writer.trials, stepMedians: trialStepMedians(writer.trials ?? []), queue: writer.queue, inFlight, ...(writer.inFlights ? { inFlights: writer.inFlights.map(timed) } : {}), lastMergeAt: writer.lastMergeAt, untrialledLandings: writer.untrialledLandings ?? 0, refusals: writer.refusals, reworks: writer.reworks, progress: writer.progress, motionBoundMs: writer.motionBoundMs, serveRevert: writer.serveRevert, ...(writer.baseRevert ? { baseRevert: writer.baseRevert } : {}), ...(writer.pushHold ? { pushHold: writer.pushHold } : {}), ...(writer.unconfirmed?.length ? { unconfirmed: writer.unconfirmed.map(entry => unconfirmedWriteLine(entry, now ?? Date.now())) } : {}) };
};

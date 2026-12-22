// Concern: the control-plane merge executor (GY-1524) — the queue, one merge's steps against the ledger, the leased deploy-key push and the reconcile of intents a crash left open.
import { dirname, join } from 'node:path';
import type { Work } from '../model.js';
import { evaluate } from '../model-boundary/gates.js';
import { riskOf } from '../model-boundary/risk-class.js';
import { mergeLedgerKinds, type MergeLedgerState, type MergeRefusalCause, type TrialFlaked } from '../model/merge-ledger.js';
import { parseFailedTests } from '../model/base-failure.js';
import { leadingProof } from '../model/flake-ledger.js';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { runTrial, type RunTrialInput, type TrialRun } from './trial.js';
import { TrialCleanupError, type TrialNoVerdict, type TrialNoVerdictOutcome, type TrialPhase, type TrialPhaseDurations, type TrialStepReport } from './trial-log.js';
import { trialScreenshotCasesMax, type TrialE2eCase } from './e2e-trial.js';
import type { ItemPreview, PreviewSiteFile } from '../project-previews.js';

import { mergeServeRevertKind, type MergeServeRevert } from './serve-revert-ledger.js';
import { countByRunner, countProofCases, type RunnerCount } from '../proof-runner.js';

export { countProofCases };
import { assertionsByFile, crashedProcessLine, firstFailingAssertion, proofPassed, supersededIntentReason, testPath, trialFailureReason, unmovedTipReason, unpushedIntentReason } from './failure-reasons.js';
export { assertionsByFile, baseFailureReason, crashedProcessLine, failureIsBase, firstFailingAssertion, openFlakyItem, parseBaseFailureReason, requiredProofFailure, supersededIntentReason, trialFailureReason, unmovedTipReason, unpushedIntentReason } from './failure-reasons.js';

// ---- The queue (model/merge-queue.ts) ------------------------------------------------------------
import { awaitsReviewReason, gate, open } from '../model/merge-queue.js';
import { setting } from '../setting.js';
export { baseFailureHoldMs, isBaseRepair, isGateRepair, isHotfix, mergeQueue, nextToMerge, conflictRefusalHeld } from '../model/merge-queue.js';

/** Whether trial results still belong to this implementation and policy. */
export function mergeCandidateObsolete(current: Work | undefined, selected: Work = current!): string | null {
  if (!current) return `${selected.key} is no longer available`;
  const reason = current.stage === 'done' || current.observation?.merged ? 'already delivered'
    : current.reworkRequested ? 'returned for rework'
    : current.lease || current.epoch !== selected.epoch || current.submission?.epoch !== current.epoch ? 'implementation ownership changed'
    : !current.candidate || !current.submission || current.observation?.source !== 'control-plane' ? 'no submitted control-plane candidate'
    // GY-3151: only the head counts; main moving re-merges a passing head onto the new tip (`mergeOne`).
    : current.candidate.sha.toLowerCase() !== selected.candidate?.sha.toLowerCase() ? 'candidate changed'
    : current.policyRevision !== selected.policyRevision ? 'policy changed' : null;
  return reason ? `${current.key}: ${reason}; obsolete merge stays queued` : null;
}

export type MergeHold = string | { reason: string; cause: MergeRefusalCause };
const normalizeHold = (hold: MergeHold): { reason: string; cause: MergeRefusalCause } =>
  typeof hold === 'string' ? { reason: hold, cause: 'stale' } : hold;

/** Landing requires the current build, review and acceptance gates; a head that lost its approval settles as `ahead-of-review` and lands once approved again. */
export function mergeCandidateHoldCause(current: Work | undefined, selected: Work = current!, all: Work[] = current ? [current] : [], now = new Date()): { reason: string; cause: 'ahead-of-review' | 'stale' } | null {
  const obsolete = mergeCandidateObsolete(current, selected) ?? (!gate(current!, 'build') ? `${current!.key}: build gate no longer passes; obsolete merge stays queued` : null);
  if (obsolete) return { reason: obsolete, cause: 'stale' };
  const gates = evaluate(current!, all, now).gates;
  if (!gate(current!, 'review') || !gates.find(g => g.name === 'review')?.passed) return { reason: awaitsReviewReason(current!.key), cause: 'ahead-of-review' };
  const acceptance = gates.find(g => g.name === 'acceptance');
  return acceptance?.passed ? null : { reason: awaitsReviewReason(current!.key, acceptance?.reasons), cause: 'ahead-of-review' };
}
export function mergeCandidateHold(current: Work | undefined, selected: Work = current!, all: Work[] = current ? [current] : [], now = new Date()): string | null {
  return mergeCandidateHoldCause(current, selected, all, now)?.reason ?? null;
}

// ---- The ledger events the executor records --------------------------------------------------------

type ProofCounts = Record<string, { executed: number; failed: number; reason?: string }>;
/** The trial's verdict with the files it ran and the counts of every proof the item's criteria name. */
export interface MergeTrialRun extends TrialRun {
  files: string[]; proofs: ProofCounts; leftover?: string;
  flaked?: { files: string[]; tests: string[] };
  assertions?: Record<string, string>;
  base?: { tip: string; files: string[]; tests: string[]; cases: string[]; crash?: string; assertion?: string };
  notReproduced?: { proofs: string[]; tip: string; files: string[] };
  passingOnBase?: string[];
  screenshots?: TrialCaseShot[];
}
export interface TrialCaseShot { case: string; before?: string; after?: string }
/** Merge kept browser screenshots (`after` from candidate, `before` from base tip), bounded by `trialScreenshotCasesMax` (GY-3267). */
export function mergeTrialShots(into: readonly TrialCaseShot[], from: readonly TrialE2eCase[], side: 'before' | 'after'): TrialCaseShot[] {
  const merged = new Map(into.map(shot => [shot.case, { ...shot }]));
  for (const entry of from) {
    if (!entry.screenshot) continue;
    const shot = merged.get(entry.case) ?? { case: entry.case };
    merged.set(entry.case, { ...shot, ...(side === 'before' ? { before: entry.screenshot } : { after: entry.screenshot }) });
  }
  return [...merged.values()].filter(shot => shot.before !== undefined || shot.after !== undefined).slice(0, trialScreenshotCasesMax);
}
/** What `POST /api/work/:id/merge-record` takes: one of the ledger steps, with its payload. */
export type MergeRecordEvent =
  | ({ kind: 'serve-revert' } & MergeServeRevert)
  | { kind: 'intent'; head: string; baseTip: string; mergeSha: string; risk: string; at: string }
  | { kind: 'trial'; head: string; baseTip: string; mergeSha: string; outcome: 'verdict'; build: 'pass' | 'fail'; tests: TrialRun['tests']; files: string[]; proofs: ProofCounts; durationMs: number;
    phases?: TrialPhaseDurations; attempts: TrialNoVerdict[]; e2e?: TrialE2eCase[]; screenshots?: TrialCaseShot[]; flaked?: TrialFlaked; batch?: string[]; host?: string; cpu?: string[] }
  | { kind: 'trial'; head: string; baseTip: string; mergeSha: string; outcome: TrialNoVerdictOutcome; phase: TrialPhase; reason: string; phases: TrialPhaseDurations; attempts: TrialNoVerdict[]; durationMs: number; host?: string; cpu?: string[] }
  | { kind: 'pushed'; mergeSha: string; pushedAt: string }
  | { kind: 'reconciled'; mergeSha: string; observedTip: string }
  | { kind: 'refused'; head: string; reason: string; cause: MergeRefusalCause }
  | { kind: 'trial-step'; head: string; step: string; at: string; output?: string; tests?: TrialStepReport['tests'] };
export interface PreviewRecordEvent { kind: 'preview'; preview: ItemPreview; site?: PreviewSiteFile[] }
export const previewRecordEvent = (preview: ItemPreview, site?: PreviewSiteFile[]) => ({ kind: 'preview', preview, ...(site ? { site } : {}) } satisfies PreviewRecordEvent) as unknown as MergeRecordEvent;
const previewEvent = (event: MergeRecordEvent): PreviewRecordEvent | null => (event as { kind: string }).kind === 'preview' ? event as unknown as PreviewRecordEvent : null;
export const mergeRecordKinds = { ...mergeLedgerKinds, 'serve-revert': mergeServeRevertKind, trial: 'merge.trial', 'trial-step': 'merge.trial-step' } as const;
export interface MergeAttempt { id: string; write: number }
/** Idempotency key for a merge-record step across retries (GY-1852, GY-1718). */
export const mergeRecordKey = (work: Pick<Work, 'id'> & { mergeLedger?: Pick<MergeLedgerState, 'events'> | null; mergeAttempt?: MergeAttempt | null }, event: MergeRecordEvent) => {
  const preview = previewEvent(event);
  if (preview) return `preview-record:${work.id}:${preview.preview.id}:${preview.preview.state}`;
  if (event.kind === 'serve-revert') return `merge-record:${work.id}:revert:${event.mergeSha}:${event.serve}:${event.outcome}:${event.reland ?? 'pending'}`;
  if (work.mergeAttempt) return `merge-record:${work.id}:${work.mergeAttempt.id}:${work.mergeAttempt.write}:${event.kind}`;
  if (event.kind === 'pushed' || event.kind === 'reconciled') return `merge-record:${work.id}:${event.kind}:${event.mergeSha}`;
  const attempt = work.mergeLedger?.events ? `#${work.mergeLedger.events}` : '';
  return `merge-record:${work.id}:${event.kind}:${event.head}:${'baseTip' in event ? event.baseTip : 'refused'}${attempt}`;
};
/** Whether a record write failed because the server already holds its key with other input: replaying it can never succeed. */
export const keyReusedRefusal = (error: unknown) => /Idempotency key reused with different input/.test(error instanceof Error ? error.message : String(error));

/** A failed write's HTTP status: the error's own, or the `Mainworks refused PATH (NNN)` its message names; null for a transport failure or a kill. */
export const mergeRecordStatus = (error: unknown) => {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status;
  // GY-3039: the loop's mutation path throws a bare Error carrying only `confirmedRefusal` for a 4xx
  // the control plane judged (cli/master/session.ts), so the numeric status never arrives here. A
  // merge-record refusal is a 409 — the server's answer, adopted at once, never replayed.
  if ((error as { confirmedRefusal?: unknown } | null)?.confirmedRefusal === true) return 409;
  return Number(/\brefused \S+ \((\d{3})\)/.exec(error instanceof Error ? error.message : String(error))?.[1]) || null;
};

// ---- The push --------------------------------------------------------------------------------------

/** The SSH command the push child runs: the deploy key alone, no agent identities, new hosts accepted on first contact. */
export const deployKeySshCommand = (deployKeyFile: string) => `ssh -i ${deployKeyFile} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
/** GY-4429: probe whether a host can list a Git remote with the merge writer's deploy key. The key is piped over stdin into a mode-0600 temp file removed on EXIT, never passed in argv. */
export function probeRemoteWithDeployKey<T>(
  remote: string,
  deployKey: string,
  exec: (program: string, args: string[], options?: { input?: string; timeout?: number }) => Promise<T>,
): Promise<T> {
  const quoted = `'${remote.replaceAll("'", `'\\''`)}'`;
  const ssh = `${deployKeySshCommand("'$k'")} -o BatchMode=yes -o ConnectTimeout=10`;
  return exec(
    'sh',
    ['-c', `umask 077; k=$(mktemp); trap 'rm -f "$k"' EXIT; chmod 600 "$k" && cat > "$k" && GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="${ssh}" git ls-remote --heads ${quoted}`],
    { input: deployKey, timeout: 20_000 },
  );
}
/** The variables the push child inherits, and nothing else (AC-2): what `git` and `ssh` need to find their binaries, the known-hosts file and a locale. An allowlist, not a denylist: a credential
 * under any other name (GIT_ASKPASS, AWS_SECRET_ACCESS_KEY, GH_ENTERPRISE_TOKEN, …) never reaches it. */
export const pushInheritedVariables = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR'] as const;
/** GY-3269 (`--push-auth gh`): git's one credential helper when the merge writer pushes with the operator's gh login. `gh auth token` answers git's password prompt at the moment of the push, so the
 * token is never on disk, in an argument, a URL or a variable — it crosses from gh to git alone, inside the push child. */
const ghTokenCredentialHelper = `!f() { test "$1" = get && printf 'username=x-access-token\npassword=%s\n' "$(gh auth token)"; }; f`;
/** The push child's environment (AC-2): the allowlisted variables above, git's global and system configuration off, no terminal prompt, and the one credential: the deploy key as GIT_SSH_COMMAND, or,
 * with a token, the askpass helper beside it, or, with the gh login, the credential helper above as git's only configuration. */
export function pushEnvironment(credential: string | { deployKeyFile?: string; tokenFile?: string; pushAuth?: 'gh' }, environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const kept = Object.fromEntries(pushInheritedVariables.flatMap(name => typeof environment[name] === 'string' ? [[name, environment[name]!] as const] : []));
  const { deployKeyFile, tokenFile, pushAuth } = typeof credential === 'string' ? { deployKeyFile: credential, tokenFile: undefined, pushAuth: undefined } : credential;
  const base = { ...kept, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  if (pushAuth) return { ...base,
    // gh reads its login from its config directory: the home by default, or wherever the loop's own
    // environment moved it. These are paths, never credentials.
    ...(environment.GH_CONFIG_DIR ? { GH_CONFIG_DIR: environment.GH_CONFIG_DIR } : {}),
    ...(environment.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: environment.XDG_CONFIG_HOME } : {}),
    // Since gh 2.24 the login lives in the system keyring whenever a Secret Service exists, and
    // `gh auth token` reaches it over the session bus: without these two it prints nothing, git
    // sends an empty password, and every fetch and push fails while `gh auth status` in a fuller
    // shell still passes. Socket paths, never credentials.
    ...(environment.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: environment.DBUS_SESSION_BUS_ADDRESS } : {}),
    ...(environment.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: environment.XDG_RUNTIME_DIR } : {}),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: ghTokenCredentialHelper };
  // GY-3220: a token reaches git only through the askpass helper beside it, which reads the file; the token is never in an argument or URL.
  return tokenFile ? { ...base, GIT_ASKPASS: join(dirname(tokenFile), mergeAskpassName), MAINWORKS_MERGE_TOKEN_FILE: tokenFile } : { ...base, GIT_SSH_COMMAND: deployKeySshCommand(deployKeyFile!) };
}
/** The GIT_ASKPASS helper's file name, written beside the token (`writeMergeToken`). */
export const mergeAskpassName = 'merge-writer-askpass';
/** Where the merge writer fetches and pushes: `origin` (SSH, the deploy key) or, with a token or the operator's gh login, the explicit https URL of the repository. MAINWORKS_MERGE_WRITER_GIT_URL
 * replaces that URL for tests. */
export const mergeWriterRemote = (repository: string, credential: { tokenFile?: string; pushAuth?: string } | undefined, environment: NodeJS.ProcessEnv = process.env) =>
  credential?.tokenFile || credential?.pushAuth ? setting('MERGE_WRITER_GIT_URL', environment) || `https://github.com/${repository}.git` : 'origin';
/** `git push origin --force-with-lease=refs/heads/BASE:<baseTip> <mergeSha>:refs/heads/BASE`: the merge commit lands only on the tip it was tested on. */
export const pushArgs = (base: string, baseTip: string, mergeSha: string, remote = 'origin') => ['push', remote, `--force-with-lease=refs/heads/${base}:${baseTip}`, `${mergeSha}:refs/heads/${base}`];
/** Whether a failed push was rejected because the tip moved under its lease: git words exactly that `! [rejected] … (stale info)`. A remote's own refusal (`! [remote rejected] … (protected branch
 * hook declined)`), a non-fast-forward without a lease or a transport failure is no stale lease, and never enters the re-trial path (AC-3). */
export const staleLeaseRejection = (output: string) => /\bstale info\b/i.test(output);

/** GY-2940: a failed push whose message stops at `Command failed: git … push …` gains git's stderr (first 300 chars), so the 'failed before it was recorded' line the loop records and logs names the
 * cause. The error is thrown as it came — same object, its stdout, stderr and status intact — with only the message extended; one that already carries the stderr, or a push with none, is left alone. */
export function pushFailureWithStderr(error: unknown): Error {
  const failed = error as { message?: unknown; stderr?: unknown };
  const stderr = typeof failed.stderr === 'string' ? failed.stderr.trim().slice(0, 300) : '';
  if (error instanceof Error && stderr && typeof failed.message === 'string' && !failed.message.includes(stderr)) error.message = `${failed.message}: ${stderr}`;
  return error instanceof Error ? error : new Error(String(error));
}

/** Whether the base branch's first-parent history holds `sha`, exactly and unbounded (AC-5): trial-merge.ts's walk, which the trial merge shares and trial.ts re-exports. */
export { firstParentHolds } from './trial.js';

// ---- The trial on the merged tree ------------------------------------------------------------------

const proofsOf = (work: Pick<Work, 'criteria'>, pattern: RegExp) =>
  [...new Set(work.criteria.flatMap(criterion => criterion.proofs.filter(proof => pattern.test(proof))))];
export const criterionProofs = (work: Pick<Work, 'criteria'>) => proofsOf(work, /^(unit|integration):/);
export const e2eProofsOf = (work: Pick<Work, 'criteria'>) => proofsOf(work, /^e2e:/);
export const checkProofsOf = (work: Pick<Work, 'criteria'>) => proofsOf(work, /^check:/);
const resolveBaseTip = async (input: Pick<MergeTrialInput, 'baseTip' | 'root' | 'mergeSha'>, git: ChildRun) =>
  input.baseTip ?? String(await git('git', ['-C', input.root, 'rev-parse', `${input.mergeSha}^1`])).trim().toLowerCase();
/** GY-3168: every feature grows the catalog — its head adds or changes a case its criteria name. Bugs, chores and legacy features naming no e2e proof pass. */
export function featureCaseFailure(work: Pick<Work, 'type' | 'criteria'>, addedOrModified: readonly string[]): string | null {
  const proofs = e2eProofsOf(work);
  if (work.type !== 'feature' || !proofs.length || proofs.some(proof => addedOrModified.includes(`e2e/cases/${proof.slice(4)}.json`) || addedOrModified.some(path => path.startsWith(`e2e/cases/${proof.slice(4)}.d/`) && path.endsWith('.json')))) return null;
  return `trial failed: ${proofs.join(', ')}: a feature's head must add or change one of their cases under e2e/cases/`;
}

/** Every test file in the merge commit whose source names one of `proofs`, read from the object store (`git grep` at the commit), so the trial runs the criterion→test bindings whatever the affected
 * selection says. No match is no file, never an error. */
export async function proofTestFiles(run: ChildRun, root: string, mergeSha: string, proofs: readonly string[], options?: { timeoutMs?: number }): Promise<string[]> {
  if (!proofs.length) return [];
  let out: string;
  try { out = String(await run('git', ['-C', root, 'grep', '-l', '-F', ...proofs.flatMap(proof => ['-e', proof]), mergeSha, '--', 'tests/*.test.ts'], options?.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs })); }
  catch (error) {
    // Exit 1 is no match; anything else is a read the trial cannot do without.
    if ((error as { status?: number | null }).status === 1) return [];
    throw error;
  }
  return [...new Set(out.split('\n').map(line => line.trim()).filter(Boolean).map(line => line.slice(line.indexOf(':') + 1)).filter(path => testPath.test(path)))].sort();
}

export interface MergeTrialInput extends RunTrialInput {
  /** The item's `unit:`/`integration:` proof ids, counted per proof from the TAP stream, else the repository's runner (GY-3170). */
  proofs: readonly string[];
  /** GY-2965: the item's `e2e:` proofs, each bound to e2e/cases/NAME.json on the head, which the trial serves and runs. */
  e2eProofs?: readonly string[];
  /** GY-3837: the item's `check:` proofs, each naming a declared preMerge check that the trial runs. */
  checkProofs?: readonly string[];
  /** The test files those proofs' cases live in (`proofTestFiles`), run beside the affected selection. */
  proofFiles: readonly string[];
  /** GY-1834: false skips the rerun of failing files and their run on the base tip; on by default. */
  attribute?: boolean;
  /** GY-2984, GY-3167: the item is a feature or bug: a passing trial runs its proofs on the base tip, and at least one must fail there. */
  reproduce?: boolean;
  /** How to discover more of them, run in each attempt's selection phase until one answers (GY-1832), so a read that fails or times out is that attempt's no-verdict, timed and retried like any host
   * failure. */
  discoverProofFiles?: (options: { timeoutMs?: number }) => Promise<readonly string[]>;
}
const listed = (out: string) => out.split('\n').map(line => line.trim()).filter(line => testPath.test(line));
const childOutput = (error: unknown) => { const failed = error as { stdout?: unknown; stderr?: unknown }; return `${typeof failed.stdout === 'string' ? failed.stdout : ''}${typeof failed.stderr === 'string' ? failed.stderr : ''}`; };

/** The trial (trial.ts `runTrial`) on the merge commit, with the test selection widened to the files carrying the item's proofs and the run reported as TAP, so the verdict counts each proof's
 * executed and failed cases (AC-2): the declared selection gains the proof files it lacks, and every shard's test run, here or on a compute host, gets the TAP reporter on stdout (`reporter`); the
 * proofs are counted over all the shards. */
export async function runMergeTrial(input: MergeTrialInput): Promise<MergeTrialRun> {
  const inner = input.run ?? defaultChildRun;
  let tap = '', files: string[] = [];
  // The trial's shards run beside each other (GY-1832), so their TAP streams are joined: each proof's
  // cases are counted over every shard, as one runner process would count them. A retried trial runs
  // in a fresh checkout, and only the attempt that answered is counted: each attempt starts its TAP
  // and files afresh, even one that stops before its tests run, and a runner child of an earlier attempt adds nothing.
  let epoch = 0, discovered: readonly string[] | null = input.discoverProofFiles ? null : input.proofFiles;
  // GY-3170: a proof the TAP counted nothing for is counted by the repository's own runner, in the same checkout, once per attempt.
  let byRunner: Record<string, RunnerCount> = {};
  const countProofs: RunTrialInput['countProofs'] = async checkout => {
    const uncounted = input.proofs.filter(proof => countProofCases(tap, proof).executed === 0);
    if (uncounted.length) byRunner = await countByRunner({ ...checkout, proofs: uncounted });
  };
  // A discovery that fails is a host failure of the selection (its `cause` set), never a failing selection: the attempt ends with no verdict and is retried.
  const proofFiles = async (options: { timeoutMs?: number } | undefined) => {
    if (discovered || !input.discoverProofFiles) return discovered ?? input.proofFiles;
    try { const found = await input.discoverProofFiles({ timeoutMs: options?.timeoutMs }); return discovered = [...new Set([...input.proofFiles, ...found])]; }
    catch (error) {
      const failed = error as { message?: string; timedOut?: boolean; stdout?: unknown; stderr?: unknown };
      throw Object.assign(new Error(`could not discover the proof test files: ${String(failed.message ?? error)}`), { status: null, signal: null, timedOut: failed.timedOut, stdout: failed.stdout, stderr: failed.stderr, cause: `could not discover the proof test files: ${String(failed.message ?? error).slice(0, 300)}` });
    }
  };
  const capture = async (invoke: () => ReturnType<ChildRun>) => {
    const own = epoch;
    try { const out = String(await invoke()); if (own === epoch) tap += `${out}\n`; return out; }
    catch (error) { if (own === epoch) tap += `${childOutput(error)}\n`; throw error; }
  };
  // GY-3577: every test shard, on this machine or a compute host, reports TAP on stdout, which `runTrial` still reads its failing files from.
  const reporter = { args: ['--test-reporter=tap', '--test-reporter-destination=stdout'], output: (out: string) => { tap += `${out}\n`; } };
  // GY-2960: a repository check's npm test/typecheck output is the TAP the base-failure attribution reads for cases.
  // GY-5550: a test:* script's too (the browser suite's), so each failing spec keeps its own error.
  const run: ChildRun = async (command, args, options) => command === 'npm' && (args[0] === 'test' || (args[0] === 'run' && (args[1] === 'test' || args[1]?.startsWith('test:') || args[1] === 'typecheck')))
    ? capture(() => inner(command, args, options)) : inner(command, args, options);
  const selectFiles = async (selected: string[], timeoutMs: number) => (files = [...new Set([...selected, ...await proofFiles({ timeoutMs })])]);
  const counted = (): ProofCounts => Object.fromEntries(input.proofs.map(proof => {
    const runner = byRunner[proof], { executed, failed } = runner ?? countProofCases(tap, proof);
    return [proof, { executed, failed, ...(runner?.reason ? { reason: runner.reason } : {}) }];
  }));
  let verdict: TrialRun, leftover: string | undefined;
  const onAttempt = (index: number) => { epoch++; tap = ''; byRunner = {}; files = []; input.onAttempt?.(index); };
  try { verdict = await runTrial({ ...input, run, reporter, selectFiles, onAttempt, countProofs }); }
  catch (error) {
    // A checkout that would not go is reported beside the verdict it reached, not in place of it.
    if (error instanceof TrialCleanupError && error.verdict) { verdict = error.verdict; leftover = error.message; }
    else throw error;
  }
  // The bound E2E cases' counts ride the same proofs map the acceptance gate reads (GY-2965).
  const e2eCounts = Object.fromEntries((verdict.e2e ?? []).map(entry => [entry.proof, { executed: entry.executed, failed: entry.failed }]));
  // GY-3837: declared preMerge check proofs ride the same proofs map.
  const checkCounts = checkProofCounts(input.checkProofs, verdict.checks);
  // GY-3267: the candidate run's kept screenshots are the after side; the base run adds the before.
  const shots = mergeTrialShots([], verdict.e2e ?? [], 'after');
  const assertions = verdict.tests.failed.length ? assertionsByFile(tap, verdict.tests.failed) : {};
  const first: MergeTrialRun = { ...verdict, files, proofs: { ...counted(), ...e2eCounts, ...checkCounts }, ...(Object.keys(assertions).length ? { assertions } : {}), ...(leftover ? { leftover } : {}), ...(shots.length ? { screenshots: shots } : {}) };
  // A rerun's attempts start their TAP afresh like the trial's, so each run reads only its own answering attempt.
  const rerunAttempt = () => { epoch++; tap = ''; byRunner = {}; };
  // A rerun of failing test files (or a run on the base tip) re-runs no E2E case: the head's bound cases were judged by the first attempt, whose counts stand.
  const rerunInput = { ...input, e2eProofs: [] as const };
  // Only the run on the base tip reads counts: attribution reads failing files, so it spends no runner's time.
  const retest = async (sha: string, failing: string[], e2eProofs: readonly string[] = [], counting?: 'count', e2eFrom?: string, candidateProofFiles?: readonly string[]) => {
    // GY-4417: a failing browser check stops the trial before the test check, so its rerun keeps the head's changed files and selects that check's tests.
    const changedFiles = failing.some(file => file.startsWith('browser-tests/')) ? [...new Set([...input.changedFiles, ...failing])] : failing;
    try { const rerun = await runTrial({ ...rerunInput, rerun: true, ...(counting ? { boundOnly: input.proofs.length ? 'tests' as const : true } : {}), files: failing, selectFiles, e2eProofs, ...(e2eFrom ? { e2eFrom, candidateProofFiles } : {}), mergeSha: sha, changedFiles, run, reporter, onAttempt: rerunAttempt, ...(counting ? { countProofs } : {}) }); return { run: rerun, tap, proofs: counted(), files: [...files] }; }
    catch (error) { return error instanceof TrialCleanupError && error.verdict ? { run: error.verdict, tap, proofs: counted() } : null; }
  };
  const ownProofFiles = discovered ?? input.proofFiles;
  // The proof files the selection discovered are held like those the input named.
  const attributed = input.attribute === false ? first : await attributeFailures(first, tap, { ...rerunInput, selectFiles, proofFiles: ownProofFiles }, inner, retest);
  if (!input.reproduce || !(input.proofs.length || input.e2eProofs?.length || input.checkProofs?.length) || attributed.build !== 'pass' || attributed.tests.failed.length || trialFailureReason({ run: attributed })) return attributed;
  // GY-3423: the refusal names the proof's files; a repository check selects no files, so they are discovered here.
  const named = ownProofFiles.length ? ownProofFiles : await proofFiles(undefined).catch(() => ownProofFiles);
  return reproduceOnBase(attributed, input, ownProofFiles, named, inner, retest);
}

/** Run a feature/bug item's proofs on the base tip; if every proof passes there, mark `notReproduced` (GY-2984, GY-3167, GY-3982). */
async function reproduceOnBase(run: MergeTrialRun, input: MergeTrialInput, proofFiles: readonly string[], named: readonly string[], git: ChildRun,
  retest: (sha: string, files: string[], e2eProofs: readonly string[], counting: 'count', e2eFrom: string, candidateProofFiles: readonly string[]) => Promise<{ run: TrialRun; proofs: ProofCounts } | null>): Promise<MergeTrialRun> {
  const e2eProofs = input.e2eProofs ?? [], caseOf = (proof: string) => `e2e/cases/${proof.slice(4)}.json`;
  let tip: string, files: string[], baseCases: string[];
  try {
    tip = await resolveBaseTip(input, git);
    const onTip = async (paths: readonly string[]) => paths.length ? String(await git('git', ['-C', input.root, 'ls-tree', '--name-only', tip, '--', ...paths])) : '';
    files = listed(await onTip(proofFiles));
    baseCases = (await onTip(e2eProofs.map(caseOf))).split('\n').map(line => line.trim());
  } catch { return run; }
  if (proofFiles.length && !files.length) return run;
  const onBase = await retest(tip, files, e2eProofs, 'count', input.mergeSha, files.length ? files : named).catch(() => null);
  if (!onBase || onBase.run.build !== 'pass') return run;
  const proofs = [...input.proofs, ...e2eProofs, ...input.checkProofs ?? []];
  const passingOnBase = proofs.filter(proof => proof.startsWith('e2e:') ? baseCases.includes(caseOf(proof)) && proofPassed(onBase.run.e2e?.find(entry => entry.proof === proof))
    : proof.startsWith('check:') ? onBase.run.checks?.[proof.slice('check:'.length)] === 'pass' : proofPassed(onBase.proofs[proof]));
  const shots = mergeTrialShots(run.screenshots ?? [], onBase.run.e2e ?? [], 'before');
  const withBefore = shots.length ? { ...run, screenshots: shots } : run;
  return passingOnBase.length === proofs.length ? { ...withBefore, notReproduced: { proofs, tip, files: [...(files.length ? files : named), ...e2eProofs.map(caseOf)] } } : { ...withBefore, passingOnBase };
}

/** Process-local LRU cache of usable base-tip check results for the live tip (GY-2960). */
type BaseTipCheckEntry = { failed: string[]; cases: string[]; crash?: string; assertion?: string };
export const baseTipCheckCacheLimit = 8;
const baseTipCheckCache = new Map<string, BaseTipCheckEntry>();
export const clearBaseTipCheckCache = () => baseTipCheckCache.clear();
function rememberBaseTipCheck(tip: string, key: string, entry: BaseTipCheckEntry) {
  for (const existing of [...baseTipCheckCache.keys()]) if (!existing.startsWith(`${tip}:`)) baseTipCheckCache.delete(existing);
  baseTipCheckCache.delete(key);
  baseTipCheckCache.set(key, entry);
  while (baseTipCheckCache.size > baseTipCheckCacheLimit) baseTipCheckCache.delete(baseTipCheckCache.keys().next().value!);
}
// GY-4417: browser specs are rerun too: a Chromium crash ("Target crashed" / "Page crashed") fails every spec
// of the suite at once, and without a rerun it sent unrelated heads back.
const checkProofCounts = (checkProofs: readonly string[] | undefined, checks: TrialRun['checks']): ProofCounts => Object.fromEntries((checkProofs ?? []).map(proof => {
  const name = proof.slice('check:'.length), status = checks?.[name];
  return [proof, status === 'pass' ? { executed: 1, failed: 0 } : status === 'fail' ? { executed: 1, failed: 1 } : { executed: 0, failed: 0, reason: `the trial did not run preMerge check ${name}` }];
}));
const testFile = /^(?:tests\/[\w./-]+\.test|browser-tests\/[\w./-]+\.spec)\.[cm]?[jt]s$/;

/** Attribute failing test files via rerun (flakes) and base-tip check (base failures), keeping item proof failures held (GY-1834, GY-2960). */
export async function attributeFailures(first: MergeTrialRun, firstTap: string, input: MergeTrialInput, git: ChildRun,
  retest: (sha: string, files: string[]) => Promise<{ run: TrialRun; tap: string; proofs?: ProofCounts; files?: string[] } | null>): Promise<MergeTrialRun> {
  const failed = first.tests.failed.filter(file => testFile.test(file));
  if (first.build !== 'pass' || !failed.length || failed.length !== first.tests.failed.length) return first;
  const own = (test: string) => { const proof = leadingProof(test); return !!proof && input.proofs.includes(proof); };
  const casesOf = (tap: string, fallback = '') => parseFailedTests(tap || fallback).filter(name => !testFile.test(name));
  const named = casesOf(firstTap, first.logTail);
  const fileOf = caseFiles(firstTap, failed), ownFiles = named.filter(own).map(test => fileOf.get(test));
  const held = !named.length || ownFiles.includes(undefined) ? failed.filter(file => input.proofFiles.includes(file))
    : failed.filter(file => ownFiles.includes(file));
  if ((held.length === failed.length || named.some(own)) && !named.some(test => !own(test))) return first;
  const rerun = await retest(input.mergeSha, failed).catch(() => null);
  if (!rerun || rerun.run.build !== 'pass') return first;
  const again = new Set(casesOf(rerun.tap, rerun.run.logTail));
  const ownAgain = [...again].some(own);
  const still = [
    ...failed.filter(file => !held.includes(file) && rerun.run.tests.failed.includes(file)),
    ...rerun.run.tests.failed.filter(file => !failed.includes(file) && !held.includes(file)),
  ];
  const flakedFiles = failed.filter(file => !held.includes(file) && !still.includes(file));
  const flakedTests = named.filter(test => !again.has(test) && !own(test));
  let result: MergeTrialRun = { ...first, tests: { ...first.tests, failed: [...held, ...still], passed: first.tests.passed + flakedFiles.length } };
  if (!held.length && still.length && (still.some(file => !failed.includes(file)) || flakedFiles.length)) {
    const caseName = rerun.run.failingCase ?? [...again][0], { failingCase: _case, timedOut: _timed, ...rest } = result;
    result = { ...rest, logTail: rerun.run.logTail, ...(caseName ? { failingCase: caseName } : {}), ...(rerun.run.timedOut ? { timedOut: true } : {}) };
  }
  if (flakedFiles.length || flakedTests.length) {
    result.flaked = { files: flakedFiles, tests: flakedTests };
    if (!still.length && !held.length) {
      // GY-4417: a failed browser check stopped the first run before later checks, so the passing rerun's checks,
      // files and the proofs it ran stand beside the first run's (its E2E counts, which no rerun repeats).
      const checks = { ...first.checks, ...rerun.run.checks };
      const ran = Object.fromEntries(Object.entries(rerun.proofs ?? {}).filter(([, count]) => count.executed > 0));
      const cases = rerun.run.cases?.length ? [...(first.cases ?? []), ...rerun.run.cases.filter(entry => !(first.cases ?? []).some(seen => seen.case === entry.case))] : first.cases;
      result = { ...result, runnerExit: rerun.run.runnerExit ?? 0, files: [...new Set([...first.files, ...rerun.files ?? []])],
        proofs: { ...first.proofs, ...ran, ...checkProofCounts(input.checkProofs, checks) }, ...(Object.keys(checks).length ? { checks } : {}), ...(cases?.length ? { cases } : {}) };
    }
  }
  // A base failure is matched by failing case; a rerun naming none (a browser suite's) has nothing to match on the base.
  if (!still.length || held.length || ownAgain || !again.size) return result;
  const tip = await resolveBaseTip(input, git).catch(() => null);
  if (!tip || !/^[0-9a-f]{40}$/.test(tip)) return result;
  const cacheKey = `${tip}:${still.slice().sort().join(',')}`;
  let onBase = baseTipCheckCache.get(cacheKey);
  if (onBase === undefined) {
    const attempted = await retest(tip, still).catch(() => null);
    if (!attempted || attempted.run.build !== 'pass') return result;
    const crash = crashedProcessLine(attempted.run.logTail) ?? crashedProcessLine(attempted.tap);
    const assertion = firstFailingAssertion(attempted.tap);
    onBase = { failed: attempted.run.tests.failed, cases: casesOf(attempted.tap, attempted.run.logTail), ...(crash ? { crash } : {}), ...(assertion ? { assertion } : {}) };
    rememberBaseTipCheck(tip, cacheKey, onBase);
  }
  const files = still.filter(file => onBase.failed.includes(file)), { failed: _failed, cases: baseCases, ...detail } = onBase;
  const cases = [...again], onBaseTests = baseCases.filter(test => !own(test));
  if (!files.length || !cases.length || !cases.every(test => onBaseTests.includes(test))) return result;
  return { ...result, base: { tip, files, tests: onBaseTests, cases, ...detail } };
}

/** The test file each failing case of `tap` ran in, of `files`: the case follows its file's `# Subtest:` opener, at any indent, until the next file's. A case named in two files maps to neither. */
function caseFiles(tap: string, files: readonly string[]): Map<string, string | undefined> {
  const map = new Map<string, string | undefined>();
  let file: string | undefined;
  for (const line of tap.split('\n')) {
    const opener = /^\s*# Subtest: (.+?)\s*$/.exec(line)?.[1];
    if (opener !== undefined) { const match = files.find(path => opener === path || opener.endsWith(`/${path}`)); if (match) file = match; continue; }
    const name = /^\s*not ok \d+ - (.+?)(\s+#\s+(?:TODO|SKIP)\b.*)?$/i.exec(line);
    if (!name || name[2] || !file) continue;
    const test = name[1].trim();
    map.set(test, map.has(test) && map.get(test) !== file ? undefined : file);
  }
  return map;
}

// ---- One merge, step by step against the ledger ------------------------------------------------------

/** The merge of one head onto one tip: the commit to land (the head itself when it fast-forwards the tip, else its merge commit), the files it changes against the tip and which of them it adds or modifies, or the conflicting paths. */
type MergeOutcomeOfTrial = { mergeSha: string; files: string[]; addedOrModified?: string[]; /** GY-3759: the files absent at the tip that the merge adds. */ added?: string[] } | { conflict: string[] };
/** Everything `mergeOne` and `reconcileIntents` touch outside the process: git in the coordinator checkout, the deploy-key push, and the coordinator's ledger. */
export interface MergePorts {
  baseBranch: string;
  now(): number;
  /** Fetches the base branch into the checkout (the head is already in its object store, GY-1523); answers the base tip. */
  fetch(): Promise<string>;
  /** The merge of `head` onto `baseTip` in the object store (trial-merge.ts `trialMerge`): a commit, or the conflict; `item` names the merge commit's subject. */
  merge(head: string, baseTip: string, item?: { key: string; title?: string | null }): Promise<MergeOutcomeOfTrial>;
  /** The build and tests on `mergeSha` (`runMergeTrial`), `files` being what the merge changes against `baseTip`: the batch gate's and the reverts' trials, never a head's own before it lands. `share` is how
   * many trials run at once: each takes that share of the host's cores. Aborting `signal` stops the trial's children (GY-3099). `timeoutMs` bounds the whole trial; absent, `trialTimeoutMinutes`. */
  trial(mergeSha: string, files: readonly string[], item: Pick<Work, 'key' | 'criteria'> & { type?: Work['type']; /** GY-3296: case id → URL of the named app environment the batch gate provisioned for it. */ environments?: Record<string, string>; /** GY-4880: keep a shardedCatalog local lane on this machine instead of sending it back to a build machine; GY-5449: over this machine's core count, its cases with no local-only reason go to the ready build machines. */ localOnly?: boolean; /** GY-5101: a diagnostics rerun keeps its own detached lane so it never adopts the first run's finished verdict. */ rerun?: boolean; /** GY-5144: an e2e-only gate trial runs no repository test selection or test checks beside its cases. */ boundOnly?: boolean; /** GY-5795: the build machine the diagnostics sweep holds a slot on, where its suite runs whole. */ trialHost?: string; /** GY-5752: why this trial selected its cases, written beside each case in its result.json. */ reason?: string; /** GY-5810: a post-verify sweep: its containers queue with the merge trials, never in the release check's half. */ sweep?: boolean }, baseTip?: string, onStep?: (step: string, report?: TrialStepReport) => void, onTiming?: (step: string, durationMs: number) => void, heads?: { key: string; head: string }[], share?: number, signal?: AbortSignal, timeoutMs?: number): Promise<MergeTrialRun>;
  /** The leased push of `mergeSha` onto `baseTip`; `rejected` when the remote reported a stale lease (`staleLeaseRejection`), any other failure thrown. */
  push(mergeSha: string, baseTip: string): Promise<'pushed' | 'rejected'>;
  /** Whether the base branch's first-parent history holds `sha`, as last fetched. */
  holds(sha: string): Promise<boolean>;
  /** The smoke case's step count at `commit` (`smokeStepCount`), null without one. */
  smokeSteps?(commit: string): Promise<number | null>;
  /** Fresh authoritative candidate/policy/rework/ownership check at landing: the build, review and acceptance gates as the control plane serves them now. */
  hold?(item: Work): Promise<MergeHold | null>;
  /** Records one step on the coordinator (`POST /api/work/:id/merge-record`), idempotent under `mergeRecordKey`, under the attempt `item` names (GY-1852). */
  record(item: Pick<Work, 'id' | 'key'> & { mergeAttempt?: MergeAttempt | null }, event: MergeRecordEvent): Promise<unknown>;
}
export type MergeOutcome =
  | { outcome: 'merged'; mergeSha: string; baseTip: string; observedTip: string; pushes: number }
  | { outcome: 'refused'; reason: string; cause: MergeRefusalCause; conflict: string[] }
  | { outcome: 'requeued'; reason: string; cause: MergeRefusalCause; pushes: number }
  | { outcome: 'reconciled'; mergeSha: string; observedTip: string };

const timestamp = (ports: Pick<MergePorts, 'now'>) => new Date(ports.now()).toISOString();
const recordIntent = (ports: MergePorts, item: Work, head: string, baseTip: string, mergeSha: string) =>
  ports.record(item, { kind: 'intent', head, baseTip, mergeSha, risk: riskOf(item).risk, at: timestamp(ports) });

/** Records the refusal of `head`: with `pushes` the head is requeued, else refused with its conflict. */
async function refuse(ports: MergePorts, item: Work, head: string, reason: string, cause: MergeRefusalCause, pushes?: number, conflict: string[] = []): Promise<MergeOutcome> {
  await ports.record(item, { kind: 'refused', head, reason, cause });
  return pushes === undefined ? { outcome: 'refused', reason, cause, conflict } : { outcome: 'requeued', reason, cause, pushes };
}
const refuseConflict = (ports: MergePorts, item: Work, head: string, conflict: string[]) => refuse(ports, item, head, trialFailureReason({ conflict })!, 'conflict', undefined, conflict);

/** Records `mergeSha` pushed (unless `recordPush` is false) and reconciled on `observedTip`, else on the tip fetched after; answers that tip. */
async function recordLanded(ports: MergePorts, item: Work, mergeSha: string, recordPush: boolean, observedTip?: string): Promise<string> {
  if (recordPush) await ports.record(item, { kind: 'pushed', mergeSha, pushedAt: timestamp(ports) });
  const tip = observedTip ?? await ports.fetch();
  await ports.record(item, { kind: 'reconciled', mergeSha, observedTip: tip });
  return tip;
}

/** GY-4784: the smoke case's cap, smoke.json's steps and its smoke.d/ step files' together. */
export const smokeStepCap = 25;
/** The smoke case's step count at `commit`, read through git: smoke.json's steps plus each smoke.d/ file's (one step, an array, or none for a pin file, GY-5013); null when the commit has no readable smoke case. */
export async function smokeStepCount(git: (...args: string[]) => Promise<string>, commit: string): Promise<number | null> {
  try {
    const names = (await git('ls-tree', '--name-only', `${commit}:e2e/cases/smoke.d`).catch(() => '')).split('\n').filter(name => name.endsWith('.json'));
    let count = (JSON.parse(await git('show', `${commit}:e2e/cases/smoke.json`)).steps as unknown[]).length;
    for (const name of names) { const steps = JSON.parse(await git('show', `${commit}:e2e/cases/smoke.d/${name}`)); count += Array.isArray(steps) ? steps.length : 'pin' in steps ? 0 : 1; }
    return count;
  } catch { return null; }
}
/** With per-head trials gone, two heads each at the cap merge into one over it: the head whose merge takes smoke over the cap is refused before its push. */
async function smokeCapRefusal(ports: MergePorts, files: readonly string[], mergeSha: string, baseTip: string): Promise<string | null> {
  if (!ports.smokeSteps || !files?.some(file => /^e2e\/cases\/smoke/.test(file))) return null;
  const [after, before] = await Promise.all([ports.smokeSteps(mergeSha), ports.smokeSteps(baseTip)]);
  return after !== null && after > smokeStepCap && (before ?? 0) <= smokeStepCap
    ? `e2e:smoke would have ${after} steps on ${ports.baseBranch} after this merge, over its cap of ${smokeStepCap} (tests/lean-smoke-and-no-line-count-gates.test.ts): pin your test instead with e2e/cases/smoke.d/GY-N.json holding {"pin": "tests/NAME.test.ts", "why": "..."}`
    : null;
}

/**
 * One merge, idempotent against the ledger: fetch → merge onto main's tip → intent → leased push → pushed → fetch → reconciled. No trial runs: the batch gate tests main's tip after the
 * merge and reverts a head that breaks it. A head that no longer merges cleanly is refused naming the conflicting paths; a push rejected because main moved is merged again onto the new tip.
 */
export async function mergeOne(ports: MergePorts, item: Work): Promise<MergeOutcome> {
  const candidate = item.candidate;
  if (!candidate || !item.submission) throw new Error(`${item.key} has no submitted candidate to merge`);
  const head = candidate.sha.toLowerCase(), state = item.mergeLedger;
  if (state && state.head === head && state.mergeSha && (state.state === 'pushed' || state.state === 'intent')) {
    await ports.fetch();
    if (await ports.holds(state.mergeSha)) return { outcome: 'reconciled', mergeSha: state.mergeSha, observedTip: await recordLanded(ports, item, state.mergeSha, state.state === 'intent') };
    if (state.state === 'pushed') throw new Error(`${item.key}: ${state.mergeSha.slice(0, 12)} is recorded pushed but ${ports.baseBranch} does not hold it`);
  }
  let baseTip = await ports.fetch(), pushes = 0;
  for (;;) {
    const hold = ports.hold ? await ports.hold(item) : null;
    if (hold) { const { reason, cause } = normalizeHold(hold); return refuse(ports, item, head, reason, cause, pushes); }
    const merged = await ports.merge(head, baseTip, item);
    if ('conflict' in merged) return refuseConflict(ports, item, head, merged.conflict);
    const overCap = await smokeCapRefusal(ports, merged.files, merged.mergeSha, baseTip);
    if (overCap) return refuse(ports, item, head, overCap, 'trial-failed');
    await recordIntent(ports, item, head, baseTip, merged.mergeSha);
    pushes += 1;
    if (await ports.push(merged.mergeSha, baseTip) === 'pushed') return { outcome: 'merged', mergeSha: merged.mergeSha, baseTip, observedTip: await recordLanded(ports, item, merged.mergeSha, true), pushes };
    const movedTo = await ports.fetch();
    if (movedTo === baseTip) return refuse(ports, item, head, unmovedTipReason(ports.baseBranch, baseTip), 'stale', pushes);
    baseTip = movedTo;
  }
}

export const orphanRefusal = (state: MergeLedgerState, base: string) => !!state.mergeSha && state.refusal?.kind === 'merge'
  && state.refusal.reason === unpushedIntentReason(state.mergeSha, base);

export type ReconcileOutcome = { key: string; mergeSha: string } & ({ outcome: 'reconciled' | 'requeued' } | { outcome: 'held'; reason: string });
/** Settle open intents, un-reconciled pushes and orphan refusals against the fetched base tip (AC-5, GY-3039). */
export async function reconcileIntents(ports: MergePorts, work: readonly Work[], ledger: Readonly<Record<string, MergeLedgerState>>): Promise<ReconcileOutcome[]> {
  const pending = Object.values(ledger).filter(state => (open(state) || (state.state === 'refused' && orphanRefusal(state, ports.baseBranch))) && state.mergeSha && state.head);
  if (!pending.length) return [];
  const observedTip = await ports.fetch();
  const outcomes: ReconcileOutcome[] = [];
  for (const state of pending) {
    const item = work.find(entry => entry.key === state.key);
    if (!item) continue;
    const mergeSha = state.mergeSha!;
    const head = state.head!.toLowerCase();
    const current = item.candidate?.sha.toLowerCase() ?? null;
    // A 409 is merge admission refusing this item (GY-4688): it is held and the other items go on.
    const settle = (write: Promise<unknown>, outcome: 'reconciled' | 'requeued') => write.then(() => ({ key: state.key, mergeSha, outcome }) as ReconcileOutcome,
      (error: unknown) => { if (mergeRecordStatus(error) !== 409) throw error; return { key: state.key, mergeSha, outcome: 'held', reason: error instanceof Error ? error.message : String(error) } as ReconcileOutcome; });
    if (current === head && await ports.holds(mergeSha)) outcomes.push(await settle(recordLanded(ports, item, mergeSha, state.state !== 'pushed', observedTip), 'reconciled'));
    // A resubmitted item's old head is superseded (GY-3039); the current head's intent was never pushed.
    else if (state.state !== 'refused') outcomes.push(await settle(ports.record(item, current !== head ? { kind: 'refused', head, reason: supersededIntentReason(state.key, head, current), cause: 'stale' }
      : { kind: 'refused', head: state.head!, reason: unpushedIntentReason(mergeSha, ports.baseBranch), cause: 'stale' }), 'requeued'));
  }
  return outcomes;
}

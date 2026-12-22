// One main gate and scheduled diagnostics beside the cycle, using the merge writer's trial runner and git.
import { schedulesPaused } from '../master/profiles.js';
import type { Work } from '../model.js';
import { bootstrapGate, clearGateNote, gateFailedNamingNoTest, gateOutcomeReason, gateRecordPath, mergeFilings, mergeFixedOnMain, mergeFlakes, readGateRecord, runDiagnostics, runGate, writeGateRecord, type GateRecord } from '../batch-gate.js';
import { isReleaseRepository, mainworksVerifiedRef } from '../release.js';
import { releaseNotesPath, releaseNote, appendReleaseNote } from '../release-notes.js';
import { deployRecordPath, readDeployRecord } from '../deploy-watch.js';
import { branchDeployLine, deployLines, readBranchDeploys, readBranchDeployTargets } from '../deploy-commands.js';
import { gateTrialKey as gateKey, trialStartOwner, trialStartWaiting } from '../merge-writer/trial-load.js';
import { caseFailed } from './catalog-shards.js';
import { heavyTrial, sharedTurns, trialShareAllowance, type MergeWriterReads } from './cycle-merge-writer.js';
import { criterionProofs, e2eProofsOf } from '../merge-writer/executor.js';
import type { Cycle } from './cycle.js';
import { actionLine } from './run.js';
import { actionDetailMax, message, storeAction } from './state.js';
import { batchGateFlights as flights, busyTrialSlots } from './trial-slots.js';
import { hostCausesClearedAt } from '../dispatch/host-cause.js';
import { hostCausesClearPath } from '../dispatch/cursor.js';
import { repairedProof } from '../model/unproduced-attestation.js';
import { currentEvidence } from '../model/evidence.js';
import { declarationSlot, heavyJobsDirectory, liveSlots } from '../master/verification-slots.js';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readOutcome, readTrialRunSpec, trialRunsDirectory, type TrialRunHandle } from '../merge-writer/trial-run.js';
import { runFiles } from '../runner/pi.js';
import { batchGatePorts } from './batch-gate-ports.js';

export { batchGatePorts };

/** Diagnostics job identity; keep the historic digest for runs without e2e cases, and separate reruns from first runs (GY-5101). */
const trialInput = (proofs: readonly string[], files: readonly string[], e2e: readonly string[], rerun = false) =>
  createHash('sha256').update(JSON.stringify(rerun ? ['rerun', proofs, files, e2e] : e2e.length ? [proofs, files, e2e] : [proofs, files])).digest('hex');

/**
 * GY-5099: whether a run recorded for another verified commit may stand in for this sweep's job.
 * One still going is adopted (GY-3811), and so is one whose recorded verdict passed; one that
 * failed belongs to the commit that ran it, and filed against this one it names a fault this
 * commit never had.
 */
async function replayable(directory: string): Promise<boolean> {
  const outcome = await readOutcome(directory);
  return !outcome || outcome.ok && outcome.run.build !== 'fail' && !outcome.run.e2e?.some(caseFailed) && !outcome.run.tests.failed.length;
}

/** Adopt this diagnostics job for `commit` from the record, then unfinished disk runs oldest first (GY-3811, GY-3974). */
async function adoptDiagnosticsTrial(file: string, root: string, commit: string, job: { proofs: readonly string[]; files: readonly string[]; e2e: readonly string[]; rerun?: boolean },
  adopt: NonNullable<MergeWriterReads['adoptTrialRun']>): Promise<{ handle: TrialRunHandle; commit: string; fromDisk: boolean } | null> {
  const latest = readGateRecord(file), input = trialInput(job.proofs, job.files, job.e2e, job.rerun);
  const recorded = latest?.diagnosticsTrials?.find(run => run.input === input);
  // GY-5448: a run a superseded sweep stopped is never adopted.
  const earlier = recorded && !existsSync(runFiles(recorded.directory).stopped) && (recorded.commit === commit || await replayable(recorded.directory)) ? recorded : undefined;
  const runsRoot = trialRunsDirectory(root), wanted = JSON.stringify([job.proofs, job.files, job.e2e]);
  const onDisk: { commit: string; directory: string; startedAt: string; fromDisk: boolean }[] = [];
  for (const entry of await readdir(runsRoot).catch(() => [] as string[])) {
    const directory = join(runsRoot, entry);
    if (directory === latest?.inFlight?.run?.directory || directory === earlier?.directory || existsSync(runFiles(directory).exit) || existsSync(runFiles(directory).stopped)) continue;
    const spec = await readTrialRunSpec(directory);
    if (spec?.key === gateKey && JSON.stringify([spec.proofs, spec.changedFiles, spec.e2eProofs]) === wanted) onDisk.push({ commit: spec.head, directory, startedAt: spec.startedAt, fromDisk: true });
  }
  onDisk.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  for (const { commit, directory, fromDisk } of [...earlier ? [{ ...earlier, fromDisk: false }] : [], ...onDisk]) {
    const handle = await adopt({ key: gateKey, head: commit, mergeSha: commit, directory });
    if (handle) return { handle, commit, fromDisk };
  }
  return null;
}

/** Standing fetch refusal: retry with backoff and distinguish remote authorization from host SSH faults. */
export const fetchRefusalKey = 'fetch-refusal';
/** How long the loop waits before refetching after the refusal's `attempts`-th failure: one minute doubling, capped at fifteen. */
export const fetchRetryBackoffMs = (attempts: number) => Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 15 * 60_000);
/** git's generic trailer for every refused remote read; the remote's own words come above it. */
const genericFetchFailure = /^fatal: (?:Could not read from remote repository|could not read from remote repository)/;
/** The remote's refusal, as one line quoting it: the first non-generic line of git's stderr, else the error's own words. */
export function fetchRefusalLine(repository: string, baseBranch: string, error: unknown): string {
  const failed = error as { stderr?: unknown };
  const quoted = `${typeof failed?.stderr === 'string' ? failed.stderr : ''}\n${message(error)}`.split('\n')
    .map(line => line.trim()).filter(line => line && !genericFetchFailure.test(line));
  const refusal = (quoted[0] ?? message(error).split('\n')[0] ?? 'the fetch failed').slice(0, 300);
  // GY-3470: ssh refusing one of its own configuration files never reached the remote — a host fault, not the owner's authorization.
  const sshConfig = /Bad owner or permissions on (\S+)/.exec(refusal);
  if (sshConfig) return `The fetch of ${baseBranch} for ${repository} never reached the remote: ssh refuses its configuration file ${sshConfig[1]} ("${refusal}"). This is the host's SSH configuration, not the repository's authorization: make that file owned by root or by the loop's user and writable only by its owner, and the loop retries with backoff until then.`.slice(0, actionDetailMax);
  // GY-3464: only GitHub's SAML SSO refusal earns the authorisation advice; any other failure is reported in its own words.
  if (!/SAML SSO/i.test(refusal)) return `The fetch of ${baseBranch} for ${repository} fails: "${refusal}". Fix what it names, and the loop retries with backoff until then.`.slice(0, actionDetailMax);
  return `The remote refuses the fetch of ${baseBranch} for ${repository}: "${refusal}". The owner must authorise the merge writer's access — authorise the SSH key for the SAML organization on GitHub (Settings → SSH and GPG keys → Configure SSO → Authorize), or reinstall with --push-auth gh so the merge writer fetches over https with the gh login — and the loop retries with backoff until then.`.slice(0, actionDetailMax);
}

/** Attest outstanding repair proofs once per candidate head, only after a verified outcome (GY-3443). */
async function recordRepaired(record: GateRecord, work: readonly Work[], attest: NonNullable<MergeWriterReads['attest']>, now: number, note: (key: string, state: 'done' | 'failed', detail: string) => void) {
  const last = record.lastOutcome;
  if (last?.outcome !== 'verified' || !last.tip) return;
  const owing = work.filter(item => item.stage !== 'done' && item.candidate && item.criteria?.some(criterion => criterion.proofs.includes(repairedProof))
    && !currentEvidence(item, repairedProof, new Date(now)));
  for (const item of owing) {
    const head = item.candidate!.sha;
    try {
      await attest(item, repairedProof, `The batch gate verified ${last.tip} at ${last.finishedAt}`, `batch-gate-repaired:${item.id}:${head}:${item.policyRevision}:${last.tip}`);
      note(`batch-gate-repaired:${item.key}`, 'done', `Recorded ${repairedProof} on ${item.key} head ${head.slice(0, 12)}: the batch gate verified ${last.tip.slice(0, 12)}`);
    } catch (error) { note(`batch-gate-repaired:${item.key}`, 'failed', `Could not record ${repairedProof} on ${item.key}: ${message(error)}`); }
  }
}

/** Every background flight releases its slot even if recording its failure throws. */
async function settleFlight(job: () => Promise<void>, failed: (error: unknown) => void | Promise<void>, settled: () => void) {
  try { await job(); }
  catch (error) { await failed(error); }
  finally { settled(); }
}

/** GY-5448: the diagnostics in flight, by the verified commit they run on; a newer verified commit stops a sweep. */
const diagnosing = new WeakMap<object, { commit: string | null; stop: AbortController }>();
const stopped = new WeakSet<object>(), gateRuns = new WeakMap<object, AbortController>(), verifiedPushes = new WeakMap<object, Promise<void>>(), verifiedRefRead = new WeakMap<object, string>(), tagPushes = new WeakMap<object, Promise<void>>(), deploys = new WeakMap<object, Promise<void>>(), branchDeployFlights = new WeakMap<object, Set<string>>();

/** GY-5368: deploy each branch in delivery.deploy.branches whose origin tip moved past its last recorded deploy, one run per branch at a time. */
export function deployAdvancedBranches(state: object, root: string, git: (args: string[]) => Promise<string>, deployBranch: NonNullable<NonNullable<MergeWriterReads['gate']>['deployBranch']>, note: (key: string, state: 'done' | 'failed', detail: string) => void) {
  let inFlight = branchDeployFlights.get(state);
  if (!inFlight) branchDeployFlights.set(state, inFlight = new Set());
  const running = inFlight, recorded = readBranchDeploys(root);
  return Promise.all(Object.keys(readBranchDeployTargets(root)).filter(branch => !running.has(branch)).map(branch => {
    running.add(branch);
    return (async () => {
      const tip = (await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]).catch(() => '')).trim().toLowerCase();
      if (!/^[0-9a-f]{40}$/.test(tip) || recorded[branch]?.commit === tip) return;
      const result = await deployBranch(branch, tip).catch(error => ({ branch, commit: tip, url: null, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), exitCode: null, tail: [], problem: `The ${branch} deploy could not run: ${message(error)}` }));
      if (result) note(`deploy:${branch}:${tip}`, result.exitCode === 0 && !result.problem ? 'done' : 'failed', branchDeployLine(result));
    })().finally(() => running.delete(branch));
  }));
}
/** GY-4802: how long batchGateStep waits on a verified-ref catch-up push before letting it finish beside the cycle. */
export const verifiedPushWaitMs = 10_000;
/** GY-3450: when the gate flight began and whether one of its checks has started (holds its host heavy-job slot). */
const gateStarts = new WeakMap<object, { since: number; started: boolean }>();
/** GY-3450: a gate in flight this long with no check started raises the stall alarm, naming the slot holders. */
export const gateStartStallMs = 5 * 60_000;
export const gateStallKey = 'batch-gate:stalled';
/** Who holds the host's heavy-job slots, as the alarm names them. */
const slotHolders = async () => (await liveSlots(heavyJobsDirectory())).filter(entry => entry.slot < declarationSlot)
  .map(entry => entry.owner ? `${entry.owner.label}${entry.owner.project ? ` (${entry.owner.project})` : ''} [pid ${entry.owner.pid}]` : `slot-${entry.slot}`).join('; ') || 'nothing';

/** Journal background flight outcomes here; the cycle has already logged its own actions. */
function standingLine(cycle: Pick<Cycle, 'state' | 'now' | 'log'>, key: string, kind: 'attention' | 'merge', state: 'done' | 'failed', detail: string, attempts = 1) {
  const entry = storeAction(cycle.state, key, { kind, work: null, principal: null, state, detail, attempts, epoch: null, cycle: cycle.state.cycle, at: new Date(cycle.now()).toISOString() });
  cycle.log(actionLine(cycle.state.cycle, entry));
}

/** GY-3450: raise the stall alarm while the gate in flight has started no check for five minutes; clear it otherwise. */
async function gateStartAlarm(cycle: Pick<Cycle, 'state' | 'effects' | 'now' | 'log'>, file: string) {
  const watch = gateStarts.get(cycle.state), standing = cycle.state.actions[gateStallKey];
  if (watch && !watch.started && cycle.now() - watch.since >= gateStartStallMs) {
    if (standing?.state === 'failed') return;
    const tip = readGateRecord(file)?.inFlight?.tip;
    standingLine(cycle, gateStallKey, 'attention', 'failed', `The batch gate${tip ? ` on ${tip.slice(0, 12)}` : ''} has started no check in ${Math.round((cycle.now() - watch.since) / 60_000)} minutes; the host heavy-job slots are held by ${await slotHolders()}`.slice(0, actionDetailMax));
    await cycle.effects.persist?.(cycle.state);
  } else if (standing) {
    delete cycle.state.actions[gateStallKey];
    await cycle.effects.persist?.(cycle.state);
  }
}
/** Stop gate checks and free their slots; leave detached runs and checkpoints for adoption (GY-3161, GY-3449). */
export const noteBatchGateStopping = (state: object) => { stopped.add(state); gateRuns.get(state)?.abort(); };

/** Serialize read-modify-write per file so checkpoints and diagnostics cannot erase each other. */
const recordWrites = new Map<string, Promise<unknown>>();
function mergeGateRecord(file: string, merge: (latest: GateRecord | null) => GateRecord): Promise<void> {
  const chained = (recordWrites.get(file) ?? Promise.resolve()).then(() => writeGateRecord(file, merge(readGateRecord(file))));
  recordWrites.set(file, chained.catch(() => undefined));
  return chained;
}

/** What a gate's write keeps of the diagnostics' own fields (GY-3147, GY-3193): they recorded them meanwhile. */
const diagnosticFields = (latest: GateRecord | null, current: GateRecord) => {
  const merged = mergeFilings(latest, current, 'gate'), flakes = mergeFlakes(latest?.flakes, current.flakes);
  const published = current.published ?? (latest?.verified === current.verified ? latest?.published : undefined);
  if (published && published === current.verified) clearGateNote(merged, 'verified-ref');
  return { releaseTagged: latest?.releaseTagged ?? current.releaseTagged, catalogMs: latest?.catalogMs ?? current.catalogMs, diagnosticsAt: latest?.diagnosticsAt ?? current.diagnosticsAt, swept: latest?.swept ?? current.swept, diagnosticsRun: latest?.diagnosticsRun ?? current.diagnosticsRun, diagnosticsTrials: latest?.diagnosticsTrials, diagnosticFailures: latest?.diagnosticFailures ?? current.diagnosticFailures, fixedOnMain: mergeFixedOnMain(latest, current, 'gate'), journeysRed: latest?.journeysRed ?? current.journeysRed, previewCases: latest?.previewCases ?? current.previewCases, onboarding: latest?.onboarding ?? current.onboarding, deploy: latest?.deploy ?? current.deploy, ...(published !== undefined ? { published } : {}), ...(flakes ? { flakes } : {}), ...merged };
};

/** The commit served at rollout, which becomes the first verified commit: the deploy record's when it names this repository, else main's tip. */
async function rolloutCommit(root: string, repository: string, reads: MergeWriterReads) {
  const deployed = readDeployRecord(deployRecordPath(root));
  return deployed?.tip && deployed.repository?.toLowerCase() === repository.toLowerCase() ? deployed.tip : (await reads.fetch()).toLowerCase();
}

/** Start one gate and scheduled diagnostics beside the cycle; neither blocks merges. `config` is the cycle's; a hand-built cycle without one gates with smoke on. */
export async function batchGateStep(cycle: Pick<Cycle, 'state' | 'effects' | 'snapshot' | 'now' | 'log'> & Partial<Pick<Cycle, 'config'>>) {
  // GY-5085: the Lead's `host-causes clear` drops the host-cause lines the gate's fault reporter stands (its failed rows), so a run that hits
  // the cause again raises or files one anew; a filed one is not asked again, the upstream already holds its item.
  const clearedAt = cycle.config ? hostCausesClearedAt(hostCausesClearPath(cycle.config)) : null;
  if (clearedAt !== null) for (const [key, action] of Object.entries(cycle.state.actions)) if (key.startsWith('host-cause:') && action.state === 'failed' && clearedAt >= Date.parse(action.at)) delete cycle.state.actions[key];
  const rawReads = cycle.effects.mergeWriter, gate = rawReads?.gate;
  // GY-3450: a drain never stops the gate — it is the deploy path; the diagnostics wait it out (GY-3304).
  if (!rawReads?.git || !gate) return null;
  // GY-4378: serialize the gate's fetch, revert push and verified-ref push with the merge writer's
  // ref turns on the same checkout so concurrent git operations never collide on refs/remotes/origin/*.lock.
  const reads = sharedTurns(cycle.state, rawReads, { holdForGate: false });
  const file = gateRecordPath(gate.root);
  const git = rawReads.git;
  // GY-3336: while the fetch-refusal backoff stands, neither the gate nor its bootstrap fetches —
  // the refusal is the owner's to fix, and the loop has already said so in one standing line.
  const standing = cycle.state.actions[fetchRefusalKey];
  if (standing?.state === 'failed' && cycle.now() - Date.parse(standing.at) < fetchRetryBackoffMs(standing.attempts)) return null;
  const reading: MergeWriterReads = { ...reads, fetch: async () => {
    try {
      const tip = await reads.fetch();
      if (cycle.state.actions[fetchRefusalKey]) { delete cycle.state.actions[fetchRefusalKey]; await cycle.effects.persist?.(cycle.state); }
      return tip;
    } catch (error) {
      // GY-3464: a fetch the stopping loop interrupted says nothing about the remote.
      if (stopped.has(cycle.state)) throw error;
      standingLine(cycle, fetchRefusalKey, 'attention', 'failed', fetchRefusalLine(gate.repository, reads.baseBranch, error), (cycle.state.actions[fetchRefusalKey]?.attempts ?? 0) + 1);
      await cycle.effects.persist?.(cycle.state);
      throw error;
    }
  } };
  const live = flights.get(cycle.state) ?? { gate: null, diagnostics: null };
  flights.set(cycle.state, live);
  let record: GateRecord | null = readGateRecord(file);
  if (!record || record.repository?.toLowerCase() !== gate.repository.toLowerCase()) {
    record = bootstrapGate(gate.repository, await rolloutCommit(gate.root, gate.repository, reading));
    await writeGateRecord(file, record);
  }
  const gated = record;
  const updateRecord = (fallback: GateRecord, patch: (latest: GateRecord | null) => Partial<GateRecord>) =>
    mergeGateRecord(file, latest => ({ ...(latest ?? fallback), ...patch(latest) }));
  // Each mid-flight write keeps the diagnostics' fields and both writers' filings (GY-3147).
  const checkpoint = () => mergeGateRecord(file, latest => ({ ...gated, ...diagnosticFields(latest, gated) }));
  // Gate checks and diagnostics survive restarts as detached runs; named environments run in process.
  // Heavy-slot waits do not consume the gate deadline (GY-3444, GY-3290).
  let heavyWait = false;
  // Ending a gate frees every check/probe slot and prevents later launches (GY-3449, GY-3606).
  let ended = new AbortController();
  const trial: MergeWriterReads['trial'] = async (sha, files, item, base, step, timing, heads, _share, gateSignal, timeout) => {
    // GY-5448: a sweep's stop is no gate check's signal: its trials run as the diagnostics' do and end when it stops.
    const sweepStop = gateSignal && gateSignal === diagnosing.get(cycle.state)?.stop.signal ? gateSignal : undefined, signal = sweepStop ? undefined : gateSignal;
    // GY-4751: the full-suite diagnostic (no signal, test files) runs every test under the fixed gate limit, so it keeps the machine's
    // cores: cut by the share, its Lead-only test files got 2 lanes and ran past 2700 s. Gate checks and catalog lanes still share.
    const share = signal || !files.length ? Math.max(1, busyTrialSlots(cycle.state)) : 1, flight = gated.inFlight, proofs = criterionProofs(item), run = ended.signal;
    // GY-5810: the release check alone holds the gate's half of the container slots; a post-verify sweep queues with the merge trials.
    const sweep = !signal, sweepItem = sweep ? { ...item, sweep: true } : item;
    const input = createHash('sha256').update(JSON.stringify([proofs, files])).digest('hex'), e2e = e2eProofsOf(item);
    const { launchTrialRun, adoptTrialRun } = reads, detached = !!launchTrialRun && !!adoptTrialRun && !item.environments;
    const launch = () => launchTrialRun!({ key: gateKey, head: sha, mergeSha: sha, baseTip: base ?? null, changedFiles: [...files], proofs, e2eProofs: e2e, ...(item.reason ? { reason: item.reason } : {}), ...(sweep ? { sweep: true } : {}),
      reproduce: item.type !== 'chore', cores: null, ...(item.localOnly ? { localOnly: true } : {}), ...(item.boundOnly ? { boundOnly: true } : {}), ...(item.trialHost ? { trialHost: item.trialHost } : {}), ...trialShareAllowance(share, timeout, reads.cores) });
    // Adoption precedes image preparation; only new runs checkpoint their directory.
    const detachedTrial = async (adopt: () => Promise<TrialRunHandle | null>, record: (handle: TrialRunHandle) => Promise<void>, onStep = step, gateCheck = false) => {
      let handle = await adopt();
      if (!handle) {
        await reads.ensureTrialImage?.();
        if (gateCheck) { signal?.throwIfAborted(); run.throwIfAborted(); }
        handle = launch();
        await record(handle);
      }
      return handle.trial(onStep, timing, gateCheck ? signal : sweepStop);
    };
    // Diagnostics adopt across verified commits; each catalog lane keeps its own run, and reruns never adopt the first run's lane (GY-3811, GY-3974, GY-5101).
    if (!signal && detached) {
      const rerun = !!item.rerun, lane = trialInput(proofs, files, e2e, rerun);
      const recordLane = (commit: string, directory: string) => updateRecord(gated, latest => ({
        diagnosticsTrials: [...(latest?.diagnosticsTrials ?? []).filter(entry => entry.input !== lane), { commit, input: lane, directory }] }));
      return detachedTrial(async () => {
        const adopted = await adoptDiagnosticsTrial(file, gate.root, sha, { proofs, files, e2e, rerun }, adoptTrialRun!);
        if (adopted?.fromDisk) await recordLane(adopted.commit, adopted.handle.directory);
        return adopted?.handle ?? null;
      }, handle => recordLane(sha, handle.directory));
    }
    // Gate probes/bisects share its reserved slot and lifetime; diagnostics use an ordinary slot (GY-3800).
    if (flight?.tip !== sha) {
      const other = () => reads.trial(sha, files, sweepItem, base, step, timing, heads, share, signal && AbortSignal.any([signal, run]), timeout);
      return signal ? heavyTrial(gateKey, step, signal, other, run, true) : other();
    }
    // GY-3474: what the check is doing now — its wait, then its run's own steps — rides the record for status.
    let active = true;
    const progress = (line: string) => {
      step?.(line);
      if (!active || gated.inFlight?.tip !== sha) return;
      gated.inFlight = { ...gated.inFlight, progress: line.slice(0, 200) };
      void checkpoint().catch(() => undefined);
    };
    const heavy = <T>(job: () => Promise<T>) => heavyTrial(gateKey, line => { heavyWait = true; progress(line); }, signal, () => {
      heavyWait = false; const watch = gateStarts.get(cycle.state); if (watch) watch.started = true;
      progress('starting its check'); return job();
    }, run, true).finally(() => { heavyWait = false; active = false; });
    if (!detached) return heavy(() => reads.trial(sha, files, sweepItem, base, progress, timing, heads, share, signal, timeout));
    const earlier = flight.run?.commit === sha && flight.run.input === input ? flight.run : null;
    return heavy(() => detachedTrial(
      () => earlier ? adoptTrialRun!({ key: gateKey, head: sha, mergeSha: sha, directory: earlier.directory }) : Promise.resolve(null),
      async handle => { gated.inFlight = { ...gated.inFlight!, run: { commit: sha, input, directory: handle.directory } }; await checkpoint().catch(() => undefined); }, progress, true)
      .then(result => { if (!stopped.has(cycle.state) && gated.inFlight?.run?.commit === sha && gated.inFlight.run.input === input) { gated.inFlight = { ...gated.inFlight, run: undefined, progress: undefined }; void checkpoint().catch(() => undefined); } return result; }));
  };
  // GY-5085: a host cause goes through the control plane's fault reporter, which reads the cycle.
  const ports = { ...batchGatePorts({ ...reading, git, trial, revertWatchMs: reading.revertWatchMs ?? (cycle.config?.run.intervalSeconds ?? 20) * 1000 }, cycle.snapshot.work, () => readGateRecord(file)?.verified ?? null, cycle.state, cycle), runsSmoke: () => live.runsSmoke!() };
  live.runsSmoke = () => cycle.config?.run.gateSmoke?.enabled !== false; // GY-4960: every batch a flight cuts reads the setting as the cycle that reloaded it, so gateSmoke=off reaches a flight already retrying
  // Only this gate's heavy-slot/container-start waits extend its deadline (GY-3444, GY-3474).
  ports.waiting = () => heavyWait || (!!gated.inFlight && trialStartWaiting('gate', gate.slots, trialStartOwner(gate.root, gated.inFlight.tip)));
  const note = (key: string, state: 'done' | 'failed', detail: string) => standingLine(cycle, key, 'merge', state, detail.slice(0, 1900));
  // The verified ref (GY-3199, GY-4802, GY-5888): the remote's refs/mainworks/verified is brought to the gate's verified commit on every cycle
  // the record says it is unpublished, and read back from the remote once per verified commit: a record that believes it published, or a
  // release tag recorded complete, never strands a missing ref. A remote already holding a newer commit is never moved backward, main's tip
  // is never a substitute, and a slow remote finishes beside the cycle.
  const clearVerifiedNote = (base: GateRecord, publishedCommit?: string) => {
    clearGateNote(base, 'verified-ref');
    return updateRecord(base, latest => {
      const next = { ...(latest ?? base), ...(publishedCommit && (!latest || latest.verified === publishedCommit) ? { published: publishedCommit } : {}) };
      clearGateNote(next, 'verified-ref');
      return next;
    });
  };
  const publishesVerifiedRef = isReleaseRepository(gate.repository) && !!reads.pushVerified;
  const readBackOwed = !!record.verified && publishesVerifiedRef && !!reads.remoteVerifiedRef && verifiedRefRead.get(cycle.state) !== record.verified;
  const publishOwed = !!record.verified && (publishesVerifiedRef && reads.remoteVerifiedRef
    ? readBackOwed
    : !!ports.publish && record.published !== record.verified);
  if (record.verified && record.published === record.verified && !publishOwed && record.notes?.some(line => line.startsWith('verified-ref: '))) {
    await clearVerifiedNote(record);
  } else if (ports.publish && record.verified && publishOwed && !verifiedPushes.has(cycle.state)) {
    const base = record, tip = record.verified, key = 'batch-gate:verified-ref';
    const target = publishesVerifiedRef ? ` at ${mainworksVerifiedRef}` : '';
    const flight = settleFlight(async () => {
      const remote = readBackOwed ? await reads.remoteVerifiedRef!().catch(error => { throw new Error(`the remote could not be read: ${message(error)}`); }) : null;
      // The remote holds a commit the verified one does not succeed (one past it, or one this checkout cannot place): it is left where it is.
      const past = remote !== null && remote !== tip && !(await git(['merge-base', '--is-ancestor', remote, tip]).then(() => true, () => false));
      if (reads.fastForwardBase && base.published !== tip) await reads.fastForwardBase(tip);
      if (publishesVerifiedRef && !past && remote !== tip) await reads.pushVerified!(tip);
      if (!past && base.verified === tip) base.published = tip;
      if (past || cycle.state.actions[key]?.state === 'failed')
        note(key, 'done', past ? `${mainworksVerifiedRef} already holds ${remote.slice(0, 12)}, which the verified ${tip.slice(0, 12)} does not succeed: left where it is` : `Published the verified commit ${tip.slice(0, 12)}${target}`);
      if (readBackOwed) verifiedRefRead.set(cycle.state, tip);
      await clearVerifiedNote(base, past ? undefined : tip);
    }, error => note(key, 'failed', `Could not publish the verified commit ${tip.slice(0, 12)}${target}: ${message(error)}`), () => { verifiedPushes.delete(cycle.state); });
    verifiedPushes.set(cycle.state, flight);
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([flight, new Promise<void>(resolve => { timer = setTimeout(resolve, verifiedPushWaitMs); timer.unref?.(); })]); }
    finally { clearTimeout(timer); }
  }
  if (reads.attest) await recordRepaired(record, cycle.snapshot.work, reads.attest, cycle.now(), note);
  // Read the successful deploy on every cycle, even if verification has since advanced.
  // Retire the former host publisher blocker.
  delete cycle.state.actions['publish-verified:blocker'];
  const deployed = readDeployRecord(deployRecordPath(gate.root));
  if (reads.pushReleaseTag && deployed && isReleaseRepository(gate.repository) && isReleaseRepository(deployed.repository) &&
      (deployed.verified || deployed.tip === record.verified) &&
      deployed.tip && !deployed.reason && !deployed.failed && !deployed.restore && record.releaseTagged !== deployed.tip && !tagPushes.has(cycle.state)) {
    // GY-3957: the push runs beside the cycle — a slow remote outlasts the step's timeout — one at a time.
    const tagged = record, tip = deployed.tip, push = reads.pushReleaseTag;
    tagPushes.set(cycle.state, settleFlight(async () => {
      const tag = await push(tip);
      tagged.releaseTagged = tip;
      await updateRecord(tagged, () => ({ releaseTagged: tip }));
      note('publish-tag', 'done', `Pushed ${tag}; GitHub Actions publishes the package and images`);
    }, error => note('publish-tag', 'failed', `Could not push the release tag: ${message(error)}`), () => { tagPushes.delete(cycle.state); }));
  }
  // GY-4116: each verified commit runs the project's deploy commands once, beside the cycle.
  if (gate.deploy && record.verified && record.deploy?.commit !== record.verified && !deploys.has(cycle.state)) {
    const commit = record.verified, deploy = gate.deploy, base = record;
    deploys.set(cycle.state, (async () => {
      const attempt = await deploy(commit).catch(error => ({ commit, runs: [], problem: `The deploy commands could not run: ${message(error)}` }));
      // Every merge the record holds when its commit verified is in that commit: the changes this deploy carries.
      const items = base.merges.filter(merge => !merge.reverted).map(merge => merge.item);
      await updateRecord(base, () => ({ deploy: { ...attempt, items } }));
      const failed = attempt.runs.some(run => run.exitCode !== 0) || (!!attempt.problem && !!attempt.runs.length);
      if (attempt.runs.length || attempt.problem) note(`deploy:${commit}`, failed ? 'failed' : 'done', deployLines(attempt).join('; '));
    })().finally(() => deploys.delete(cycle.state)));
  }
  // GY-5368: configured branches deploy beside the cycle, never inside the merge writer's serialized ref turns.
  if (gate.deployBranch) void deployAdvancedBranches(cycle.state, gate.root, git, gate.deployBranch, note);
  // The gate starts ahead of queued merge trials on its reserved slot (GY-3444).
  if (!live.gate) {
    gateStarts.set(cycle.state, { since: cycle.now(), started: false });
    live.gate = settleFlight(async () => {
      // A timed-out run starts again at once: runGate cleared its batch, so the retry is cut from
      // main's newest tip; a second timeout holds (GY-3383), which ends the loop. A run that timed
      // out reverting a named culprit keeps it (GY-5284): the retry starts with that revert.
      for (;;) {
        // The batch each checkpoint carries — tip, files, checks, finished steps — is what the next loop adopts after a restart (GY-3135).
        const before = gated.verified;
        ended = new AbortController();
        gateRuns.set(cycle.state, ended);
        const outcome = await runGate({ ...ports, checkpoint, log: line => cycle.log(`[mainworks-master] ${line}`) }, gated).finally(() => ended.abort());
        // The diagnostics' fields and filings are theirs: a gate's write keeps what they recorded meanwhile.
        await checkpoint();
        if (outcome.outcome === 'verified') {
          if (before) {
            const landings = await ports.landings(before, outcome.tip);
            const reverted = new Set(gated.merges.filter(merge => merge.reverted).map(merge => merge.sha));
            await appendReleaseNote(releaseNotesPath(gate.root), releaseNote(outcome.tip, gated.verifiedAt ?? new Date(cycle.now()).toISOString(), landings, reverted));
          }
          if (gate.warmImage) {
            try { await gate.warmImage(outcome.tip); }
            catch (error) { note(`batch-gate:warm-image:${outcome.tip}`, 'failed', `Could not warm the test image for ${outcome.tip.slice(0, 12)}: ${message(error)}`); }
          }
        }
        if (outcome.outcome !== 'idle') {
          const reason = gateOutcomeReason(outcome);
          note(`batch-gate:${outcome.tip}`, outcome.outcome === 'held' ? 'failed' : 'done', `Batch gate on ${outcome.tip.slice(0, 12)}: ${outcome.outcome}${reason !== null ? `: ${reason}` : ''}${outcome.outcome === 'timeout' ? '; retrying now on the newest main' : ''}`);
        }
        if (outcome.outcome !== 'timeout' || stopped.has(cycle.state)) break;
      }
    }, async error => {
      // The stop killed the gate's children, so the failure is no outcome: nothing is written or logged.
      if (stopped.has(cycle.state)) return;
      // The failed run's outcome is the record's last (GY-3141); its batch is settled, so the next cycle runs afresh (GY-3567).
      await checkpoint().catch(() => undefined);
      const paused = gated.lastOutcome?.tip && gateFailedNamingNoTest(gated, gated.lastOutcome.tip);
      note('batch-gate', 'failed', paused
        ? `The batch gate failed naming no failing test; pausing retries on ${gated.lastOutcome!.tip!.slice(0, 12)} so hotfixes and gate repairs can trial: ${message(error)}`
        : `The batch gate failed and runs again next cycle: ${message(error)}`);
    }, () => { live.gate = null; ended.abort(); gateRuns.delete(cycle.state); gateStarts.delete(cycle.state); });
  }
  await gateStartAlarm(cycle, file);
  // GY-5448: a newer verified commit stops the sweep of an older one within this cycle; runDiagnostics keeps the daily run going.
  const inFlight = diagnosing.get(cycle.state);
  if (inFlight && inFlight.commit !== record.verified) inFlight.stop.abort(new Error(`a newer commit ${record.verified?.slice(0, 12)} is verified`));
  // Diagnostics start without a slot wait and count toward busy slots.
  if (!live.diagnostics && !reads.drain?.()) {
    live.diagnostics = settleFlight(async () => {
      const fresh = readGateRecord(file) ?? record, stop = new AbortController();
      diagnosing.set(cycle.state, { commit: fresh.verified, stop });
      const failed = await runDiagnostics(ports, fresh, !!cycle.config && schedulesPaused(cycle.config.run, cycle.now()), stop.signal).finally(() => diagnosing.delete(cycle.state));
      if (failed) {
        // Keep the gate's concurrent changes and merge both writers' filings and flakes (GY-3147, GY-5101).
        await updateRecord(fresh, latest => {
          const flakes = mergeFlakes(latest?.flakes, fresh.flakes);
          return { catalogMs: fresh.catalogMs, diagnosticsAt: fresh.diagnosticsAt, swept: fresh.swept, diagnosticsRun: fresh.diagnosticsRun, diagnosticsTrials: undefined, diagnosticFailures: fresh.diagnosticFailures, fixedOnMain: mergeFixedOnMain(latest, fresh, 'diagnostics'), journeysRed: fresh.journeysRed, previewCases: fresh.previewCases, onboarding: fresh.onboarding, ...(flakes ? { flakes } : {}), ...mergeFilings(latest, fresh, 'diagnostics') };
        });
        note('batch-gate:diagnostics', 'done', `Diagnostics on ${fresh.verified?.slice(0, 12)}: ${failed.length} failure(s) filed`);
      }
    }, async error => {
      // GY-3779: a thrown run is recorded with its reason, so status shows why the day's run is missing.
      const diagnosticsRun = { at: new Date(cycle.now()).toISOString(), outcome: 'threw' as const, reason: message(error).slice(0, 500) };
      await updateRecord(record, () => ({ diagnosticsRun })).catch(() => undefined);
      note('batch-gate:diagnostics', 'failed', `The diagnostics failed and run again next cycle: ${message(error)}`);
    }, () => { live.diagnostics = null; });
  }
  return { gate: live.gate, diagnostics: live.diagnostics, verifiedPush: verifiedPushes.get(cycle.state) ?? null, tag: tagPushes.get(cycle.state) ?? null, deploy: deploys.get(cycle.state) ?? null };
}

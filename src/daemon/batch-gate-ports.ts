// Gate ports and trial/environment helpers over the merge writer's reads, used by batchGateStep.
import { join } from 'node:path';
import { featureMapCaseId } from '../app-feature-check.js';
import { EnvironmentFault, declaredEnvironments, environmentSecretsFile, environmentStatePath, localEnvironment, loopLifecycle, trustedCheckout, type AppEnvironment } from '../app-environments.js';
import { failureLines, gateLimitMs, hostLoadFor, type CheckFailure, type DiagnosePort, type GatePorts, type HostLoad } from '../batch-gate.js';
import { installSecretsDirectory } from '../e2e/steps.js';
import { e2eProofsOf, openFlakyItem, type MergeTrialRun } from '../merge-writer/executor.js';
import { baseStillFails, buildErrorLines, relandItemFor, revertMergeCommit, serveLandings, serveRangeCommits, tipRevertsMerge, trialAndPushRevert, type ServeRevertPorts } from '../merge-writer/serve-revert.js';
import { TrialTimeoutError } from '../merge-writer/trial-log.js';
import { scopeOf } from '../merge-writer/base-failure-hold.js';
import { notCovered, servedPreviewCases } from '../merge-writer/served-previews.js';
import { gateTrialKey as gateKey } from '../merge-writer/trial-load.js';
import type { Work } from '../model.js';
import type { FlakeBurstMachine } from '../model/flake-burst.js';
import { smokeProof } from '../model/proof.js';
import { configFile, readConfig, readConfigWithName } from '../model/repository-policy.js';
import { itemAlreadyFiled } from '../model/refusal.js';
import { judgeSmoke } from '../model/smoke-failure.js';
import { onboardingCase } from '../onboarding-time.js';
import { isReleaseRepository, mainworksRepository } from '../release.js';
import { caseDetails, caseFailed, caseOutputs, lines, neverRanRun, outputLines, recordGateE2eRuns, shardedCatalog, type CatalogRun } from './catalog-shards.js';
import { fileLoopFault, gateFiledItem, heldRevertItem, readProjectCapabilities, reportFault } from './control-plane.js';
import { oweServeRevertRecord, type MergeWriterReads } from './cycle-merge-writer.js';
import type { Cycle } from './cycle.js';
import { holdingMergePushes } from './gate-revert-hold.js';
import { message, type DaemonState } from './state.js';
import { setting } from '../setting.js';
import { projectVariable, slotsDirectoryVariable, sweepExtraShouldYield, takeSweepSlot } from '../master/verification-slots.js';

export async function releaseCore(read: (file: string) => Promise<string>): Promise<string[]> {
  const config = JSON.parse(await readConfig(read));
  return [...new Set<string>([...(config.e2e?.serve || config.featureMap ? [featureMapCaseId] : []), ...(config.gate?.core ?? [])])];
}

/** Run checks under the gate deadline, retaining failing case details and output (GY-3142, GY-3265). */
async function trialFailures(reads: MergeWriterReads, commit: string, checks: readonly string[], files: readonly string[], timeoutMs: number, trusted: () => string | null = () => null, skipFaults = false, signal?: AbortSignal, onStep?: (step: string) => void, localOnly = false, rerun = false, machines?: () => readonly FlakeBurstMachine[], reason = rerun ? 'diagnostics rerun' : 'batch gate check', trialHost?: string): Promise<{ failed: string[]; passed: string[]; details: Record<string, string>; outputs: Record<string, string[]>; step: Record<string, NonNullable<CheckFailure['step']>>; assertions: Record<string, string>; flaked: string[]; loads: Record<string, HostLoad>; steps: Record<string, NonNullable<CheckFailure['steps']>> }> {
  const cases = checks.filter(check => check.startsWith('e2e:'));
  const tests = checks.includes('affected') ? files : checks.filter(check => check.startsWith('test:')).map(check => check.slice(5));
  const environments = await gateEnvironments(reads, commit, cases, trusted());
  const runCases = cases.filter(proof => !(proof in environments.unknown) && !environments.untrusted.includes(proof));
  const trial = (origins: Record<string, string>, skipped: readonly string[]) => {
    const proofs = runCases.filter(proof => !skipped.includes(proof));
    // GY-5144: an e2e-only gate trial (such as an e2e-catalog local lane or an e2e rerun) has no test checks to run, so skip selection instead of overwriting its phase/step with "selection".
    const e2eOnly = cases.length > 0 && !checks.includes('affected') && tests.length === 0;
    return reads.trial(commit, tests, { key: gateKey, type: 'chore', criteria: proofs.length ? [{ id: 'AC-1', text: 'The batch gate cases pass', proofs }] as Work['criteria'] : [], reason, ...(Object.keys(origins).length ? { environments: origins } : {}), ...(localOnly ? { localOnly: true } : {}), ...(rerun ? { rerun: true } : {}), ...(e2eOnly ? { boundOnly: true } : {}), ...(trialHost ? { trialHost, sweep: true } : {}) }, trusted() ?? undefined, onStep, undefined, undefined, undefined, signal, timeoutMs);
  };
  // GY-3296: an environment wait or fault throws for the gate, which retries; the diagnostics (`skipFaults`)
  // leave that environment's cases out and run the rest, so an outage never reruns the whole suite.
  const run = await inNamedEnvironments(environments, commit, skipFaults, trial);
  await recordGateE2eRuns(reads, commit, run.e2e);
  const failed = [...Object.keys(environments.unknown), ...(run.build === 'fail' ? ['build'] : []), ...(run.e2e ?? []).filter(caseFailed).map(entry => entry.proof), ...run.tests.failed.map(file => `test:${file}`)];
  // GY-3305: a failing test check keeps its own identity in the record's detail — the browser
  // suite's failing spec, test and error from the trial's verdict — and one whose run named no
  // failing test says so explicitly: teardown warnings can neither crowd it out of the tail nor
  // pass for a diagnosis that was never made.
  const testDetail = run.failingCase ?? (run.tests.failed.length ? 'the run named no failing test or error: nothing in its output establishes a cause' : null);
  const details = Object.fromEntries([
    ...Object.entries(environments.unknown),
    ...(run.build === 'fail' && run.failingCase ? [['build', run.failingCase]] : []),
    ...Object.entries(caseDetails(run.e2e ?? [])),
    // GY-5550: every failing file keeps its own assertion; a later browser spec's error is otherwise cut from the shared tail.
    ...run.tests.failed.flatMap((file, index) => { const detail = index === 0 ? testDetail : run.assertions?.[file]; return detail ? [[`test:${file}`, detail]] : []; }),
  ]);
  const logTail = (run.logTail ?? '').split('\n').filter(line => line.trim()).slice(-outputLines);
  const outputs = { ...caseOutputs(run.e2e ?? []), ...Object.fromEntries(failed.filter(check => !check.startsWith('e2e:') && logTail.length).map(check => [check, logTail])) };
  const matchingFailed = failed.filter(check => checks.includes(check) || (check.startsWith('test:') && checks.includes('affected')));
  const currentMachines = machines?.(), caseHosts = new Map((run.e2e ?? []).map(entry => [entry.proof, entry.host]));
  const loads = Object.fromEntries(matchingFailed.map(check => [check, hostLoadFor(check.startsWith('e2e:') ? caseHosts.get(check) : undefined, currentMachines)]));
  // GY-5289: the cases and test files this run executed and passed; a crashed test group names none.
  const passed = [...(run.build === 'pass' && checks.includes('build') ? ['build'] : []), ...(run.e2e ?? []).filter(entry => !caseFailed(entry)).map(entry => entry.proof),
    ...(run.groups ?? []).filter(group => group.status === 0 || (group.failed.length && !group.signal)).flatMap(group => group.files).filter(file => !run.tests.failed.includes(file)).map(file => `test:${file}`)];
  // GY-5600: each failing case's failing step as its runner named it, for the gate's outcome.
  const step = Object.fromEntries((run.e2e ?? []).flatMap(entry => caseFailed(entry) && entry.failedStep ? [[entry.proof, entry.failedStep]] : []));
  // GY-5608: each failing case's failing steps with the test files they run.
  const steps = Object.fromEntries((run.e2e ?? []).filter(entry => caseFailed(entry) && entry.failedSteps?.length).map(entry => [entry.proof, entry.failedSteps!]));
  return { failed: matchingFailed, passed: passed.filter(check => !failed.includes(check)), details, outputs, step,
    assertions: run.assertions ?? {}, flaked: run.flaked?.files ?? [], loads, steps };
}

/** Resolve named environments at the trusted base; undeclared cases fail, newly declared cases wait (GY-3296). */
async function gateEnvironments(reads: MergeWriterReads, commit: string, cases: readonly string[], base: string | null) {
  const none = { named: new Map<string, string[]>(), unknown: {} as Record<string, string>, untrusted: [] as string[], definitions: {} as Record<string, AppEnvironment>, cwd: null as string | null, lifecycle: null as ReturnType<typeof loopLifecycle> | null };
  const git = reads.git, gate = reads.gate;
  if (!git || !gate || !cases.length) return none;
  // One grep names the few case files that declare any environment; only those are read.
  const declaring = lines(await git(['grep', '-l', '"environment"', commit, '--', 'e2e/cases/']).catch(() => ''))
    .map(line => line.slice(line.indexOf(':') + 1)).filter(path => cases.includes(`e2e:${path.slice('e2e/cases/'.length, -'.json'.length)}`));
  const wanted = new Map<string, string[]>();
  for (const path of declaring) {
    let name = localEnvironment;
    try { name = JSON.parse(await git(['show', `${commit}:${path}`])).environment ?? localEnvironment; } catch { /* the trial names a case that does not parse */ }
    if (name !== localEnvironment) wanted.set(name, [...wanted.get(name) ?? [], `e2e:${path.slice('e2e/cases/'.length, -'.json'.length)}`]);
  }
  if (!wanted.size) return none;
  const show = (at: string) => readConfigWithName(file => git(['show', `${at}:${file}`])).catch(() => null);
  const baseShown = base ? await show(base) : null;
  const commitShown = await show(commit);
  const declarationFile = commitShown?.file ?? baseShown?.file ?? configFile;
  const definitions = baseShown ? declaredEnvironments(baseShown.value) : {};
  const atCommit = declaredEnvironments(commitShown?.value ?? null);
  const result = { ...none, named: new Map<string, string[]>(), definitions };
  for (const [name, proofs] of wanted) {
    if (definitions[name]) result.named.set(name, proofs);
    else if (atCommit[name]) result.untrusted.push(...proofs);
    else for (const proof of proofs) result.unknown[proof] = `case ${proof.slice(4)} names environment "${name}", which ${declarationFile} e2e.environments does not declare: declare it with up and down commands, or remove "environment" to run on local`;
  }
  if (result.named.size) {
    result.cwd = await trustedCheckout(git, gate.root, base!);
    result.lifecycle = gate.environments ?? loopLifecycle(environmentStatePath(gate.root), () => join(installSecretsDirectory(gate.root), environmentSecretsFile));
  }
  return result;
}

/**
 * GY-3296: each named environment `gateEnvironments` resolved for `commit` is provisioned around
 * `trial`, the next inside the one before, each handing its URL to its own cases (`origins`, by case
 * id) and torn down after. An environment wait or fault throws; with `skipFaults` (the diagnostics)
 * that environment's cases are left out instead (`skipped`) and the rest run.
 */
async function inNamedEnvironments(environments: Awaited<ReturnType<typeof gateEnvironments>>, commit: string, skipFaults: boolean,
  trial: (origins: Record<string, string>, skipped: readonly string[]) => Promise<MergeTrialRun>): Promise<MergeTrialRun> {
  const named = [...environments.named];
  const nest = async (index: number, origins: Record<string, string>, skipped: readonly string[]): Promise<MergeTrialRun> => {
    if (index === named.length) return trial(origins, skipped);
    const [name, proofs] = named[index]!;
    try {
      return await environments.lifecycle!.use(name, environments.definitions[name]!, commit, environments.cwd!,
        url => nest(index + 1, { ...origins, ...Object.fromEntries(proofs.map(proof => [proof.slice(4), url])) }, skipped),
        run => !(run.e2e ?? []).some(entry => proofs.includes(entry.proof) && (entry.failed > 0 || entry.executed === 0)));
    } catch (error) {
      if (!skipFaults || !(error instanceof EnvironmentFault) || error.environment !== name) throw error;
      return nest(index + 1, origins, [...skipped, ...proofs]);
    }
  };
  return nest(0, {}, []);
}

/** `entries`' merges reverted one after another onto `tip`: the last revert commit, or the first revert that does not apply and where. */
async function revertOnto<T extends { sha: string; before: string; subject: string }>(git: NonNullable<MergeWriterReads['git']>, tip: string, entries: readonly T[]): Promise<{ sha: string } | { entry: T; at: string; conflict: string[] }> {
  let current = tip;
  for (const entry of entries) {
    const revert = await revertMergeCommit(git, { mergeSha: entry.sha, before: entry.before, baseTip: current, subject: entry.subject });
    if ('conflict' in revert) return { entry, at: current, conflict: revert.conflict };
    current = revert.revertSha;
  }
  return { sha: current };
}

/** The cycle the gate step runs under, as the control plane's fault reporter reads it (GY-5085); a hand-built cycle without a config has no upstream rule and files host causes into its own install. */
type GateCycle = Pick<Cycle, 'state' | 'effects' | 'snapshot' | 'now' | 'log'> & Partial<Pick<Cycle, 'config'>>;

/** The gate's ports over the merge writer's reads; `state` is the loop's, which holds its merge pushes during a revert and keeps a revert record the control plane did not take; `cycle` is the one the step runs under. */
export function batchGatePorts(reads: MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> }, work: readonly Work[], trusted: () => string | null = () => null, state?: DaemonState, cycle?: GateCycle): GatePorts & { diagnose: DiagnosePort } {
  const git = reads.git;
  // GY-3973: the work a run holds predates its own filings, so an item these ports filed is open to them until a later cycle's work says otherwise.
  const filed = new Set<string>();
  const anotherRepository = reads.gate?.repository.toLowerCase() !== mainworksRepository;
  const file = async ({ refile, host, ...input }: Parameters<GatePorts['file']>[0]) => {
    // GY-5085: a host cause on another repository's install is Mainworks's to hear of, never that repository's work. It goes through the
    // reporter the control plane's own faults use (GY-3233): filed once to the upstream install, else one standing attention line. The
    // reporter's row decides when a refused filing is asked again, so the gate's record never dedups it (faultDedup below).
    if (host && cycle?.config && anotherRepository) {
      await reportFault({ state: cycle.state, effects: cycle.effects, log: cycle.log, snapshot: cycle.snapshot, config: cycle.config, clock: cycle.now() },
        gateFiledItem(input, reads.baseBranch, mainworksRepository), `${host.found} Fix: ${host.fix}`);
      return { item: null };
    }
    const ref = trusted() ?? `refs/remotes/origin/${reads.baseBranch}`;
    const capabilities = await readProjectCapabilities(git, ref).catch(() => undefined);
    const repository = reads.gate?.repository ?? '';
    const result = await fileLoopFault(
      { work, now: reads.now(), createWork: reads.createWork, note: reads.note },
      input.hotfix ? heldRevertItem(input, input.hotfix, reads.baseBranch, repository, capabilities) : gateFiledItem(input, reads.baseBranch, repository, capabilities),
      input.description,
      // A recurrence after a done item goes under a key naming that item: the store holds the bare key for it.
      refile ? `${input.key}:${refile}` : input.key,
      !!refile,
    ).catch(error => {
      // The work a run holds can predate an item it never filed: the plane's own refusal names the open item that already has the title.
      const open = itemAlreadyFiled(error);
      if (!open) throw error;
      return { action: 'filed' as const, item: open.key };
    });
    if (result.action === 'filed' && result.item) filed.add(result.item);
    return { item: result.action === 'unwired' ? null : result.item };
  };
  const seen = { assertions: {} as Record<string, string>, flaked: new Set<string>(), steps: {} as Record<string, string | null>, failures: {} as Record<string, CheckFailure>, loads: {} as Record<string, HostLoad> };
  const machines = () => reads.machines?.() ?? state?.hosts ?? [];
  const catalog = async (commit: string) => {
    // GY-3336: a repository with no e2e/cases directory — a fresh install of a repository Mainworks
    // has never gated — answers an empty catalog, not a failing gate: `ls-tree COMMIT:e2e/cases`
    // errors "Not a valid object name" on a path the commit does not hold.
    let ids: string[];
    try { ids = lines(await git(['ls-tree', '--name-only', `${commit}:e2e/cases`])).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)); }
    catch { return []; }
    if (!ids.length) return [];
    // GY-4519: gate runs never read the install's secrets, so cases declaring a non-empty secrets
    // list cannot pass here and run in release / post-deploy runs instead.
    const candidates = lines(await git(['grep', '-l', '"secrets"', commit, '--', 'e2e/cases/']).catch(() => ''))
      .map(line => line.slice(line.indexOf(':') + 1))
      .filter(path => path.startsWith('e2e/cases/') && path.endsWith('.json') && !path.slice('e2e/cases/'.length).includes('/'));
    const withheld = new Set<string>();
    for (const path of candidates) {
      try {
        const parsed = JSON.parse(await git(['show', `${commit}:${path}`]));
        if (Array.isArray(parsed?.secrets) && parsed.secrets.length > 0) withheld.add(path.slice('e2e/cases/'.length, -'.json'.length));
      } catch { /* a case that does not parse stays in the catalog so the gate reports it */ }
    }
    return withheld.size ? ids.filter(id => !withheld.has(id)) : ids;
  };
  // git grep exits 1 when no file has a non-blank line.
  const countNonBlankLines = (commit: string, directory: string) => git(['grep', '-I', '-c', '[^[:space:]]', commit, '--', directory]).then(
    out => lines(out).reduce((total, line) => total + (Number(line.slice(line.lastIndexOf(':') + 1)) || 0), 0),
    error => { if ((error as { status?: unknown })?.status === 1) return 0; throw error; });
  // GY-3199: only the install gating Mainworks itself publishes refs/mainworks/verified — under either official repository name (GY-5888), as its tag does; GY-5364: any repository with delivery.integrationBranch fast-forwards its base branch on every verified commit.
  const pushVerified = reads.gate && isReleaseRepository(reads.gate.repository) && reads.pushVerified ? reads.pushVerified : null;
  const fastForwardBase = reads.fastForwardBase ?? null;
  const publish = fastForwardBase || pushVerified
    ? async (commit: string) => {
        if (fastForwardBase) await fastForwardBase(commit);
        if (pushVerified) await pushVerified(commit);
      }
    : undefined;
  return {
    now: reads.now,
    fetch: reads.fetch,
    ...(publish ? { publish } : {}),
    codeSize: async commit => {
      const source = await countNonBlankLines(commit, 'src');
      const tests = await countNonBlankLines(commit, 'tests');
      return source === 0 && tests === 0 ? null : { source, tests };
    },
    landings: async (from, to) => serveLandings(await serveRangeCommits(git, from, to), work),
    files: async (from, to) => lines(await git(['diff', '--name-only', from, to])),
    testScope: (commit, test) => scopeOf(git, commit, [test]),
    git,
    item: key => work.find(entry => entry.key === key),
    catalog,
    core: commit => releaseCore(file => git(['show', `${commit}:${file}`])).catch(() => []),
    seen,
    run: async (commit, checks, files, timeoutMs, signal, onStep, rerun, reason) => {
      const ran = await trialFailures(reads, commit, checks, files, timeoutMs, trusted, !!rerun, signal, onStep, false, !!rerun, machines, reason ?? (rerun ? 'diagnostics rerun' : 'batch gate check'));
      Object.assign(seen.assertions, ran.assertions);
      Object.assign(seen.loads, ran.loads);
      for (const file of ran.flaked) seen.flaked.add(file); for (const check of checks) if (check.startsWith('e2e:')) seen.steps[`${commit} ${check}`] = ran.details[check] ?? null; // GY-4900: each e2e check's failing step at its commit, so the gate tells a smoke step already failing on the verified commit from one the batch introduced
      for (const check of ran.failed) seen.failures[`${commit} ${check}`] = { detail: ran.details[check] ?? null, output: ran.outputs[check] ?? [], ...(ran.step[check] ? { step: ran.step[check] } : {}), ...(ran.steps[check] ? { steps: ran.steps[check] } : {}) };
      return ran.failed;
    },
    without: async (commit, reverted) => {
      const applied = await revertOnto(git, commit, reverted);
      return 'sha' in applied ? applied.sha : null;
    },
    // GY-4020: from main as it stands to the leased push, the merge writer's pushes on `state` wait for the revert.
    // GY-5046: before and while the trial runs, yield when main already reverts the culprit — no second push or re-land.
    revert: (landing, gated, check, prior = [], onStep, knownRed) => holdingMergePushes(state, landing.item.key, reads.now, async () => {
      const checkLanded = async (at: string): Promise<{ alreadyRevertedAt: string } | null> =>
        (await tipRevertsMerge(git, at, landing.sha)) ? { alreadyRevertedAt: at } : null;
      const yieldIfLanded = async () => checkLanded((await reads.fetch()).toLowerCase());
      // Merges may have landed while the gate ran: the revert goes onto main as it stands now.
      const tip = (await reads.fetch()).toLowerCase();
      const landed = await checkLanded(tip);
      if (landed) return landed;
      const all = [...prior, landing], applied = await revertOnto(git, tip, all);
      if (!('sha' in applied)) {
        const { entry, at, conflict } = applied, paths = conflict.slice(0, 20);
        return {
          held: `the revert of ${entry.item.key}'s merge ${entry.sha.slice(0, 12)} does not apply cleanly on ${at.slice(0, 12)}: ${paths.join(', ')}`,
          unapplied: { key: entry.item.key, mergeSha: entry.sha, at, paths },
        };
      }
      const current = applied.sha;
      // GY-5283: the revert's trial runs the build and the failing check alone, never the revert diff's test selection (on 12-07 one such trial
      // ran over 1 h 40 min holding every merge push); the next batch run verifies the reverted tip in full. A revert that removed what the
      // check tests — a case or test file the culprit added (GY-3409) — trials the build alone, so it never fails as missing. A `test:` check
      // naming no file is a run that failed without naming its file: nothing narrows to it, so its revert keeps the diff's own checks.
      const caseId = check.startsWith('e2e:') ? check.slice(4) : null, testFile = check.startsWith('test:') ? check.slice(5) : null;
      const holds = (at: string, path: string) => git(['cat-file', '-e', `${at}:${path}`]).then(() => true, () => false);
      const trialCheck = caseId ? caseId === featureMapCaseId || (await catalog(current)).includes(caseId) ? check : 'build'
        : !testFile || (await holds(current, testFile)) ? check : (await holds(landing.sha, testFile)) ? 'build' : undefined;
      const stop = new AbortController(), watchMs = reads.revertWatchMs ?? 20_000;
      let yielded: { alreadyRevertedAt: string } | null = null;
      const watch = (async () => {
        while (!stop.signal.aborted) {
          await new Promise<void>(resolve => {
            const t = setTimeout(resolve, watchMs);
            t.unref?.();
            stop.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
          });
          if (stop.signal.aborted) return;
          try {
            yielded = await yieldIfLanded();
            if (yielded) { stop.abort(); return; }
          } catch {
            // Transient fetch failure: keep watching on the next loop cycle.
          }
        }
      })();
      let pushed: Awaited<ReturnType<typeof trialAndPushRevert>>;
      // GY-5283: the trial runs the check itself, so it judges the reverted tip as the gate judged the batch (GY-4900): smoke failing there only at the
      // step the verified commit already fails is that known red — the one the batch was excused — not a break the revert missed.
      let trialled: MergeTrialRun | null = null;
      const atKnownStep = (entry: string) => entry === smokeProof
        && judgeSmoke(seen.steps?.[`${trusted()} ${smokeProof}`] ?? null, trialled?.e2e?.find(proof => proof.proof === entry)?.failingStep).known;
      const reportKnownRed = knownRed && (async (failing: readonly string[], output: string) => knownRed(failing.filter(entry => entry !== trialCheck || atKnownStep(entry)), output));
      try {
        // A case of the check that names a declared environment runs against one the gate provisions around the trial, as in its own runs (GY-3296).
        const trial: ServeRevertPorts['trial'] = async (sha, changed, item, options) => {
          const signal = options?.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
          const environments = await gateEnvironments(reads, sha, e2eProofsOf(item), trusted());
          trialled = await inNamedEnvironments(environments, sha, false, origins =>
            reads.trial(sha, changed, { ...item, reason: 'revert check', ...(Object.keys(origins).length ? { environments: origins } : {}) }, undefined, options?.onStep, undefined, undefined, undefined, signal));
          return trialled;
        };
        pushed = await trialAndPushRevert({
          trial,
          push: async (sha, baseTip) => {
            yielded = (await yieldIfLanded().catch(() => null)) ?? yielded;
            if (yielded || stop.signal.aborted) return 'rejected';
            // Stop watching before our own push so a tip check never races with or misreads our own revert.
            stop.abort();
            return reads.push(sha, baseTip);
          },
        }, { revertSha: current, baseTip: tip, culpritKey: landing.item.key, mergeSha: landing.sha, onStep, startMs: reads.revertStartMs,
          ...(trialCheck ? { check: trialCheck } : { files: lines(await git(['diff', '--name-only', tip, current])) }),
          ...(reportKnownRed ? { knownRed: reportKnownRed } : {}), buildErrors: buildErrorLines(failureLines(seen.failures[`${gated} build`])) });
      } catch (error) {
        stop.abort();
        await watch.catch(() => undefined);
        if (yielded) return yielded;
        throw error;
      } finally {
        stop.abort();
        await watch.catch(() => undefined);
      }
      // Yield only when main already held the revert before this push (trial aborted or leased push refused).
      if (yielded && ('held' in pushed || 'retry' in pushed)) return yielded;
      if ('held' in pushed) return { held: pushed.held };
      if ('retry' in pushed) return { retry: pushed.retry, ...(pushed.retry === baseStillFails ? { revertSha: current } : {}) };
      // GY-4068: the control plane judges a revert record against its checkout's refs/remotes/origin/<base>, which a push to an
      // explicit URL leaves where it was: main is fetched first, as a merge is before it is reconciled. A fetch that fails here
      // costs only the record below: the push already stands, and a refused record is owed to the loop.
      await reads.fetch().catch(() => null);
      const failingCase = check.startsWith('e2e:') ? check.slice(4) : null, failingReason = `the batch gate's check ${check} failed`;
      for (const entry of all) {
        const reland = relandItemFor(entry.item, { serve: gated, failingCase: failingCase ?? check, failingStep: null, failingReason, mergeSha: entry.sha, baseBranch: reads.baseBranch });
        // A build or test failure names no case: the re-land carries the original criteria alone.
        const filed = (await reads.createWork?.(failingCase ? reland : { ...reland, criteria: entry.item.criteria.map(({ id, text, proofs }) => ({ id, text, proofs: [...proofs] })) }, `gate-reland:${entry.sha}`).catch(() => null))?.key ?? null;
        // GY-4068: the revert goes on the reverted item's ledger as a loop serve revert's does (settleServeRevertFlight), so the flow numbers count it.
        const receipt = { serve: gated, mergeSha: entry.sha, revertSha: current, reland: filed, failingCase: failingCase ?? check, failingStep: null, failingReason, at: new Date(reads.now()).toISOString() };
        // The push already stands, so the run goes on whatever the control plane answers; a record it does not take is owed to the loop, which writes it again.
        await reads.record(entry.item, { kind: 'serve-revert', outcome: 'reverted', reason: null, ...receipt }).catch(() => oweServeRevertRecord(state, { culprit: entry.item.key, ...receipt }));
      }
      // The check itself is no known red to report: the batch's break was the gate's verdict, and this revert answered it.
      const reported = 'knownRed' in pushed ? pushed.knownRed?.filter(entry => entry !== trialCheck) : undefined;
      return { revertSha: current, ...(reported?.length ? { knownRed: reported } : {}) };
    }),
    file,
    // GY-5085: a host cause sent upstream, or raised as a line, is reported on each run that hits it: the reporter's standing row keeps it to one.
    faultDedup: key => work.some(item => item.faultKey === key) || (!!cycle?.config && anotherRepository && key.startsWith('host-cause:')),
    // GY-3973: an item the cycle's work lists is open until it is done; a closed one is not listed at all.
    open: item => filed.has(item) || work.some(entry => entry.key === item && entry.stage !== 'done'),
    flaky: check => openFlakyItem(work, check)?.key ?? null,
    machines,
    // The full suite (a package.json change selects every test) — or, for a post-verify sweep, the tests the change since `since` affects — and the whole catalog, each its own trial so the catalog's time is its own; then, daily, the preview cases in a repository that holds them.
    diagnose: async (commit, since, stop) => {
      // GY-5795: the sweep and the daily run are one heavy job at the lowest priority: one build-machine slot, taken only when no merge trial,
      // release check or waiting Builder check could take it; their suite runs whole there and their catalog in parts on it, so no test shard
      // lands on this machine. With no build machine ready they run here as before.
      const slots = setting(slotsDirectoryVariable), project = setting(projectVariable);
      // A move mid-catalog waits no longer than the catalog's own limit.
      const take = (hosts?: readonly string[]) => {
        const signal = hosts ? AbortSignal.any([AbortSignal.timeout(gateLimitMs), ...(stop ? [stop] : [])]) : stop;
        return takeSweepSlot(slots!, project, { ...(signal ? { signal } : {}), ...(hosts ? { hosts } : {}) }).catch((error: unknown) => { if (signal?.aborted) return null; throw error; });
      };
      let sweep = slots ? await take() : null;
      // The held slot moves to another ready build machine when its own went away: the old one goes back first, so the sweep never holds two.
      const move = async (hosts: readonly string[]) => { sweep?.release(); sweep = null; sweep = await take(hosts); if (sweep) slotsOfSweep!.host = sweep.host; return !!sweep; };
      const slotsOfSweep = sweep && slots ? { host: sweep.host, more: () => takeSweepSlot(slots, project, { once: true, extra: true }), yielding: () => sweepExtraShouldYield(slots), move, ...(stop ? { stop } : {}) } : slots ? null : undefined;
      try {
        // GY-3779: a trial that crashes or times out is that check's failure, not the run's end: the
        // catalog and onboarding still run and the day's run is recorded. GY-5448: a stopped sweep's trial found nothing.
        const crashed = (check: string, error: unknown): CatalogRun => stop?.aborted ? { failed: [], details: {}, outputs: {} } : { failed: [check], details: { [check]: message(error) } as Record<string, string>, outputs: {} as Record<string, string[]> };
        const survive = (check: string, run: Promise<CatalogRun>): Promise<CatalogRun> => run.catch((error: unknown) => crashed(check, error));
        // GY-5870: a catalog part whose trial timed out in its tests gave none of its cases a verdict: each is named as never ran with the timeout as its
        // part's context on the machine it ran on, never as a failing e2e-catalog case. Any other end of its trial is the catalog's own failure.
        const catalogPart = (group: readonly string[], host: string | undefined, run: Promise<CatalogRun>): Promise<CatalogRun> => run.catch((error: unknown) =>
          !stop?.aborted && error instanceof TrialTimeoutError && error.phase === 'tests' ? neverRanRun(group, `its part on ${host ?? 'this machine'}: ${message(error)}`) : crashed('e2e-catalog', error));
        if (stop?.aborted) return { failed: [], passed: [], details: {}, outputs: {}, catalogMs: 0 };
        const suite = await survive(since ? 'affected-tests' : 'full-suite', trialFailures(reads, commit, ['build', 'affected'], since ? lines(await git(['diff', '--name-only', since, commit])) : ['package.json'], gateLimitMs, trusted, false, stop, undefined, false, false, machines, since ? 'affected tests' : 'full suite', sweep?.host));
        if (stop?.aborted) return { ...suite, catalogMs: 0 };
        const held = await catalog(commit), cases = held.map(id => `e2e:${id}`), started = reads.now();
        // GY-3874: the whole catalog, sharded across the ready test machines and this one, within the 45-minute limit.
        const { failed, passed = [], details, outputs, loads, shards } = cases.length ? await shardedCatalog(reads, commit, cases, started + gateLimitMs,
          (group, host) => catalogPart(group, host, trialFailures(reads, commit, group, [], gateLimitMs, trusted, true, stop, undefined, !host, false, machines, 'catalog sweep', host)), machines,
          slotsOfSweep) : { failed: [], passed: [], details: {}, outputs: {}, loads: {}, shards: [] }, catalogMs = reads.now() - started;
        const previews = reads.gate?.previews;
        const previewCases = since || !servedPreviewCases.some(id => held.includes(id)) ? []
          : previews ? await previews(commit) : notCovered(commit, new Date(reads.now()).toISOString(), 'this loop runs no served preview cases');
        // GY-3747: a repository holding the onboarding case times a fresh repository to its first merge.
        const onboarding = !since && held.includes(onboardingCase) ? await reads.gate?.onboarding?.(commit) : undefined;
        // GY-3305: the suite trial's details ride with the catalog's — a failing test check (the browser
        // suite among them) keeps its identity whichever trial named it.
        return { failed: [...new Set([...suite.failed, ...failed])], passed: [...suite.passed ?? [], ...passed], catalogMs, shards, previewCases, ...(onboarding ? { onboarding } : {}), details: { ...suite.details, ...details }, outputs: { ...suite.outputs, ...outputs }, loads: { ...suite.loads, ...loads } };
      } finally { (sweep as { release(): void } | null)?.release(); }
    },
  };
}

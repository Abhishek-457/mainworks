// GY-3283: a worker's `mainworks check NAME` runs on the host, as the merge trial runs that check:
// the same image, Compose services and MAINWORKS_SERVICE_* variables, under the trial load cap.
// The worker sandbox never gets Docker; it gets the check's output and whether it passed.
// GY-4908: `mainworks check trial` runs the whole head as its merge trial would, on a build machine,
// without stopping at the first failure; it records no proof and the merge trial still decides.
// GY-5591: a priority-0 item's check does not wait for the release check; a priority 1-3 item's still does.
// GY-5609: a pass is what the build gate wants on the submitted head; the check also runs the release cases the head reaches.
import { posix } from 'node:path';
import { defaultChildRun } from '../child-runner.js';
import { loadCaseFromGit, parseCase } from '../e2e/case.js';
import { countCaseSteps } from '../e2e/runner.js';
import { runTrial } from './trial.js';
import { trialHiddenPaths } from './trial-environment.js';
import { workerVerificationTimeoutMs } from './worker-verification.js';
import { checkProofsOf, criterionProofs, e2eProofsOf, proofTestFiles, runMergeTrial } from './executor.js';
import { gateRecordPath, readGateRecord } from '../batch-gate.js';
import { clearBuilderWait, enqueuePriorityBuilder, heavyJobsDirectory, projectVariable, readMachines, tryTakeIdleHostTrialSlot, tryTakeOffloadHostTrialSlot } from '../master/verification-slots.js';
import { setting } from '../setting.js';
import { machineName } from '../model/machine-load.js';
import { HostGoneError } from '../shard-placement.js';
import type { Work } from '../model.js';
import { readConfig } from '../model/repository-policy.js';
import { defaultBuilderCheckBudgetMinutes } from '../master/profiles.js';

export interface WorkerCheckResult { check: string; head: string; passed: boolean; output: string }
export interface BuilderTrialResult {
  head: string; host: string; passed: boolean; failures: string[]; output: string;
  /** GY-5786: the e2e cases the budget kept this check from starting, as `e2e:NAME`: the merge trial of this head runs them. */
  deferred?: string[];
  /** GY-5786: each case that failed and passed on its retry inside this check, with the step that failed: flaky, so no failure. */
  flaky?: string[];
  /** GY-5786: total defined steps vs distinct independent commands across all selected e2e cases of this check. */
  steps?: { defined: number; distinct: number };
}

/** The head's own changes since it left the base branch: a check that selects its files selects them as the trial would. */
async function headChanges(root: string, baseBranch: string, head: string) {
  const git = async (...args: string[]) => (await defaultChildRun('git', ['-C', root, ...args])).trim();
  const baseTip = await git('merge-base', `refs/remotes/origin/${baseBranch}`, head).catch(() => git('merge-base', baseBranch, head));
  return { baseTip, changedFiles: (await git('diff', '--name-only', '--no-renames', baseTip, head)).split('\n').filter(Boolean) };
}

export async function runWorkerCheck(input: { root: string; base: string; baseBranch: string; key: string; head: string; check: string; trial?: typeof runTrial; onHost?: (host?: string) => void; signal?: AbortSignal }): Promise<WorkerCheckResult> {
  const { baseTip, changedFiles } = await headChanges(input.root, input.baseBranch, input.head);
  const label = `worker verification ${input.key}: check ${input.check}`, directory = heavyJobsDirectory();
  // GY-5147: while this machine's one-minute load is at or over its cores, the check takes a ready, cool test machine's free trial slot, as a merge trial does, and runs whole there; without one it runs here.
  const machine = await tryTakeOffloadHostTrialSlot(directory, label, setting(projectVariable));
  if (machine) input.onHost?.(machine.host);
  // GY-3447: a worker's own check takes no host heavy-job slot; the trial load cap bounds it. GY-3446: under a host strict cap it does,
  // and GY-3526: only while its tests run on this machine — its shards on other hosts hold none, so a merge trial or the gate can start.
  try {
    const verdict = await (input.trial ?? runTrial)({
      root: input.root, base: input.base, mergeSha: input.head, baseTip, changedFiles, timeoutMs: workerVerificationTimeoutMs,
      key: input.key, retries: 0, secretScan: false, only: input.check, hidden: trialHiddenPaths(undefined), localSlot: label,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(machine ? { trialHost: machine.host, slotsDirectory: directory } : {}),
    });
    const passed = verdict.build === 'pass' && verdict.tests.failed.length === 0;
    return { check: input.check, head: input.head, passed, output: verdict.logTail };
  } finally { machine?.release(); }
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(done => {
  if (signal?.aborted) { done(); return; }
  const onAbort = () => { clearTimeout(timer); done(); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); done(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** How a file names `file`: its path, and for code its path up to the extension, as an import does. */
const namings = (file: string) => [file, ...(/\.[cm]?[jt]sx?$/.test(file) ? [`${file.replace(/\.[cm]?[jt]sx?$/, '')}.`] : [])];

/**
 * GY-5609: the release check's core cases (`gate.core`) a head reaches, as the head defines them: a case reached has a command
 * step (in its file, its `<case>.d/` step files or pins) that names a changed file, or names a test file that reads or imports one.
 */
export async function reachedReleaseCases(root: string, head: string, changedFiles: readonly string[]): Promise<string[]> {
  const git = (...args: string[]) => defaultChildRun('git', ['-C', root, ...args]);
  const core: string[] = await readConfig(file => git('show', `${head}:${file}`)).then(text => JSON.parse(text).gate?.core ?? [], () => []);
  if (!core.length || !changedFiles.length) return [];
  // One read of every core case file and step file (`HEAD:PATH\0LINE` per line), as casesAt reads them.
  const listed = await git('-c', 'grep.lineNumber=false', '-c', 'grep.column=false', 'grep', '--null', '--no-color', '-I', '-e', '', head, '--',
    ...core.flatMap(id => [`e2e/cases/${id}.json`, `e2e/cases/${id}.d/*.json`])).catch(() => '');
  const files = new Map<string, string>();
  for (const line of listed.split('\n')) {
    const at = line.indexOf('\0'), path = line.slice(head.length + 1, at);
    if (at > 0) files.set(path, `${files.get(path) ?? ''}${line.slice(at + 1)}\n`);
  }
  const runs = new Map(core.map(id => [id, [...files].filter(([path]) => path === `e2e/cases/${id}.json` || path.startsWith(`e2e/cases/${id}.d/`)).flatMap(([, text]) => {
    try { const value = JSON.parse(text); return value.pin ? [value.pin as string] : (Array.isArray(value) ? value : value.steps ?? [value]).filter((entry: { kind?: string }) => entry.kind === 'command').map((entry: { run: string }) => entry.run); }
    catch { return []; }
  })]));
  const testsOf = (run: string) => run.match(/\btests\/[\w./-]+\.test\.[cm]?[jt]sx?/g) ?? [];
  const tests = [...new Set([...runs.values()].flat().flatMap(testsOf))];
  // One search per test directory for any changed file its tests read or import, by its repository path or relative to the test (`./helpers/x.js`).
  const relative = (from: string, file: string) => { const path = posix.relative(from, file); return path.startsWith('../') ? path : `./${path}`; };
  const reading = new Set((await Promise.all([...new Set(tests.map(test => posix.dirname(test)))].map(async directory => {
    const texts = changedFiles.flatMap(file => [...namings(file), ...namings(relative(directory, file))]);
    return (await git('grep', '-l', '-F', ...texts.flatMap(text => ['-e', text]), head, '--', ...tests.filter(test => posix.dirname(test) === directory)).catch(() => ''))
      .split('\n').filter(Boolean).map(line => line.slice(head.length + 1));
  }))).flat());
  return core.filter(id => runs.get(id)!.some(run => changedFiles.some(file => namings(file).some(text => run.includes(text))) || testsOf(run).some(test => reading.has(test))));
}

const singleTestCommand = /^(?:npm[ \t]+run[ \t]+test:browser[ \t]+--[ \t]+(browser-tests\/[\w./-]+\.spec\.[cm]?[jt]sx?)|node[ \t]+(?:--import[ \t]+tsx[ \t]+)?(?:tests\/helpers\/run-tests\.ts|--test)[ \t]+(tests\/[\w./-]+\.test\.[cm]?[jt]sx?))$/;
const safeCaseId = /^[a-z0-9][a-z0-9._-]*$/;

/** GY-5839: the one test or browser spec an e2e case explicitly wraps at `commit` (one whole-file command step, no `.d/` drop-ins, no filter). */
async function explicitCaseTestFile(root: string, commit: string, id: string): Promise<string | null> {
  if (!safeCaseId.test(id) || id.includes('..') || !/^[0-9a-f]{7,40}$/i.test(commit)) return null;
  const git = (...args: string[]) => defaultChildRun('git', ['-C', root, ...args]);
  const file = `e2e/cases/${id}.json`;
  let source: string;
  try { source = await git('show', `${commit}:${file}`); } catch { return null; }
  let parsed: ReturnType<typeof parseCase>;
  try { parsed = parseCase(file, source); } catch { return null; }
  if (parsed.steps.length !== 1 || parsed.steps[0]!.kind !== 'command') return null;
  let dropInList: string;
  try { dropInList = await git('ls-tree', '--name-only', commit, '--', `e2e/cases/${id}.d/`); } catch { return null; }
  if (dropInList.split('\n').some(line => line.trim().endsWith('.json'))) return null;
  const match = singleTestCommand.exec(parsed.steps[0]!.run.trim());
  const testFile = match?.[1] ?? match?.[2] ?? null;
  return testFile && !testFile.includes('..') ? testFile : null;
}

/** GY-5799, GY-5839: the checks main's latest release check saw fail, plus any single test file an e2e case explicitly wraps at its recorded commit (never guessed by basename). */
async function knownRedOnMain(root: string): Promise<Set<string>> {
  const record = readGateRecord(gateRecordPath(root)), known = new Set<string>();
  const cases = new Map<string, Set<string>>();
  const note = (check: string, commit?: string | null) => {
    known.add(check);
    if (check.startsWith('e2e:') && commit) {
      const id = check.slice(4), commits = cases.get(id) ?? new Set<string>();
      commits.add(commit);
      cases.set(id, commits);
    }
  };
  for (const [check, failed] of Object.entries(record?.results?.[record.verified ?? ''] ?? {})) if (failed) note(check, record?.verified);
  for (const [check, failure] of Object.entries(record?.diagnosticFailures ?? {})) note(check, failure.commit ?? record?.verified);
  for (const entry of record?.journeysRed ?? []) note(entry.check, entry.commit ?? record?.verified);
  for (const [id, commits] of cases) {
    for (const commit of commits) {
      const file = await explicitCaseTestFile(root, commit, id);
      if (file) known.add(`test:${file}`);
    }
  }
  return known;
}

export async function runBuilderTrial(input: { root: string; base: string; baseBranch: string; head: string; work: Pick<Work, 'key' | 'criteria'> & Partial<Pick<Work, 'priority'>>;
  trial?: typeof runMergeTrial; slots?: string; pollMs?: number; onWait?: (line: string) => void; onHost?: (host?: string) => void;
  trialCap?: number | null | (() => number | null);
  /** GY-5786: the check's budget in milliseconds from the start of its run: no e2e case starts once it is spent. The default 5 minutes when absent. */
  budgetMs?: number;
  /** GY-5555: aborted when the item closes or its lease ends: the check stops and frees its slots. */ signal?: AbortSignal }): Promise<BuilderTrialResult> {
  const { root, head, work } = input, directory = input.slots ?? heavyJobsDirectory(), label = `builder trial check ${work.key}`;
  // GY-5609: with no build machine the check runs nothing and passes its head, so the build gate does not refuse every head: the merge trial alone checks it, as before.
  if (!readMachines(directory)?.some(machine => !machine.local)) return { head, host: '', passed: true, failures: [], output: 'This install has no build machine, so check trial runs nothing: the merge trial alone checks this head.' };
  // GY-5794: the limit counts from when a build machine starts the check; waiting for one never uses it up.
  let deadline = Infinity;
  const readCap = () => typeof input.trialCap === 'function' ? input.trialCap() : (input.trialCap ?? null);
  // GY-5591: a priority-0 item's check (the fix for a red main) does not wait for the release check's first claim on trial slots.
  const ahead = work.priority === 0;
  const waited = new Set<string>();
  const notify = (reason: 'drain' | 'gate' | 'first' | 'trialCap' | 'busy', detail?: { cap: number; active: number }) => {
    if (waited.has(reason)) return;
    waited.add(reason);
    if (reason === 'trialCap' && detail) input.onWait?.(`waiting for a trial slot: trialCap (${detail.cap}) is reached by ${detail.active} running trial${detail.active === 1 ? '' : 's'}`);
    else if (reason === 'gate') input.onWait?.('waiting for the release check: it has first claim on trial slots');
    else if (reason === 'first') input.onWait?.('waiting for a free build machine: a priority-0 fix goes first');
    else if (reason === 'drain') input.onWait?.('waiting for a free build machine: heavy work is drained');
    else input.onWait?.('waiting for a free build machine: merge trials go first');
  };
  // GY-4952: count toward trialCap with merge trials and yield to the batch gate and waiting merge trials; GY-5591: a priority-0 item's check yields to everything but the batch gate; GY-5818: while one waits, every other Builder check yields to it.
  // GY-4969: the check holds its build-machine slot only while it runs there; it says so, and gives the slot up on any wait.
  // GY-5860: a check taking back its build machine ends when that machine is away: a retryable error that gives up its place in the queue, so other checks go on.
  const gone = (host?: string) => {
    if (host && !readMachines(directory)?.some(machine => !machine.local && !machine.away && machine.cores && machineName(machine.name) === machineName(host)))
      throw new HostGoneError(machineName(host));
  };
  const take = async (host?: string) => {
    const project = setting(projectVariable);
    try {
      gone(host);
      let taken = await tryTakeIdleHostTrialSlot(directory, label, project, { trialCap: readCap(), onReason: notify, host, ahead });
      // GY-5818: a waiting priority-0 check holds a ticket every other Builder check yields to, so it takes the next freed slot.
      const ticket = !taken && ahead ? await enqueuePriorityBuilder(directory, project) : null;
      try {
        while (!taken) {
          input.signal?.throwIfAborted();
          if (Date.now() >= deadline) throw new Error('No build machine was free before the 55-minute limit: run check trial again later');
          await sleep(input.pollMs ?? 15_000, input.signal);
          input.signal?.throwIfAborted();
          gone(host);
          taken = await tryTakeIdleHostTrialSlot(directory, label, project, { trialCap: readCap(), onReason: notify, host, ahead });
        }
      } finally { ticket?.leave(); }
      const resumed = host !== undefined || waited.size > 0;
      waited.clear();
      if (resumed) input.onWait?.(`running on ${taken.host}`);
      return taken;
    } catch (error) {
      clearBuilderWait(directory, label, project);
      throw error;
    }
  };
  input.signal?.throwIfAborted();
  let held: Awaited<ReturnType<typeof take>> | null = await take();
  deadline = Date.now() + workerVerificationTimeoutMs;
  const host = held.host;
  input.onHost?.(host);
  // GY-5786: the check keeps to a budget, counted from here: no e2e case starts once it is spent. The case running finishes, and each case left is deferred to the merge trial.
  const caseDeadline = Date.now() + (input.budgetMs ?? defaultBuilderCheckBudgetMinutes * 60_000);
  const yieldHost = {
    release: (line: string) => { held?.release(); held = null; input.onWait?.(line); },
    retake: async () => { held?.release(); held = null; held = await take(host); },
  };
  try {
    const { baseTip, changedFiles } = await headChanges(root, input.baseBranch, head), proofs = criterionProofs(work), timeoutMs = Math.max(60_000, deadline - Date.now());
    // GY-5609: beside the item's own cases, the release cases its change reaches.
    const e2eProofs = [...new Set([...e2eProofsOf(work), ...(await reachedReleaseCases(root, head, changedFiles)).map(id => `e2e:${id}`)])];
    const git = (args: readonly string[]) => defaultChildRun('git', ['-C', root, ...args]);
    const selectedCases = (await Promise.all(e2eProofs.map(proof => loadCaseFromGit(git, head, `e2e/cases/${proof.slice(4)}.json`).catch(() => null)))).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const steps = selectedCases.length ? countCaseSteps(selectedCases) : undefined;
    // The deadline also ends any wait for this machine's slot, so the run never outlives its request holding the build machine.
    const run = await (input.trial ?? runMergeTrial)({
      root, base: input.base, mergeSha: head, baseTip, changedFiles, caches: 'results', timeoutMs, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(input.signal ? [input.signal] : [])]), key: work.key, retries: 0, secretScan: false,
      hidden: trialHiddenPaths(undefined), localSlot: label, trialHost: host, slotsDirectory: directory, keepGoing: true, caseDeadline, ahead, yieldHost, attribute: false,
      proofs, e2eProofs, checkProofs: checkProofsOf(work), proofFiles: [],
      discoverProofFiles: options => proofTestFiles(defaultChildRun, root, head, proofs, options),
    });
    const e2e = run.e2e ?? [], deferred = e2e.filter(entry => entry.deferred).map(entry => entry.proof), flaky = e2e.filter(entry => entry.flaky).map(entry => `e2e case ${entry.case}: ${entry.failingStep}`);
    const reportedE2e = new Set(e2e.map(entry => entry.proof));
    const failures = [
      ...(run.build === 'fail' ? [{ check: '', text: 'the install or build failed' }] : []),
      ...run.tests.failed.map(file => ({ check: `test:${file}`, text: `test ${file}${run.assertions?.[file] ? `: ${run.assertions[file]}` : ''}` })),
      ...e2e.filter(entry => !entry.deferred && (entry.failed || entry.missing || !entry.executed))
        .map(entry => ({ check: entry.missing || !entry.executed ? '' : `e2e:${entry.case}`, text: `e2e case ${entry.case}: ${entry.missing ? `the head has no e2e/cases/${entry.case}.json` : entry.failingStep ?? 'it did not run'}` })),
      ...(run.build === 'pass' ? Object.entries(run.proofs ?? {})
        .filter(([proof, counts]) => counts.executed === 0 && !reportedE2e.has(proof))
        .map(([proof, counts]) => ({ check: '', text: `${proof}: ${counts.reason ?? 'it did not run'}` })) : []),
    ];
    // GY-5799, GY-5839: a check main's latest batch gate already knows red never fails a Builder check; the check names it as already red on main.
    // A missing or unexecuted required check, or a failed build, has no check key, so it always fails even when its name appears known red.
    const known = failures.some(failure => failure.check) ? await knownRedOnMain(root) : new Set<string>();
    const alreadyRed = failures.filter(failure => known.has(failure.check)), remaining = failures.filter(failure => !known.has(failure.check)).map(failure => failure.text);
    return { head, host, passed: remaining.length === 0, failures: remaining, ...(deferred.length ? { deferred } : {}), ...(flaky.length ? { flaky } : {}), ...(steps?.defined ? { steps } : {}),
      output: alreadyRed.length ? [run.logTail.trimEnd(), ...alreadyRed.map(failure => `already red on main: ${failure.text}`)].filter(Boolean).join('\n') : run.logTail };
  } catch (error) { throw input.signal?.aborted ? input.signal.reason : error; } finally { held?.release(); }
}

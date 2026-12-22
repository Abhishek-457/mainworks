// Concern: the daily catalog's placement (GY-3874, GY-3974): its cases dealt into shards across the
// ready test machines and lanes on this machine, each shard's failures read back as gate checks.
import { readConfig } from '../model/repository-policy.js';
import { hostLoadFor, type CatalogShard, type HostLoad } from '../batch-gate.js';
import type { FlakeBurstMachine } from '../model/flake-burst.js';
import { declaredServeFromText, neverRanStep, type TrialE2eCase } from '../merge-writer/e2e-trial.js';
import { HostDroppedError, caseTestsRemoteable, localOnlyTestPattern, realFreeCores, servedApplication, type HostReading } from '../merge-writer/remote-shards.js';
import type { MergeWriterReads } from './cycle-merge-writer.js';
import { message } from './state.js';
import { machineName } from '../model/machine-load.js';

/** `passed`: the checks the run executed and passed (GY-5289). */
export type CatalogRun = { failed: string[]; passed?: string[]; details: Record<string, string>; outputs: Record<string, string[]>; loads?: Record<string, HostLoad> };
/** How many lines of a failure's output its diagnostic filing carries (GY-3265). */
export const outputLines = 80;
export const lines = (out: string) => out.split('\n').map(line => line.trim()).filter(Boolean);
/** An e2e case that failed, went missing or executed nothing. */
export const caseFailed = (entry: TrialE2eCase) => entry.failed > 0 || !!entry.missing || entry.executed === 0;
/** Each of `entries`' failing steps and last output lines, by proof (GY-3264, GY-3265). */
export const caseDetails = (entries: readonly TrialE2eCase[]): Record<string, string> =>
  Object.fromEntries(entries.filter(entry => entry.failingStep).map(entry => [entry.proof, entry.failingStep!]));
export const caseOutputs = (entries: readonly TrialE2eCase[]): Record<string, string[]> =>
  Object.fromEntries(entries.filter(entry => entry.output?.length).map(entry => [entry.proof, entry.output!.slice(-outputLines)]));
/** The most of a part's context a never-ran entry keeps: the timeout's own words come first, the files still running last. */
const contextBound = 300;
/**
 * GY-5870: `cases` as never ran, each once: a part no slot started by the sweep's deadline, or one whose whole run ended with no verdict for any of
 * them. The inconclusive path (GY-5808, GY-5853) files nothing for such a case and the rerun or a later sweep runs it; `why` keeps its part's context.
 */
export const neverRanRun = (cases: readonly string[], why: string): CatalogRun => ({ failed: [...cases], details: Object.fromEntries(cases.map(proof => [proof, `${neverRanStep()}: ${why.slice(0, contextBound)}`])), outputs: {} });
/** GY-5870: whether a catalog run ended at its own deadline, so none of its cases got a verdict; such a timeout is the host's, not a failing case. */
const timedOut = (error: unknown) => (error as { timedOut?: unknown }).timedOut === true;

/**
 * GY-4732: persist completed batch-gate E2E case runs — the target and time they ran, their step evidence and PNG screenshots; best-effort, it never blocks gating.
 */
export async function recordGateE2eRuns(reads: Pick<MergeWriterReads, 'recordCaseRun' | 'now' | 'git'>, commit: string, entries: readonly TrialE2eCase[] | undefined) {
  const record = reads.recordCaseRun;
  if (!record) return;
  for (const entry of entries ?? []) {
    if (entry.executed <= 0 || entry.hostFailure || !entry.target) continue;
    const runId = `gate-${commit.slice(0, 12)}-${entry.case}-${reads.now()}`.replace(/[^a-zA-Z0-9._:-]/g, '-').slice(0, 100);
    const failed = entry.failedStep ? { index: entry.failedStep.index, name: entry.failedStep.name.slice(0, 500), reason: entry.failedStep.reason.slice(0, 1000) }
      : entry.failed > 0 ? { index: 0, name: entry.case.slice(0, 500), reason: (entry.failingStep ?? 'failed').slice(0, 1000) } : null;
    const body = {
      runId, baseUrl: entry.target, sha: commit, environment: 'batch-gate',
      durationMs: Math.max(0, Math.round(entry.durationMs ?? 0)), outcome: entry.failed === 0 ? 'pass' : 'fail',
      executed: entry.executed, failingStep: failed,
      ...(entry.steps?.length ? { steps: entry.steps } : {}),
      ...(entry.screenshot ? { screenshots: [{ name: `${entry.case.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 80)}.png`, data: entry.screenshot }] } : {}),
    }, key = `gate-run:${commit}:${entry.case}:${runId}`;
    await record(entry.case, body, key).catch((error: unknown) => console.error(`The batch gate could not record the run of ${entry.proof}: ${message(error)}`));
  }
}

/**
 * GY-3874: the daily catalog's cases split into shards across the ready test machines and this
 * machine, as a merge trial splits its test files; the cases a remote shard cannot run (Docker,
 * nested confinement, a named environment) stay on this machine. Each remote shard goes to the
 * host with the most free CPU first and, when that host drops it, to the next. Every shard ends by
 * `deadline`, the 45-minute limit.
 * GY-3974: a shard runs its cases one after another, so a test machine takes one shard per six of
 * its free cores, and every case it may run stays off this machine, the slowest and busiest one,
 * which runs its own cases in lanes of at most `laneCases` cases, at most `lanesHere` at once. Cases are
 * dealt by weight, from the commit's own timing baseline, so the lanes are cut the same way after a
 * loop restart and each lane's run is found again.
 */
const laneCases = 75, lanesHere = 4;
/** GY-3974: the shards a test machine runs at once, from one to four: a heavy job takes six cores (machineSlots). */
const hostLanes = (host: HostReading) => Math.min(4, Math.max(1, Math.round(realFreeCores(host) / 6)));

/**
 * GY-3974: `cases` over `lanes` shards, heaviest first onto the shard with the least time so far, so
 * the split is the same whenever the weights are; the cases in `first` all go to the first shard.
 */
function dealCases(cases: readonly string[], lanes: number, weighs: Record<string, number>, first: ReadonlySet<string> = new Set()): string[][] {
  const shards: string[][] = Array.from({ length: Math.max(1, lanes) }, () => []), load = shards.map(() => 0);
  for (const proof of [...cases].sort((a, b) => weighs[b]! - weighs[a]! || a.localeCompare(b))) {
    const shard = first.has(proof) ? 0 : load.indexOf(Math.min(...load));
    shards[shard]!.push(proof); load[shard]! += weighs[proof]!;
  }
  return shards;
}

const joinDetails = (ran: readonly CatalogRun[]) => ran.reduce<Record<string, string>>((all, shard) => {
  for (const [check, detail] of Object.entries(shard.details)) all[check] = all[check] ? `${all[check]}; ${detail}` : detail;
  return all;
}, {});
/** GY-5795: the build-machine slot the diagnostics sweep holds, one more free slot when nothing waits for it (`more`), and whether a slot it grew onto must go back now (`yielding`). */
export interface SweepSlots {
  host: string; more(): Promise<{ host: string; release(): void } | null>; yielding?(): Promise<boolean>;
  /** Moves the held slot to one of `hosts` (it waits for a free one); false when none of them is ready. `host` then names it. */
  move?(hosts: readonly string[]): Promise<boolean>;
  /** Aborted when a newer verified commit supersedes this sweep (GY-5448). */
  stop?: AbortSignal;
}
/** GY-5795: the length of one part of the sweep's catalog, by the cases' timing weights. */
const sweepPartMs = 5 * 60_000;

/** The catalog's `cases` at `commit` over the test machines and this one; `runHere` runs a group of cases as one trial, on this machine or, given `host`, whole on that
 * build machine; `sweep`: the diagnostics sweep's slots, null when it holds none (GY-5795). */
export async function shardedCatalog(reads: MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> }, commit: string, cases: readonly string[], deadline: number,
  runHere: (group: readonly string[], host?: string) => Promise<CatalogRun>, machines: () => readonly FlakeBurstMachine[] = () => reads.machines?.() ?? [], sweep?: SweepSlots | null): Promise<CatalogRun & { shards: CatalogShard[] }> {
  // GY-5795: a sweep that holds no build-machine slot (`null`: none is ready) runs every case here.
  const remote = sweep === null ? undefined : await reads.gate?.catalogHosts?.(commit, deadline, sweep?.stop).catch(() => undefined);
  try {
    const ready = [...remote?.hosts ?? []].sort((a, b) => realFreeCores(b) - realFreeCores(a));
    const lanes = ready.flatMap(host => Array<typeof host>(hostLanes(host)).fill(host));
    const here: string[] = [], roaming: string[] = [], sandboxed: string[] = [], provisioned = new Set<string>(), weighs: Record<string, number> = {};
    // A case served as a Compose application — bound to one, or falling back to the only declared application, as the merge trial
    // serves it (`servedApplication`) — needs Docker, which only this machine gives it: a compute host's shard has none (GY-5086).
    let compose = new Set<string>();
    // GY-3542's timing baseline: a case weighs its start and the recorded time of the tests it names, as a trial's shards weigh their files.
    let durations: Record<string, number> = {};
    const [configRaw, baselineRaw, treeRaw] = await Promise.all([
      readConfig(file => reads.git(['show', `${commit}:${file}`])).catch(() => ''),
      reads.git(['show', `${commit}:tests/helpers/timing-baseline.json`]).catch(() => ''),
      reads.git(['ls-tree', '-r', '--name-only', commit, '--', 'e2e/cases/']).catch(() => ''),
    ]);
    compose = new Set(cases.filter(proof => servedApplication(declaredServeFromText(configRaw), proof.slice(4))?.kind === 'compose'));
    try { durations = JSON.parse(baselineRaw).files ?? {}; } catch { /* no baseline: every case weighs its start */ }
    const extrasByCase = new Map<string, string[]>();
    for (const file of lines(treeRaw)) {
      const match = /^e2e\/cases\/([^/]+)\.d\/[^/]+\.json$/.exec(file);
      if (!match) continue;
      const list = extrasByCase.get(match[1]!) ?? [];
      list.push(file);
      extrasByCase.set(match[1]!, list);
    }
    for (const list of extrasByCase.values()) list.sort();
    const recorded = Object.values(durations).sort((a, b) => a - b), median = recorded[recorded.length >> 1] ?? 0;
    // GY-4458/GY-4480: inspect cases with bounded concurrency using the single recursive ls-tree above.
    const inspected: { proof: string; weight: number; bucket: 'here' | 'sandboxed' | 'roaming'; provisioned: boolean }[] = new Array(cases.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(16, cases.length) }, async () => {
      while (next < cases.length) {
        const index = next++, proof = cases[index]!, name = proof.slice(4);
        const extraFiles = extrasByCase.get(name) ?? [];
        const [base, ...extra] = await Promise.all([
          reads.git(['show', `${commit}:e2e/cases/${name}.json`]).catch(() => ''),
          ...extraFiles.map(file => reads.git(['show', `${commit}:${file}`]).catch(() => '')),
        ]);
        const text = [base, ...extra].join('\n');
        const named = [...new Set(text.match(/tests\/[\w./-]+\.[cm]?[jt]s/g) ?? [])];
        const weight = 5_000 + named.reduce((sum, file) => sum + (durations[file] ?? median), 0);
        const environment = /"environment"/.test(base);
        // GY-4111: a case tagged `sandbox` needs the confined runtime sandbox, so only a host whose probe says it works there takes it.
        const bucket = compose.has(proof) || environment || localOnlyTestPattern.test(text) || !await caseTestsRemoteable(named, file => reads.git(['show', `${commit}:${file}`]))
          ? 'here'
          : /"tags"\s*:\s*\[[^\]]*"sandbox"/.test(base) ? 'sandboxed' : 'roaming';
        inspected[index] = { proof, weight, bucket, provisioned: environment };
      }
    }));
    for (const entry of inspected) {
      weighs[entry.proof] = entry.weight;
      if (entry.bucket === 'here') here.push(entry.proof);
      else if (entry.bucket === 'sandboxed') sandboxed.push(entry.proof);
      else roaming.push(entry.proof);
      // GY-3296: a named environment is provisioned around one trial, so its cases share a lane.
      if (entry.provisioned) provisioned.add(entry.proof);
    }
    // With no test machine every case runs here.
    if (!lanes.length) { here.push(...roaming); roaming.length = 0; }
    // GY-5795: a sweep holding a build-machine slot whose catalog found no build machine to run parts on runs its cases as one whole trial there, never here.
    if (sweep && !lanes.length) {
      const all = [...here, ...sandboxed];
      if (!all.length || sweep.stop?.aborted) return { failed: [], passed: [], details: {}, outputs: {}, loads: {}, shards: [] };
      const started = reads.now(), run = await runHere(all, sweep.host);
      return { ...run, failed: [...new Set(run.failed)], passed: run.passed ?? [], loads: run.loads ?? {}, shards: [{ host: sweep.host, cases: all.length, ms: reads.now() - started }] };
    }
    const sandboxLanes = lanes.flatMap((host, index) => host.sandbox ? [index] : []);
    if (!sandboxLanes.length) here.push(...sandboxed);
    const dropped = new Set<string>(), started = reads.now();
    const shard = (host: string, group: readonly string[], run: CatalogRun) => ({ host, cases: group.length, ms: reads.now() - started, ...run });
    const failure = (detail: string): CatalogRun => ({ failed: ['e2e-catalog'], details: { 'e2e-catalog': detail }, outputs: {} });
    const remoteRun = async (host: HostReading, index: number, group: readonly string[], signal?: AbortSignal) => {
      const results = await remote!.run(host.name, index, group, signal), failing = results.filter(caseFailed);
      const current = machines();
      const loads = Object.fromEntries(failing.map(entry => [entry.proof, hostLoadFor(entry.host ?? host.name, current, { cores: host.cores, load: host.busy })]));
      return shard(host.name, group, { failed: failing.map(entry => entry.proof), passed: results.filter(entry => !caseFailed(entry)).map(entry => entry.proof), details: caseDetails(failing), outputs: caseOutputs(failing), loads });
    };
    const lanesOf = (cases: readonly string[]) => dealCases(cases, Math.min(lanesHere, Math.max(1, Math.ceil(cases.length / laneCases))), weighs, provisioned).filter(group => group.length);
    if (sweep && lanes.length) {
      // GY-5795: the sweep's cases run in parts of about five minutes on the build-machine slot it holds; between parts it takes one more free
      // slot for one part only while nothing waits for it, so a Builder check or merge trial takes each freed slot first.
      const weight = (group: readonly string[]) => group.reduce((sum, proof) => sum + weighs[proof]!, 0);
      const parts = [...dealCases(roaming, Math.ceil(weight(roaming) / sweepPartMs), weighs), ...sandboxLanes.length ? dealCases(sandboxed, Math.ceil(weight(sandboxed) / sweepPartMs), weighs) : []]
        .filter(group => group.length), ran: Awaited<ReturnType<typeof remoteRun>>[] = [], left: string[] = [], running = new Set<Promise<void>>();
      let index = 0, extras = 0, growing = false, watching: ReturnType<typeof setInterval> | null = null;
      const going = () => reads.now() < deadline && !sweep.stop?.aborted;
      const usable = (name: string) => ready.find(entry => machineName(entry.name) === machineName(name) && !dropped.has(entry.name));
      const startable = (host: HostReading) => parts.findIndex(group => host.sandbox || !group.some(proof => sandboxed.includes(proof)));
      const track = (work: Promise<void>) => { running.add(work); void work.finally(() => running.delete(work)); };
      // A slot the sweep grew onto goes back the moment a Builder check waits or the release check runs: its part stops and its cases wait for a held slot.
      const yielding = new Set<AbortController>();
      // GY-5870: the build machine whose slot handed each part back, where one did.
      const handed = new Map<string, string>();
      const watchYields = () => {
        if (watching || !sweep.yielding) return;
        let asking = false;
        watching = setInterval(() => {
          if (asking) return;
          asking = true;
          void sweep.yielding?.().then(yieldNow => { if (yieldNow) for (const controller of yielding) controller.abort(); }).catch(() => undefined).finally(() => { asking = false; });
        }, 1000);
        watching.unref?.();
      };
      const stopWatching = () => { if (watching) clearInterval(watching); watching = null; };
      /** One part on `host`; true when it ran to its end. A part stopped (yielded or the sweep superseded) goes back; a dropped host's waits for a held slot. */
      const runPart = async (host: HostReading, signal?: AbortSignal) => {
        const at = going() ? startable(host) : -1;
        if (at < 0) return false;
        const [group] = parts.splice(at, 1), part = ++index;
        try { ran.push(await remoteRun(host, part, group!, signal)); return true; }
        catch (error) {
          if (signal?.aborted || sweep.stop?.aborted) { parts.unshift(group!); for (const proof of group!) handed.set(proof, host.name); return false; }
          if (error instanceof HostDroppedError) { dropped.add(host.name); left.push(...group!); return false; }
          // GY-5870: a part whose run timed out gave none of its cases a verdict: each is named as never ran, the timeout staying with the part's host.
          if (timedOut(error)) { ran.push(shard(host.name, group!, neverRanRun(group!, `part ${part} on ${host.name}: ${message(error)}`))); return true; }
          ran.push(shard(host.name, group!, failure(`part ${part} on ${host.name}: ${message(error)}`)));
          return true;
        }
      };
      // Each extra slot starts a part as it is taken, or goes back at once; it asks for another only after its part ran to its end, so growing is bounded by the parts.
      const grow = async () => {
        if (growing) return;
        growing = true;
        try {
          while (going() && parts.length) {
            const slot = await sweep.more().catch(() => null);
            if (!slot) return;
            const host = usable(slot.host);
            if (!host || !going() || startable(host) < 0) { slot.release(); return; }
            const controller = new AbortController();
            yielding.add(controller); extras++; watchYields();
            track(runPart(host, controller.signal).finally(() => { yielding.delete(controller); slot.release(); if (!--extras) stopWatching(); }).then(ended => ended ? grow() : undefined));
          }
        } finally { growing = false; }
      };
      // The held slot moves to another ready build machine when its own went away or dropped, or takes no part left (sandboxed ones on a machine without the sandbox).
      const settle = async () => {
        const home = usable(sweep.host);
        if (home && (!parts.length || startable(home) >= 0)) return home;
        const others = ready.filter(entry => !dropped.has(entry.name) && entry !== home && (!parts.length || startable(entry) >= 0)).map(entry => entry.name);
        if (!others.length || !sweep.move || !going() || !await sweep.move(others)) return home;
        return usable(sweep.host);
      };
      const held = async () => {
        for (;;) {
          const host = await settle();
          if (!host) return;
          track(grow());
          if (!await runPart(host)) return;
        }
      };
      // A part an extra slot handed back after the held slot's last pass waits for the held slot, never this machine; every slot's work,
      // extras grown on the way included, ends before the run does. The held slot goes again until a pass starts no part.
      for (let before = -1; before !== index && going();) {
        before = index;
        track(held());
        while (running.size) await Promise.all([...running]);
      }
      stopWatching();
      // The cases no build-machine part may take (Docker, nested confinement, a named environment) and a part a dropped host left run as
      // one whole trial on the held build machine, on its slot; only when no build machine is left do they run here, as a dropped shard
      // does. A part past the deadline is not started; a superseded sweep starts nothing more.
      // GY-5870: such a part is not dropped either: each of its cases is named as never ran, on no host and naming the machine whose slot handed it
      // back where one did, and the rerun or a later sweep runs it.
      const past = !sweep.stop?.aborted && reads.now() >= deadline, unstarted = past ? parts.flat() : [];
      const rest = sweep.stop?.aborted ? [] : [...here, ...left, ...(past ? [] : parts.flat())];
      const home = rest.length ? await settle() : undefined;
      const after = !rest.length ? [] : home ? [shard(home.name, rest, await runHere(rest, sweep.host))]
        : await Promise.all(lanesOf(rest).map(async group => shard('local', group, await runHere(group))));
      const all = [...ran, ...after];
      const unstartedBy = new Map<string, string[]>();
      for (const proof of unstarted) {
        const why = handed.has(proof) ? `${handed.get(proof)} handed its part back and no slot restarted it before the sweep's deadline` : 'the sweep reached its deadline before any slot started its part';
        unstartedBy.set(why, [...unstartedBy.get(why) ?? [], proof]);
      }
      for (const [why, group] of unstartedBy) all.push({ ...shard('none', group, neverRanRun(group, why)), ms: 0 });
      return { failed: [...new Set(all.flatMap(entry => entry.failed))], passed: all.flatMap(entry => entry.passed ?? []), outputs: Object.assign({}, ...all.map(entry => entry.outputs)),
        loads: Object.assign({}, ...all.map(entry => entry.loads ?? {})), details: joinDetails(all), shards: all.filter(entry => entry.cases).map(({ host, cases, ms }) => ({ host, cases, ms })) };
    }
    const shards = dealCases(roaming, lanes.length, weighs);
    if (sandboxLanes.length) dealCases(sandboxed, sandboxLanes.length, weighs).forEach((group, index) => shards[sandboxLanes[index]!]!.push(...group));
    const onHost = async (index: number) => {
      const group = shards[index]!, unresolved: string[] = [];
      const sandbox = group.some(proof => sandboxed.includes(proof));
      for (const host of [lanes[index]!, ...ready.filter(other => other !== lanes[index] && (other.sandbox || !sandbox))]) {
        // A host a sibling shard dropped is not tried again.
        if (dropped.has(host.name)) continue;
        try {
          // A case the trial leaves out (a Compose preview or the fixture's own application) returns no
          // result, here as on this machine; the daily served run proves it.
          return await remoteRun(host, index + 1, group);
        } catch (error) {
          // GY-5870: a shard whose run timed out gave none of its cases a verdict: each is named as never ran, the timeout staying with its shard's host.
          if (timedOut(error)) return shard(host.name, group, neverRanRun(group, `shard ${index + 1} on ${host.name}: ${message(error)}`));
          if (!(error instanceof HostDroppedError)) return shard(host.name, group, failure(`shard ${index + 1} on ${host.name}: ${message(error)}`));
          dropped.add(host.name);
          // GY-5140: a module the shard cannot resolve is its own failure, not a host fault: the filed failure names it.
          if (/Cannot find (?:package|module) '/.test(error.reason)) unresolved.push(`${host.name}: ${error.reason}`);
        }
      }
      if (unresolved.length) return shard('none', group, failure(`shard ${index + 1} of ${group.length} cases could not resolve a module: ${unresolved.join('; ')}`));
      // GY-4160 / GY-5090: a host fault is not a case failure, so a shard every test machine dropped runs on this machine in the same gate.
      return shard('local', group, await runHere(group));
    };
    const ran = await Promise.all([
      ...shards.map((group, index) => group.length ? onHost(index) : shard('none', group, { failed: [], details: {}, outputs: {} })),
      ...lanesOf(here).map(async group => shard('local', group, await runHere(group))),
    ]);
    return { failed: [...new Set(ran.flatMap(shard => shard.failed))], passed: ran.flatMap(shard => shard.passed ?? []), outputs: Object.assign({}, ...ran.map(shard => shard.outputs)),
      loads: Object.assign({}, ...ran.map(shard => shard.loads ?? {})), details: joinDetails(ran),
      shards: ran.filter(shard => shard.cases).map(({ host, cases, ms }) => ({ host, cases, ms })) };
  } finally { await remote?.close().catch(() => undefined); }
}

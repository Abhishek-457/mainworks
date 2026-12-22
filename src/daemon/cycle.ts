import { caretakerStep } from './caretaker.js';
import type { RuntimeSession } from '../model/sessions.js';
import { sessionAgents } from '../session-inventory.js';
// Concern: one coordination cycle — snapshot, close, dispatch, merge writer, persist, in that order.
import type { MasterConfig } from '../master/profiles.js';
import { mergeWriterStep } from './cycle-merge-writer.js';
import { architectureStep } from './architecture-step.js';
import { batchGateStep } from './cycle-batch-gate.js';
import { benchStep } from '../bench.js';
import { lessonsToCode } from './lessons-to-code.js';
import { syncProjectMemory } from '../project-memory.js';
import { reconcileMasterMemory } from '../model/project-memory.js';
import { leftoversStep } from './leftovers.js';
import { yardAlertStep } from './yard-alerts.js';
import { deliveryAlertStep } from './delivery-alerts.js';
import { goalReviewStep } from './goal-review.js';
import { qaWalkStep } from './qa-walk.js';
import { sreAfterStep } from './sre-after.js';
import { controlPlaneStep } from './control-plane.js';
import { leadRepairStep } from './lead-repair.js';
import { type DaemonEffects } from './effects.js';
import { closeStep } from './cycle-close.js';
import { dispatchStep } from './cycle-dispatch.js';
import { iso } from './cycle-actions.js';
import { actionDetailMax, actionLine, cycleMetricsSchema, message, pruneDaemonState, storeAction, touchStanding, type DaemonAction, type DaemonState } from './state.js';
import { normalizeFailureReason } from './repeated-failure.js';
import { reconcilePendingActions } from './reconcile.js';
import { herdrEnvironmentCause } from '../master/herdr.js';

/** How many session launches the launcher runs at once when master.json sets no `run.launchConcurrency` (GY-616). */
export const defaultLaunchConcurrency = 3;
/** The cycle's steps, in order: the cycle record names exactly these. */
export const cycleSteps = ['snapshot', 'close', 'dispatch', 'merge writer', 'persist'] as const;
/** GY-4976: the architecture step runs beside the merge writer where the loop maps its base checkout. */
export type CycleStep = typeof cycleSteps[number] | 'architecture';
/** GY-3293: consecutive equal step failures before raising a standing operator attention line. */
export const stepFailureThreshold = 10;
/** The cursor key of one step's standing repeated-failure line. */
export const stepFailureKey = (step: string) => `step-failure:${step}`;
/** GY-5087: standing attention key when the loop's Herdr snapshot fails. */
export const herdrSnapshotKey = 'herdr:snapshot';
const stuckStepBoundMs = 10 * 60_000;
const runningSteps = new WeakMap<DaemonState, Map<CycleStep, { startedAt: number; stuck?: NodeJS.Timeout }>>();
/** GY-5882: whether a step's work is still running from a cycle that ended without it (its step ran past its timeout): the loop has made no progress a watchdog could be told of. */
export const stepStillRunning = (state: DaemonState) => (runningSteps.get(state)?.size ?? 0) > 0;
/** Standing step-failure and still-running lines on the cursor, newest first. */
export const standingStepFailures = (state: Pick<DaemonState, 'actions'>) =>
  Object.entries(state.actions).filter(([key, action]) => (key.startsWith('step-failure:') || key.startsWith('step-running:')) && action.state === 'failed')
    .sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at)).map(([, action]) => action.detail);
/** The one timeout every step runs under. */
export const stepTimeoutMs = (config: Pick<MasterConfig, 'run'>) => Math.max(60_000, config.run.intervalSeconds * 2_000);

/** The session launcher beside the cycle (GY-616): runs up to `concurrency` launches at once, never two under one key, holding their profiles until settled. */
export class Launcher {
  private readonly queue: { key: string; body: (sink: DaemonAction[]) => Promise<void> }[] = [];
  private readonly flying = new Map<string, string[]>();
  private readonly reports: DaemonAction[] = [];
  private readonly waiters: (() => void)[] = [];
  private running = 0;
  constructor(public concurrency: number = defaultLaunchConcurrency) {}
  submit(key: string, holds: string[], body: (sink: DaemonAction[]) => Promise<void>) {
    if (this.flying.has(key)) return false;
    this.flying.set(key, holds);
    this.queue.push({ key, body });
    this.pump();
    return true;
  }
  busy(key: string) { return this.flying.has(key); }
  keys() { return [...this.flying.keys()]; }
  held() { return new Set([...this.flying.values()].flat()); }
  get pending() { return this.flying.size; }
  drain() { return this.reports.splice(0); }
  idle() { return this.flying.size ? new Promise<void>(resolve => this.waiters.push(resolve)) : Promise.resolve(); }
  private pump() {
    while (this.running < Math.max(1, this.concurrency) && this.queue.length) {
      const { key, body } = this.queue.shift()!, sink: DaemonAction[] = [];
      this.running += 1;
      void Promise.resolve().then(() => body(sink)).catch(() => undefined).finally(() => {
        this.running -= 1;
        this.flying.delete(key);
        this.reports.push(...sink);
        if (!this.flying.size) for (const resolve of this.waiters.splice(0)) resolve();
        this.pump();
      });
    }
  }
}

/** What every step of one cycle reads. */
export interface Cycle {
  config: MasterConfig; state: DaemonState; effects: DaemonEffects; now: () => number;
  snapshot: Awaited<ReturnType<DaemonEffects['snapshot']>>; clock: number;
  herdr: { agents: RuntimeSession[]; available: boolean; error?: string };
  credentials: Awaited<ReturnType<DaemonEffects['credentials']>>;
  performed: DaemonAction[]; launcher: Launcher; reservedProfiles: Set<string>;
  /** GY-3225: roles whose launches this cycle's checkout-trust check refuses; absent when none. */
  checkoutTrustRefused?: ReadonlySet<string>;
  buildersPaused?: boolean;
  /** The loop's journal line writer: steps that settle beside the cycle log through it (GY-3141). */
  log: (line: string) => void;
}

/**
 * One coordination cycle: snapshot, close, dispatch, merge writer, persist. Each step runs under one
 * timeout; only snapshot failure fails the cycle. Settled steps touch the lock heartbeat (GY-3341).
 */
export async function runCycle(config: MasterConfig, state: DaemonState, effects: DaemonEffects, now: () => number = Date.now, launcher?: Launcher, log: (line: string) => void = line => console.error(line), progress?: () => void, stuckBoundMs: number | ((step: CycleStep) => number | undefined) = stuckStepBoundMs) {
  const own = !launcher, launches = launcher ?? new Launcher(Number.POSITIVE_INFINITY);
  if (!own) launches.concurrency = config.run.launchConcurrency ?? defaultLaunchConcurrency;
  const steps: CycleStep[] = [], timeoutMs = stepTimeoutMs(config), stalled: string[] = [];
  const persistQuietly = () => { void effects.persist(state).catch(() => {}); };
  const storeStepAttention = (key: string, detail: string, at: string) =>
    storeAction(state, key, { kind: 'attention', work: null, principal: null, state: 'failed', detail, attempts: 1, epoch: null, cycle: state.cycle, at });
  const settled = () => {
    if (state.lock) state.lock = { ...state.lock, heartbeatAt: iso(now()) };
    persistQuietly();
    progress?.();
  };
  /** GY-3293: fold one step's outcome into its run of equal failures; raise/clear the threshold's standing line. */
  const noteStep = (name: CycleStep, error?: unknown) => {
    const key = stepFailureKey(name);
    if (error === undefined) {
      if (!state.stepFailures[name] && !state.actions[key]) return;
      delete state.stepFailures[name];
      delete state.actions[key];
      persistQuietly();
      return;
    }
    const reason = message(error).slice(0, 1000), at = iso(now()), prior = state.stepFailures[name];
    const same = !!prior && normalizeFailureReason(prior.reason) === normalizeFailureReason(reason);
    const run = { step: name, reason, count: same ? prior.count + 1 : 1, at };
    state.stepFailures[name] = run;
    if (run.count < stepFailureThreshold) return;
    const detail = `The loop's ${name} step failed the same way ${stepFailureThreshold} consecutive cycles: ${message(error)}`.slice(0, actionDetailMax);
    if (state.actions[key]?.state === 'failed' && state.actions[key].detail === detail) touchStanding(state, key, at);
    else { log(actionLine(state.cycle, storeStepAttention(key, detail, at))); persistQuietly(); }
  };
  const running = runningSteps.get(state) ?? (() => { const map = new Map<CycleStep, { startedAt: number; stuck?: NodeJS.Timeout }>(); runningSteps.set(state, map); return map; })();
  const step = async <T>(name: CycleStep, body: () => Promise<T>): Promise<T | undefined> => {
    const boundMs = (typeof stuckBoundMs === 'function' ? stuckBoundMs(name) : stuckBoundMs) ?? stuckStepBoundMs;
    const runningKey = `step-running:${name}`, prior = running.get(name);
    const runningLine = (since: string) => `The loop's ${name} step is still running since ${since}; skipping it until it settles`;
    const exitStuck = (since: string) => { log(`[mainworks-master] cycle ${state.cycle}: the ${name} step has been running since ${since} and never settled; exiting`); process.exit(1); };
    if (prior) {
      const since = iso(prior.startedAt);
      if (now() - prior.startedAt >= boundMs) exitStuck(since);
      const detail = runningLine(since);
      storeStepAttention(runningKey, detail, since);
      log(`[mainworks-master] cycle ${state.cycle}: ${detail}`);
      if (name === 'snapshot') throw new Error(detail);
      return undefined;
    }
    delete state.actions[runningKey];
    steps.push(name);
    const startedAt = now(), since = iso(startedAt), entry: { startedAt: number; stuck?: NodeJS.Timeout } = { startedAt };
    const checkStuck = () => { const left = boundMs - (now() - startedAt); if (left > 0) (entry.stuck = setTimeout(checkStuck, left)).unref?.(); else exitStuck(since); };
    (entry.stuck = setTimeout(checkStuck, boundMs)).unref?.();
    running.set(name, entry);
    let timer: NodeJS.Timeout | undefined, timedOut = false;
    const work = Promise.resolve().then(body).finally(() => { clearTimeout(entry.stuck); running.delete(name); if (state.actions[runningKey]) { delete state.actions[runningKey]; persistQuietly(); } });
    work.catch(() => {});
    try {
      const value = await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => { timedOut = true; stalled.push(name); reject(new Error(`it ran past its ${Math.round(timeoutMs / 1000)}s timeout`)); }, timeoutMs); timer.unref?.(); })]);
      settled();
      noteStep(name);
      return value;
    } catch (error) {
      if (timedOut) storeStepAttention(runningKey, runningLine(since), since);
      settled();
      noteStep(name, error);
      if (name === 'snapshot') throw error;
      log(`[mainworks-master] cycle ${state.cycle}: the ${name} step failed and runs again next cycle: ${message(error)}`);
      return undefined;
    } finally { clearTimeout(timer); }
  };

  const read = (await step('snapshot', async () => {
    const [snapshot, herdr] = await Promise.all([effects.snapshot(), Promise.resolve(effects.inventory ? effects.inventory().then(inventory => ({ agents: sessionAgents(inventory), available: inventory.available, ...(inventory.error ? { error: inventory.error } : {}) })) : effects.herdr ? effects.herdr() : effects.agents()).then((result): Cycle['herdr'] => Array.isArray(result) ? { agents: result, available: true } : result)]);
    return { snapshot, herdr, credentials: await effects.credentials(config.workers) };
  }))!;
  const observed = Date.parse(read.snapshot.now), clock = Number.isFinite(observed) ? observed : now();
  if (read.herdr.available) {
    if (state.actions[herdrSnapshotKey]) { delete state.actions[herdrSnapshotKey]; persistQuietly(); }
  } else if (read.herdr.error) {
    const cause = herdrEnvironmentCause(read.herdr.error);
    if (cause || /^herdr\b/.test(read.herdr.error)) {
      const detail = (cause ? `Herdr snapshot failed (${cause.missing} missing): ${read.herdr.error}` : `Herdr snapshot failed: ${read.herdr.error}`).slice(0, actionDetailMax);
      const at = iso(clock);
      if (state.actions[herdrSnapshotKey]?.state === 'failed' && state.actions[herdrSnapshotKey].detail === detail) touchStanding(state, herdrSnapshotKey, at);
      else { log(actionLine(state.cycle, storeStepAttention(herdrSnapshotKey, detail, at))); persistQuietly(); }
    }
  }
  const performed: DaemonAction[] = launches.drain();
  // A launch still in flight settles its own `started` entry; any other one is a restart's leftover, reconciled against the snapshot.
  const inFlight = launches.keys().flatMap(key => state.actions[key]?.state === 'started' ? [[key, state.actions[key]] as const] : []);
  for (const [key] of inFlight) delete state.actions[key];
  performed.push(...reconcilePendingActions(state, read.snapshot.work, clock));
  for (const [key, action] of inFlight) state.actions[key] = action;
  const cycle: Cycle = { config, state, effects, now, ...read, clock, performed, launcher: launches, reservedProfiles: launches.held(), log };

  if (!config.forPerson) await step('close', () => closeStep(cycle));
  caretakerStep(cycle);
  await step('dispatch', () => dispatchStep(cycle));
  // GY-3119, GY-3634: batch gate and trial benchmark start beside the cycle once the merge writer's step ran.
  if (!config.forPerson) await step('merge writer', () => mergeWriterStep(cycle).then(() => batchGateStep(cycle)).then(() => { benchStep(cycle); }));
  if (!config.forPerson && effects.architecture) await step('architecture', () => architectureStep(cycle));
  if (own) { await launches.idle(); performed.push(...launches.drain()); }
  await step('persist', async () => {
    if (effects.recordedMasterMemory) state.projectMemory = reconcileMasterMemory(state.projectMemory, await effects.recordedMasterMemory());
    if (!config.forPerson) await lessonsToCode(state.projectMemory, read.snapshot.work, clock, effects.mergeWriter?.createWork, log);
    state.projectMemory = await syncProjectMemory({ existing: state.projectMemory, work: read.snapshot.work, now: clock });
    if (!config.forPerson) {
      await yardAlertStep(cycle);
      await deliveryAlertStep(cycle);
      await goalReviewStep(cycle).catch(error => log(`[mainworks-master] goal reviews were not launched and are tried again next cycle: ${message(error)}`));
      await qaWalkStep(cycle).catch(error => log(`[mainworks-master] the QA walk was not launched and is tried again next cycle: ${message(error)}`));
      await sreAfterStep(cycle).catch(error => log(`[mainworks-master] SRE action after values were not recorded and are tried again next cycle: ${message(error)}`));
      await leadRepairStep(cycle, { background: true });
      await controlPlaneStep(cycle, stalled);
      await leftoversStep(state, clock, effects.leftoverDisk, log);
      await effects.diagnostics?.(state).catch(error => log(`[mainworks-master] the host diagnostics snapshot was not written: ${message(error)}`));
      await effects.usage?.(state.master.continuity?.current ?? null).catch(error => log(`[mainworks-master] token usage was not reported and is reported again: ${message(error)}`));
    }
  });
  const metrics = cycleMetricsSchema.parse({ cycle: state.cycle, at: iso(clock), open: read.snapshot.work.filter(item => item.stage !== 'done').length, actions: performed.length, steps });
  state.metrics.push(metrics);
  state.cycle += 1;
  state.lastCycleAt = iso(now());
  if (state.lock) state.lock = { ...state.lock, heartbeatAt: state.lastCycleAt };
  pruneDaemonState(state);
  await effects.persist(state);
  return { actions: performed, metrics };
}

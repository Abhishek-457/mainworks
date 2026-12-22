import { defaultChildRun } from '../child-runner.js';
import { runWorkerVerification, runningVerificationChildren } from '../merge-writer/worker-verification.js';
import { runBuilderTrial, runWorkerCheck } from '../merge-writer/worker-check.js';
import { heavyJobsDirectory, readHeavyDrain, releaseSettledVerificationSlots } from '../master/verification-slots.js';
import { machineName } from '../model/machine-load.js';
import { landingBranchFor } from '../model/project-applications.js';
import { loadProjectDelivery } from '../model-boundary/project-applications.js';
import type { WorkerVerificationJob } from '../server/worker-verification-queue.js';
import { trialCheckStop, type Work } from '../model.js';

/**
 * The assigned branch holds the head a worker names, or is moved to it (GY-3279): a worker whose
 * HEAD is detached at a descendant of its branch cannot always move the branch itself, so the host
 * fast-forwards it; a head that does not descend from the branch is refused.
 */
export async function moveBranchToHead(root: string, branch: string, head: string): Promise<void> {
  const git = (...args: string[]) => defaultChildRun('git', ['-C', root, ...args]);
  const ref = `refs/heads/${branch}`, tip = (await git('rev-parse', `${ref}^{commit}`)).trim();
  if (tip === head) return;
  await git('merge-base', '--is-ancestor', tip, head).catch(() => { throw new Error(`Verification must name the assigned branch HEAD or a commit descending from it: ${branch} holds ${tip.slice(0, 12)}`); });
  await git('update-ref', ref, head, tip);
}

/**
 * GY-3528 (GY-3533): which worker verification slots stay held — those whose item has a request in
 * flight here under a live worker lease, or a verification child still running. Every other is freed.
 */
const keepVerificationSlot = (inFlight: ReadonlyMap<string, number>, work: readonly Pick<Work, 'key' | 'lease'>[], children: ReadonlyMap<string, number> = runningVerificationChildren) =>
  (key: string) => (children.get(key) ?? 0) > 0 || (inFlight.get(key) ?? 0) > 0 && work.some(item => item.key === key && item.lease);
/** GY-5811: how often, and how many times, a run's verdict is resent while the control plane restarts: ten minutes in all. */
const finishRetryMs = 5_000, finishTries = 120;

/** Poll alongside the host loop; trials never hold up supervision or renewal. */
export function workerVerificationPump(root: string, host: () => string,
  mutate: (path: string, body: unknown) => Promise<any>, base: () => string, check = runWorkerCheck, verify = runWorkerVerification, trial = runBuilderTrial, trialCap?: () => number | null,
  /** GY-5786: the budget in milliseconds of each Builder trial check, read from the live configuration as each starts. */
  budgetMs?: () => number | undefined) {
  let started: Promise<unknown> | undefined;
  // GY-5835: takes run one at a time, so a job is always registered after every job requested before it.
  let taking: Promise<unknown> = Promise.resolve();
  let latestWork: readonly Pick<Work, 'key' | 'lease' | 'stage' | 'closure'>[] | undefined;
  const inFlight = new Map<string, number>();
  // GY-5555: each running trial check, stopped on the first cycle that shows its item closed or its lease ended.
  // GY-5835: each running check or trial also stops when a newer head is taken for the same item and lease epoch.
  const running = new Map<AbortController, { key: string; epoch: number; head: string; mode: WorkerVerificationJob['input']['mode']; done: Promise<void> }>();
  const stopOf = (work: readonly Pick<Work, 'key' | 'lease' | 'stage' | 'closure'>[], key: string, epoch: number) =>
    trialCheckStop(key, work.find(item => item.key === key), epoch);
  return async (work?: readonly Pick<Work, 'key' | 'lease' | 'stage' | 'closure'>[]) => {
    if (work) {
      latestWork = work;
      for (const [controller, { key, epoch, mode }] of running) {
        const stopped = mode === 'trial' && stopOf(work, key, epoch);
        if (stopped) controller.abort(new Error(stopped));
      }
      // A slot whose request settled, was abandoned or lost its lease is freed within this cycle.
      releaseSettledVerificationSlots(heavyJobsDirectory(), keepVerificationSlot(inFlight, work));
    }
    // Once per loop lifetime, even while drained. Share initialization across overlapping polls.
    await (started ??= mutate('worker-verifications/restart', { host: host() }).catch(error => {
      started = undefined;
      throw error;
    }));
    // GY-3304: while the host's heavy work is drained, requests stay queued on the control plane until resume.
    if (readHeavyDrain(heavyJobsDirectory())) return;
    const take = taking.catch(() => {}).then(async () => {
      if (readHeavyDrain(heavyJobsDirectory())) return;
      const jobs: WorkerVerificationJob[] = await mutate('worker-verifications/take', { host: host() });
      for (const job of jobs) {
        // The control plane already refused the older head's callers; stop its run and let it free its slot first.
        const older: Promise<void>[] = [];
        for (const [controller, other] of running) {
          if (other.key !== job.work.key || other.epoch !== job.input.epoch || other.head === job.input.head) continue;
          controller.abort(new Error(`Verification superseded by ${job.input.head}`));
          older.push(other.done);
        }
        inFlight.set(job.work.key, (inFlight.get(job.work.key) ?? 0) + 1);
        const controller = new AbortController();
        let finished!: () => void;
        const done = new Promise<void>(resolve => { finished = resolve; });
        if (job.input.mode !== 'verify') running.set(controller, { key: job.work.key, epoch: job.input.epoch, head: job.input.head, mode: job.input.mode, done });
        void (async () => {
          let reply;
          try {
            if (job.input.mode === 'trial') {
              const stopped = latestWork ? stopOf(latestWork, job.work.key, job.input.epoch) : null;
              if (stopped) throw new Error(stopped);
            }
            await Promise.all(older);
            controller.signal.throwIfAborted();
            await moveBranchToHead(root, job.branch, job.input.head);
            const progress = (line: string) => { void mutate('worker-verifications/progress', { id: job.id, line }).catch(() => {}); };
            const onHost = (runHost?: string) => { void mutate('worker-verifications/progress', { id: job.id, host: runHost ? machineName(runHost) : host() }).catch(() => {}); };
            const baseBranch = landingBranchFor(job.baseBranch, loadProjectDelivery({}, root).integrationBranch);
            const result = job.input.mode === 'check'
              ? await check({ root, base: base(), baseBranch, key: job.work.key, head: job.input.head, check: job.input.check!, onHost, signal: controller.signal })
              : job.input.mode === 'trial'
                ? await trial({ root, base: base(), baseBranch, head: job.input.head, work: job.work, onWait: progress, onHost, trialCap, budgetMs: budgetMs?.(), signal: controller.signal })
                : await verify(root, job.work, job.input, baseBranch, undefined, progress, { onHost });
            reply = { id: job.id, result };
          } catch (error) { reply = { id: job.id, error: error instanceof Error ? error.message : String(error) }; }
          finally { running.delete(controller); finished(); }
          // A superseded run's request has already ended on the control plane: nothing to deliver.
          if (controller.signal.aborted && /^Verification superseded by /.test(reply.error ?? '')) return;
          // GY-5811: a control plane restarting adopts this run; its verdict is delivered once it answers again.
          for (let tries = 1; ; tries++) {
            try { await mutate('worker-verifications/finish', reply); break; } catch (error) {
              if ((error as { confirmedRefusal?: boolean }).confirmedRefusal || tries >= finishTries) throw error;
              await new Promise(resolve => setTimeout(resolve, finishRetryMs));
            }
          }
        })().catch(error => console.error('Worker verification delivery failed:', error)).finally(() => {
          const left = inFlight.get(job.work.key)! - 1;
          if (left) inFlight.set(job.work.key, left); else inFlight.delete(job.work.key);
        });
      }
    });
    taking = take;
    await take;
  };
}

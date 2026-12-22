import { execFileSync } from 'node:child_process';
import { legacyName } from '../../bin/legacy-names.mjs';
import { resolveWork, type CliContext } from './context.js';
import type { CliCommand } from './registry.js';
import type { BuilderTrialResult, WorkerCheckResult } from '../merge-writer/worker-check.js';

/** GY-3283: the host runs the declared check on this exact committed HEAD; the worker never needs Docker. */
async function requestWorkerCheck(context: Pick<CliContext, 'api' | 'repositoryRoot'>, work: any, check: string): Promise<WorkerCheckResult> {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: context.repositoryRoot(), encoding: 'utf8' }).trim();
  if (git('status', '--porcelain')) throw new Error('Commit the working tree first: the check runs on exact HEAD');
  return context.api(`work/${work.id}/worker-verification`, { mode: 'check', check, head: git('rev-parse', 'HEAD'), epoch: work.lease?.epoch });
}

/**
 * GY-4908: `mainworks check trial`: the loop runs this exact committed HEAD on a free build machine as its merge trial would,
 * through every failing test and e2e step, and prints each failure; it records no proof, so the merge trial still decides.
 */
export async function requestBuilderTrial(
  context: Pick<CliContext, 'api' | 'repositoryRoot'>,
  work: any,
  options: { epoch?: number; head?: string } = {},
): Promise<BuilderTrialResult> {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: context.repositoryRoot(), encoding: 'utf8' }).trim();
  if (git('status', '--porcelain')) throw new Error('Commit the working tree first: the trial check runs on exact HEAD');
  const head = git('rev-parse', 'HEAD');
  if (options.head && head !== options.head)
    throw new Error(`HEAD is ${head.slice(0, 12)}, not ${options.head.slice(0, 12)}; check out the head you submit and try again`);
  let shown = 0;
  const progress = setInterval(() => void context.api(`work/${work.id}/worker-verification`).then(({ lines }: { lines: string[] }) => {
    for (const line of lines.slice(shown)) console.error(`mainworks: ${line}`);
    shown = Math.max(shown, lines.length);
  }).catch(() => {}), 5_000);
  try { return await context.api(`work/${work.id}/worker-verification`, { mode: 'trial', head, epoch: options.epoch ?? work.lease?.epoch }); }
  finally { clearInterval(progress); }
}

/** Print a trial check's output and every failure, and say whether it passed; GY-5823: complete prints its own the same way. */
export function printBuilderTrial(result: BuilderTrialResult, write: (line: string) => void = console.log) {
  if (result.output.trimEnd()) write(result.output.trimEnd());
  if (result.steps && !result.output.includes(`[e2e] steps: ${result.steps.defined} defined, ${result.steps.distinct} distinct`))
    write(`\n[e2e] steps: ${result.steps.defined} defined, ${result.steps.distinct} distinct`);
  for (const failure of result.failures) write(`\nFAILED ${failure}`);
  // GY-5786: a flaky case failed then passed on its retry, so it is set aside on its own; a deferred case never started inside the budget and the merge trial runs it.
  for (const flaky of result.flaky ?? []) write(`\nFLAKY ${flaky}; it passed on retry, so this check sets it aside as flaky`);
  for (const deferred of result.deferred ?? []) write(`\nDEFERRED e2e case ${deferred.slice(4)}: deferred to merge trial`);
  const setAside = [...(result.deferred?.length ? [`${result.deferred.length} case(s) deferred to merge trial`] : []), ...(result.flaky?.length ? [`${result.flaky.length} flaky case${result.flaky.length === 1 ? '' : 's'}`] : [])];
  write(`\ntrial check ${result.passed ? 'passed' : `failed: ${result.failures.length} failure(s)`} on ${result.head.slice(0, 12)}${result.host ? ` on ${result.host}` : ''}${setAside.length ? `; ${setAside.join(', ')}` : ''}; no proof recorded, the merge trial still decides`);
}

/** The item of an assigned `mainworks/<key>-<epoch>` branch, or of one named under the former name before GY-5025's rename, as in-flight items' are. */
const branchItem = (root: string) => {
  const branch = execFileSync('git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8' }).trim();
  const key = new RegExp(`^(?:mainworks|${legacyName})/([a-z]+-\\d+)-\\d+$`, 'i').exec(branch)?.[1];
  if (!key) throw new Error(`Name the item: mainworks check NAME GY-N (branch ${branch || '(detached)'} names none)`);
  return key.toUpperCase();
};

export const checkCommand: CliCommand = {
  name: 'check',
  help: [],
  run: async context => {
    if (!context.id) throw new Error('Usage: mainworks check NAME|trial [GY-N]');
    const work = await resolveWork(context.api, context.args[0] ?? branchItem(context.repositoryRoot()));
    if (context.id === 'trial') {
      const result = await requestBuilderTrial(context, work);
      printBuilderTrial(result);
      if (!result.passed) process.exitCode = 1;
      return;
    }
    const result = await requestWorkerCheck(context, work, context.id);
    console.log(result.output.trimEnd());
    console.log(`check ${result.check} ${result.passed ? 'passed' : 'failed'} on ${result.head.slice(0, 12)}`);
    if (!result.passed) process.exitCode = 1;
  },
};

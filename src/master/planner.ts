import { gateRecordPath, readGateRecord } from '../batch-gate.js';
import { defaultChildRun } from '../child-runner.js';
import { settledDeliveries } from '../server/work-view.js';
// Concern: GY-3835, GY-4297 — one headless planner run on an empty board: gathers the brief, 6-hour and
// 24-hour flow numbers, rework causes, 7-day growing source files (from origin/main) and daily
// diagnostics, runs a headless session, and files at most three unreleased draft
// items with why and simplest only (no criteria).
import {
  parseGrowingSourceFiles,
  parsePlannerDrafts,
  plannerPrompt,
  plannerResult,
  recentlyClosedDrafts,
  recentlyClosedItems,
  recentlyDeliveredTitles,
  type GrowingSourceFile,
  type PlannerDraft,
  type PlannerInput,
  type PlannerOutcome,
} from '../daemon/planner.js';
import { readDaemonState } from '../daemon/state.js';
import { starvedShare } from '../daemon/supply-history.js';
import type { FlowNumbers } from '../flow-numbers.js';
import { fleetRequest } from '../fleet.js';
import { defaultHeadlessExec, headlessRunMs, startHeadlessWorker, type HeadlessExec } from '../headless-session.js';
import { liveRun } from '../runner/registry.js';
import type { ContainedStepInput } from '../model/contained-step.js';
import { duplicateTitleCode, RefusedResponse } from '../model/refusal.js';
import { costPerMergeText, runtimeReport, type CostSummary } from '../model/token-costs.js';
import type { Work } from '../model/work.js';
import type { FlowAnswer, FlowReport } from '../server/flow.js';
import { credentialMaskFor } from './confinement.js';
import { accountLaunch, onSelectedSession, selectAccount } from './environments.js';
import { runtimeLoginHomes, type MasterConfig } from './profiles.js';

const failureText = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 400);
type PlannerRunEnd = { output: string; ok: boolean; containedStep?: ContainedStepInput | null };
const isDuplicateTitle = (error: unknown) => error instanceof RefusedResponse && (error.body as { code?: unknown } | null)?.code === duplicateTitleCode;

type LetterRange = readonly [string, string];
const sweepRangePattern = /\b([a-z])-\*\s*(?:through|to|\.\.|[-–—])\s*([a-z])-\*|tests\/\[([a-z])-([a-z])\]/i;
const broadTestSweepPattern = /\b\d+\s+(?:[a-z0-9-]+\s+){0,2}test files\b|\b(?:migrate|switch|move|replace|sweep)\b[\s\S]*\b(?:test files|tests\/\*\.test\.ts|multi-line inline\b[\s\S]*\btests)\b/i;

/** GY-4637: letter range of `tests/*.test.ts` files a multi-file test sweep edits, or null for non-sweep items. */
export function testSweepRange(text: string): LetterRange | null {
  const range = sweepRangePattern.exec(text);
  if (range) {
    const start = (range[1] ?? range[3]!).toLowerCase(), end = (range[2] ?? range[4]!).toLowerCase();
    return start <= end ? [start, end] : null;
  }
  return broadTestSweepPattern.test(text) ? ['a', 'z'] : null;
}

export const sweepRangesOverlap = (a: LetterRange, b: LetterRange): boolean => a[0] <= b[1] && b[0] <= a[1];

/** GY-4637: keys of earlier open or same-pass test-file sweeps whose range overlaps `draft`. */
export function overlappingSweepDependencies(
  draft: Pick<PlannerDraft, 'title' | 'simplest'>,
  earlier: readonly { key: string; text: string }[],
): string[] {
  const range = testSweepRange(`${draft.title}\n${draft.simplest}`);
  if (!range) return [];
  const deps: string[] = [];
  for (const item of earlier) {
    const other = testSweepRange(item.text);
    if (other && sweepRangesOverlap(range, other) && !deps.includes(item.key)) deps.push(item.key);
  }
  return deps;
}

export async function growingSourceFilesInRepo(root: string, baseBranch = 'main'): Promise<GrowingSourceFile[]> {
  for (const ref of [`origin/${baseBranch}`, 'HEAD']) {
    try {
      const out = await defaultChildRun('git', ['-C', root, 'log', ref, '--since=7.days', '--no-renames', '--numstat', '--format=tformat:commit', '--', 'src'], { timeoutMs: 10_000 });
      return out ? parseGrowingSourceFiles(out) : [];
    } catch { /* try fallback ref */ }
  }
  return [];
}

/** One headless model run on the selected account (the planner's, the goal review's): its end and everything it printed. `name` is its registry name, one run at a time; `work` is what it is filed under. */
export async function headlessRun(root: string, config: MasterConfig, selected: Awaited<ReturnType<typeof selectAccount>>, run: { name: string; work?: string; subject: string; prompt: string; headless?: HeadlessExec; coordinatorRoot?: string; timeoutMs?: number; startupMs?: number }): Promise<{ ended: PlannerRunEnd; captured: string }> {
  const prompt = run.prompt;
  let captured = '';
  const baseExec = run.headless ?? defaultHeadlessExec();
  const exec: HeadlessExec = async (command, args, options) => {
    const output = await baseExec(command, args, options);
    captured = output;
    return output;
  };

  const ended = await onSelectedSession(selected, `${run.name} launch failed`, async () => {
    const launch = accountLaunch({ kind: selected.account?.kind, approvals: 'auto', agentArgs: [], environment: {} }, selected.account, { headless: true, repositoryRoot: root });
    const credentialMask = credentialMaskFor(config, { runtimeHomes: runtimeLoginHomes(launch.environment, launch.contract?.homeVariable, launch.kind) });
    const timeoutMs = run.timeoutMs ?? headlessRunMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let settle!: (ended: PlannerRunEnd) => void;
    const done = new Promise<PlannerRunEnd>(resolve => {
      settle = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
    });
    const started = await startHeadlessWorker({
      name: run.name,
      work: run.work ?? run.name,
      subject: run.subject,
      epoch: 1,
      principal: run.name,
      account: launch.account,
      ...(launch.loginHome ? { loginHome: { ...launch.loginHome, cliPath: config.cliPath } } : {}),
      kind: launch.kind!,
      args: launch.args,
      contract: launch.contract,
      credentialMask,
      directory: root,
      supervisor: [],
      coordinatorRoot: run.coordinatorRoot,
      environment: launch.environment,
      prompt,
      root,
      exec,
      timeoutMs,
      ...(run.startupMs !== undefined ? { startupMs: run.startupMs } : {}),
      settle: async result => settle(result),
    });
    if (started.ended) return started.ended;
    timer = setTimeout(() => {
      const bound = timeoutMs >= 60_000 ? `${Math.round(timeoutMs / 60_000)}-minute` : `${Math.max(1, Math.round(timeoutMs / 1000))}s`;
      const reason = `${run.name} ran past its ${bound} bound and was stopped`;
      liveRun(run.name)?.run.cancel(reason);
      settle({ ok: false, output: captured, containedStep: { step: 'worker', label: launch.kind!, argv: launch.args, cwd: root, env: launch.environment, error: reason } });
    }, timeoutMs);
    timer.unref?.();
    return await done;
  });
  return { ended, captured };
}

export async function runPlanner(
  root: string,
  config: MasterConfig,
  input: PlannerInput,
  deps: {
    headless?: HeadlessExec;
    coordinatorRoot?: string;
    flow?: () => Promise<FlowReport | null>;
    workSnapshot?: () => Promise<{ work?: Work[]; now?: string } | null>;
    growingSourceFiles?: () => Promise<readonly GrowingSourceFile[]> | readonly GrowingSourceFile[];
    createWork?: (body: Record<string, unknown>, idempotencyKey: string) => Promise<{ key?: string } | null>;
    select?: typeof selectAccount;
    timeoutMs?: number;
    startupMs?: number;
  } = {},
): Promise<PlannerOutcome> {
  if (!deps.createWork) return { skipped: 'no operator-agent configured to file drafts' };
  const select = deps.select ?? selectAccount;
  let selected: Awaited<ReturnType<typeof selectAccount>>;
  try { selected = await select(config, 'worker', { name: 'planner', principal: 'planner' }); }
  catch (error) { return { skipped: failureText(error) }; }

  const startedAt = new Date().toISOString();
  try {
    const brief = input.brief ?? await fleetRequest(config, 'product-brief').then(body => typeof body?.brief?.markdown === 'string' ? body.brief.markdown : null, () => null);
    const flowReport = deps.flow ? await deps.flow().catch(() => null) : await fleetRequest(config, 'flow').then((body: FlowAnswer) => 'measured' in body ? null : body, () => null);
    // GY-5627: cost per merged item, from the Costs summary's per-shipped figure.
    const costPerMerge = costPerMergeText(await fleetRequest(config, 'costs?days=7').then((body: CostSummary) => body?.windows, () => null));
    const needSnap = !input.deliveredTitles?.length || !input.closedDrafts?.length || !input.closedItems?.length;
    const snap = needSnap
      ? await (deps.workSnapshot
          ? deps.workSnapshot().catch(() => null)
          : fleetRequest(config, 'work-snapshot', { headers: settledDeliveries }).then(body => body as { work?: Work[]; now?: string }, () => null))
      : null;
    const snapNow = Date.parse(snap?.now ?? '') || Date.now();
    const deliveredTitles = input.deliveredTitles?.length
      ? input.deliveredTitles
      : Array.isArray(snap?.work) ? recentlyDeliveredTitles(snap.work, snapNow) : [];
    const closedDrafts = input.closedDrafts?.length
      ? input.closedDrafts
      : Array.isArray(snap?.work) ? recentlyClosedDrafts(snap.work, snapNow) : [];
    const closedItems = input.closedItems?.length
      ? input.closedItems
      : Array.isArray(snap?.work) ? recentlyClosedItems(snap.work, snapNow) : [];
    const growingSourceFiles = deps.growingSourceFiles ? await deps.growingSourceFiles() : await growingSourceFilesInRepo(root, config.baseBranch ?? 'main');
    const needStarved = (flowReport?.['6h'] && flowReport['6h'].starvedShare === undefined && input.starvedShare6h === undefined)
      || (flowReport?.['24h'] && flowReport['24h'].starvedShare === undefined && input.starvedShare24h === undefined);
    const daemonState = needStarved ? await readDaemonState(root, config).catch(() => null) : null;
    const starvedNow = Date.now();
    const withStarved = (window: FlowNumbers | undefined, hours: number, fromInput: number | null | undefined): FlowNumbers | null =>
      window ? { ...window, starvedShare: window.starvedShare !== undefined ? window.starvedShare : fromInput !== undefined ? fromInput : starvedShare(daemonState?.supplyHistory ?? [], hours, starvedNow) } : null;
    const prompt = plannerPrompt({ main: readGateRecord(gateRecordPath(root)), brief, flow6h: withStarved(flowReport?.['6h'], 6, input.starvedShare6h), flow24h: withStarved(flowReport?.['24h'], 24, input.starvedShare24h), growingSourceFiles, openTitles: input.openTitles, deliveredTitles, closedDrafts, closedItems, freeSlots: input.freeSlots, costPerMerge });

    const { ended, captured } = await headlessRun(root, config, selected, { name: 'planner', subject: 'Empty-board planner draft', prompt, headless: deps.headless, coordinatorRoot: deps.coordinatorRoot, timeoutMs: deps.timeoutMs, startupMs: deps.startupMs });

    const rawOutput = captured || ended.output;
    const reply = runtimeReport(rawOutput).reply ?? rawOutput;
    const drafts = parsePlannerDrafts(reply, { freeSlots: input.freeSlots, brief });
    const earlierSweeps = input.openTitles.flatMap(entry => {
      const match = /^(GY-\d+):\s*(.+)$/.exec(entry.trim());
      return match ? [{ key: match[1]!, text: match[2]! }] : [];
    });
    const filed: string[] = [];
    const draftKeys = new Map<string, string>();
    let dropped = 0;
    for (const [index, draft] of drafts.entries()) {
      const explicit = (draft.dependencies ?? []).map(title => {
        const key = draftKeys.get(title);
        if (!key) throw new Error(`Draft "${draft.title}" depends on "${title}"; name an earlier draft filed in this batch`);
        return key;
      });
      const dependencies = [...new Set([...explicit, ...overlappingSweepDependencies(draft, earlierSweeps)])];
      const created = await deps.createWork(
        {
          title: draft.title,
          why: draft.why,
          simplest: draft.simplest,
          ...(draft.goal ? { goal: draft.goal } : {}),
          type: draft.type ?? 'feature',
          priority: draft.priority ?? 2,
          criteria: [],
          ...(dependencies.length ? { dependencies } : {}),
          origin: 'planner',
          reason: 'Empty-board planner draft after 30 minutes without ready work.',
        },
        `planner-draft:${startedAt}:${index}`,
      ).catch((error: unknown) => {
        if (!isDuplicateTitle(error)) throw error;
        dropped += 1;
        return null;
      });
      if (created?.key) {
        filed.push(created.key);
        draftKeys.set(draft.title, created.key);
        earlierSweeps.push({ key: created.key, text: `${draft.title}\n${draft.simplest}` });
      }
    }
    return {
      filed,
      result: plannerResult(filed, dropped, { ok: ended.ok, output: ended.output, failure: ended.containedStep?.error }, reply),
      ...(!ended.ok && !filed.length ? { failed: true } : {}),
    };
  } finally {
    await selected.release?.('the planner run ended').catch(() => false);
  }
}

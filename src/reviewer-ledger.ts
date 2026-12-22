import { loopStateClient, migrateLoopFile, ledgerSnapshot, reapplyChanges, saveLedger } from './loop-state.js';
import { Refusal } from './model/refusal.js';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { consentAnswerSchema } from './consent-prompt.js';
import type { Work } from './model.js';
import { dataDirectory } from './install/worktree-root.js';
import { stateDirectory } from './install/layout.js';

const sha40 = z.string().regex(/^[0-9a-f]{40}$/i);
/** Max BLOCKING lines of a post-merge verdict filed as individual follow-ups. */
export const postMergeFindingsMax = 100;
/** The highest session number one request's review record carries; a request with this many sessions is spent. */
export const sessionAttemptCeiling = 50;
export const reviewRecordSchema = z.object({
  id: z.string().uuid(),
  key: z.string().min(1).max(40),
  pr: z.number().int().positive(),
  sha: sha40, baseSha: sha40, policyRevision: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative().optional(),
  profile: z.string().min(1).max(80), agentName: z.string().min(1).max(120),
  headless: z.object({ id: z.string(), kind: z.string(), reason: z.string().optional() }).optional(),
  pane: z.string().min(1).max(200).nullable(), sessionDirectory: z.string().min(1),
  requestedAt: z.string().min(1).max(40), tokenExpiresAt: z.string().min(1).max(40),
  requestId: z.string().min(1).max(64).optional(),
  attempt: z.number().int().min(1).max(sessionAttemptCeiling).optional(),
  session: z.string().min(1).max(200).optional(),
  account: z.string().min(1).max(120).optional(),
  requestClosedAt: z.string().min(1).max(40).optional(),
  headReleasedAt: z.string().min(1).max(40).optional(),
  state: z.enum(['pending', 'completed', 'expired', 'cancelled', 'failed']),
  idleSince: z.string().min(1).max(40).optional(),
  silentSince: z.string().min(1).max(40).optional(),
  silentScreen: z.string().min(1).max(64).optional(),
  delivery: z.enum(['request', 'paste']).optional(),
  consent: z.array(consentAnswerSchema).max(8).optional(),
  acknowledgedAt: z.string().min(1).max(40).optional(),
  repromptedAt: z.string().min(1).max(40).optional(),
  activeSince: z.string().min(1).max(40).optional(),
  screen: z.string().min(1).max(64).optional(),
  verdict: z.object({ state: z.string().min(1).max(40), reviewer: z.string().min(1).max(100), reviewId: z.number().int().positive(), submittedAt: z.string().min(1).max(40) }).optional(),
  closedAt: z.string().min(1).max(40).optional(),
  closeFailure: z.string().min(1).max(500).optional(),
  closeAttempts: z.number().int().min(1).max(50).optional(),
  resolution: z.string().min(1).max(900).optional(),
  checkout: z.string().min(1).max(1200).optional(),
  serve: z.string().min(1).max(1200).optional(),
  checkoutFailure: z.string().min(1).max(500).optional(),
  launching: z.literal(true).optional(),
  criteriaOnly: z.literal(true).optional(),
  reviewInputs: z.object({
    criteria: z.array(z.object({ id: z.string(), text: z.string(), proofs: z.array(z.string()) })),
    scenarioRequirements: z.array(z.object({ proof: z.string(), revision: z.number(), environment: z.string(), hash: z.string() })),
    seam: z.string().optional(),
  }).optional(),
  reviewRound: z.object({ previousHead: sha40.optional(), changesRequested: z.number().int().nonnegative(), earlierFindings: z.array(z.string().min(1).max(300)).max(10).optional() }).strip().optional(),
  mode: z.literal('control-plane').optional(),
  verdictTokenHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  launch: z.string().min(1).max(64).optional(),
  postMerge: z.literal(true).optional(),
  product: z.literal(true).optional(),
  postMergeFollowUps: z.object({ at: z.string().min(1).max(40), filed: z.array(z.object({ key: z.string().min(1).max(40), finding: z.string().min(1).max(300), index: z.number().int().min(0).optional() }).strict()).max(postMergeFindingsMax), through: z.number().int().min(0).optional(), pending: z.number().int().min(1).optional(), memory: z.number().int().min(0).optional(), failure: z.string().min(1).max(500).optional() }).strict().optional(),
}).strip();
export type ReviewRecord = z.infer<typeof reviewRecordSchema>;
export const reviewLedgerSchema = z.object({ version: z.literal(1), reviews: z.array(reviewRecordSchema).default([]) }).strict();
export type ReviewLedger = z.infer<typeof reviewLedgerSchema>;

export const sessionLedgerRetention = 50;
export const terminalSessionStates = ['completed', 'failed', 'cancelled', 'expired'] as const;
export interface SessionLedgerSpec { name: string; path: string; role: 'reviewer' | 'producer'; idleGraceMs: number }
export const reviewLedgerSpec: SessionLedgerSpec = { name: 'review ledger', path: '.mainworks/reviews.json', role: 'reviewer', idleGraceMs: 5 * 60_000 };
type LedgerRecord = { state: string; requestedAt: string; closedAt?: string; requestId?: string; requestClosedAt?: string; headReleasedAt?: string; key?: string; sha?: string; verdict?: unknown };
const live = (record: LedgerRecord) => !(terminalSessionStates as readonly string[]).includes(record.state);

/** Terminal records still referenced by an open request or an active/unreleased head verdict. */
export function pinnedSessionRecords<T extends LedgerRecord>(records: T[]): Set<T> {
  const pendingHeads = new Set(records.filter(live).map(record => `${record.key}@${record.sha}`));
  return new Set(records.filter(record => !live(record) && (!!record.requestId && !record.requestClosedAt || !!record.verdict && (!record.headReleasedAt || pendingHeads.has(`${record.key}@${record.sha}`)))));
}

/** Stop an unrecorded pane after a failed ledger write; append cleanup error if Herdr cannot confirm closure. */
export async function unrecordedPaneStopped(error: unknown, pane: string | undefined, tab: string | undefined, agentName: string, stop: () => void | Promise<void>): Promise<boolean> {
  if (!pane && !tab) return true;
  try { await stop(); return true; }
  catch (cleanup) {
    if (error instanceof Error) error.message += `; Herdr could not confirm the created pane ${pane ?? tab} closed (${cleanup instanceof Error ? cleanup.message.split('\n')[0] : String(cleanup)}), so agent ${agentName} may still be running with no ledger record: close that pane in Herdr before relaunching`;
    return false;
  }
}

export function retainSessionRecords<T extends LedgerRecord>(records: T[]): T[] {
  const pinned = pinnedSessionRecords(records);
  const terminal = records.filter(record => !live(record) && !pinned.has(record))
    .sort((a, b) => Date.parse(b.closedAt ?? b.requestedAt) - Date.parse(a.closedAt ?? a.requestedAt));
  const kept = new Set(terminal.slice(0, sessionLedgerRetention));
  return records.filter(record => live(record) || pinned.has(record) || kept.has(record));
}

export function releaseClosedRequests(records: LedgerRecord[], work: Work[], now: Date) {
  let released = 0;
  for (const record of records) {
    if (live(record)) continue;
    const item = work.find(candidate => candidate.key === record.key);
    if (record.requestId && !record.requestClosedAt) {
      const open = !!item && item.stage !== 'done' && [item.autoDispatch?.review ?? null, item.autoDispatch?.product ?? null, ...(item.autoDispatch?.producers ?? [])].some(request => !!request && request.id === record.requestId && request.state === 'requested');
      if (!open) { record.requestClosedAt = now.toISOString(); released++; }
    }
    const current = !!item && item.stage !== 'done' && !item.observation?.merged && item.candidate?.sha === record.sha;
    if (record.verdict && !record.headReleasedAt && !current) { record.headReleasedAt = now.toISOString(); released++; }
  }
  return released;
}

export async function readReviewLedger(root: string): Promise<ReviewLedger> {
  const client = await loopStateClient(root);
  await migrateLoopFile(client, 'reviews', resolve(stateDirectory(root), 'reviews.json'), value => reviewLedgerSchema.parse(value).reviews);
  const reviews = (await client.read('reviews')).map(record => reviewRecordSchema.parse(record));
  return ledgerSnapshot({ version: 1, reviews }, reviews);
}
const saveOnce = async (root: string, ledger: ReviewLedger) => saveLedger(await loopStateClient(root), 'reviews', ledger, retainSessionRecords(ledger.reviews));
export const refusalCode = (error: unknown) => error instanceof Refusal ? error.details?.code : undefined;
async function retryLedger<T>(run: () => Promise<T>, onStale?: () => Promise<void>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await run(); }
    catch (error) { if (refusalCode(error) !== 'loop-state-revision' || attempt >= 9) throw error; await onStale?.(); }
  }
}
export const saveReviewLedger = (root: string, ledger: ReviewLedger) =>
  retryLedger(() => saveOnce(root, ledger), async () => { Object.assign(ledger, reapplyChanges(ledger, await readReviewLedger(root))); });
export const updateReviewLedger = <T>(root: string, change: (ledger: ReviewLedger) => T | Promise<T>) =>
  retryLedger(async () => { const ledger = await readReviewLedger(root); const result = await change(ledger); await saveOnce(root, ledger); return result; });
export const legacyLedgerLock = (root: string) => resolve(dataDirectory(), 'review-ledger', `${createHash('sha256').update(resolve(root)).digest('hex').slice(0, 12)}.lock`);

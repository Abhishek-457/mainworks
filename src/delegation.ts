import { once } from './store/mutations.js';
import { setting } from './setting.js';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { blockingRulingActions, demand, holdDelivery, implementerIdentities, releaseLeadHold, operatorScopeIncludes, leadHoldRefusal, sliceIds, type BlockingRulingAction, type Principal, type SliceId, type Work } from './model.js';
import { save, wakeJob, type Store } from './store.js';
import { workIdByRef } from './store/locked-read.js';
import { laneOnlyProducer } from './server/principals.js';

export interface DelegationLimits { maxLeads: number; minReviewers: number; maxReviewers: number }
export const defaultDelegationLimits: DelegationLimits = { maxLeads: 3, minReviewers: 1, maxReviewers: 2 };
export const slices = [
  { id: 'product', name: 'Product' },
  { id: 'infrastructure', name: 'Infrastructure' },
  { id: 'docs-experience', name: 'Docs/experience' },
] as const;
// Coordination actions a lead may take. Anything absent is refused and recorded.
export const leadRulingActions = ['approve-plan', 'reject-plan', 'classify-failure', 'request-rerun', 'send-back'] as const;
export const leadPermittedActions = ['coordinate', ...leadRulingActions] as const;
export function leadMay(action: string) { return (leadPermittedActions as readonly string[]).includes(action); }
const rulingSchema = z.object({
  action: z.enum(leadRulingActions),
  ruleId: z.string().trim().min(1).max(200), reason: z.string().trim().min(1).max(2000),
  // The rejection an approval supersedes, named by its ruling ID, so a delayed
  // approval prepared against an earlier rejection cannot clear a newer one.
  supersedes: z.string().uuid().optional(),
  expectedRevision: z.number().int().positive().optional(),
}).strict().superRefine((data, ctx) => {
  if (data.action !== 'approve-plan' && data.supersedes) ctx.addIssue({ code: 'custom', message: 'Only an approve-plan ruling supersedes a standing plan rejection' });
});
export const routineIntakeOrigins = ['explicit-feedback', 'defect', 'unfinished-dependency', 'verification-finding'] as const;
export const humanOnlyIntakeOrigins = ['goal', 'priority', 'policy-change', 'requirement-change', 'evidence-definition-change', 'waiver', 'exceptional-promotion', 'destructive-promotion', 'ambiguity-resolution'] as const;
const intakeSchema = z.object({ origin: z.enum([...routineIntakeOrigins, ...humanOnlyIntakeOrigins]), title: z.string().trim().min(1).max(200), description: z.string().trim().max(20000).default(''), sourceWorkId: z.string().uuid().optional() }).strict();
export type SessionKind = 'human' | 'ai' | 'undeclared';
// Undeclared is reported as undeclared: an unlabelled session must never be
// displayed or treated as human.
export function sessionKind(principal?: { sessionKind?: 'human' | 'ai' }): SessionKind { return principal?.sessionKind ?? 'undeclared'; }
export function classifyIntake(origin: string) { return routineIntakeOrigins.includes(origin as any) ? 'routine' : humanOnlyIntakeOrigins.includes(origin as any) ? 'human-only' : 'unknown'; }

async function mutateOnce<T>(store: Store, actor: Principal, key: string, input: unknown, run: (db: pg.PoolClient, now: Date) => Promise<T>): Promise<T> {
  return store.transaction((db, now) => once(db, actor, key, input, () => run(db, now)));
}

/** The environment variables the limits are read from, in the order an installer sets them. */
export const delegationLimitVariables = ['MAINWORKS_MAX_SLICE_LEADS', 'MAINWORKS_MIN_REVIEWERS', 'MAINWORKS_MAX_REVIEWERS'] as const;
export type DelegationLimitVariable = typeof delegationLimitVariables[number];
const limitDefaults: Record<DelegationLimitVariable, number> = { MAINWORKS_MAX_SLICE_LEADS: 3, MAINWORKS_MIN_REVIEWERS: 1, MAINWORKS_MAX_REVIEWERS: 2 };
const countLeads = (principals: Roster) => principals.filter(p => p.role === 'slice-lead').length;
type Roster = readonly Pick<Principal, 'id' | 'role' | 'grants' | 'proofs' | 'deploymentProviders'>[];
// A reviewer slot is held only by a producer whose roster entry carries proof patterns (GY-1879): a
// lane-only producer and a producer configured with no proofs hold none.
const proofProducer = (p: Pick<Principal, 'role' | 'proofs'>) => p.role === 'producer' && !!p.proofs?.length;
const countProducers = (principals: Roster) => principals.filter(proofProducer).length;

/**
 * The values an installer sets from the principal set it generates: the defaults, widened
 * to cover every lead and producer in the roster. Any explicit value already deployed is
 * kept when it covers the roster, so a re-run never narrows a limit an operator raised.
 */
export function requiredDelegationLimits(principals: Roster, deployed: Record<string, string | undefined> = {}): Record<DelegationLimitVariable, string> {
  const widened = (name: DelegationLimitVariable, needed: number) => {
    const explicit = Number(deployed[name]);
    return String(Math.max(limitDefaults[name], needed, Number.isInteger(explicit) && explicit > 0 ? explicit : 0));
  };
  return {
    MAINWORKS_MAX_SLICE_LEADS: widened('MAINWORKS_MAX_SLICE_LEADS', countLeads(principals)),
    MAINWORKS_MIN_REVIEWERS: widened('MAINWORKS_MIN_REVIEWERS', 0),
    MAINWORKS_MAX_REVIEWERS: widened('MAINWORKS_MAX_REVIEWERS', countProducers(principals)),
  };
}

/**
 * Where each deployed value fails to cover the principal set: the variable, what is deployed
 * (`null` when unset), and the value to set. A drift entry is the exact sentence an operator
 * or installer acts on; the server derives a start-up limit from the same roster so an
 * uncovered value warns instead of refusing an install that was already running.
 */
export interface DelegationLimitDrift { variable: DelegationLimitVariable; deployed: string | null; required: string; principals: number; reason: string }
export function delegationLimitDrift(principals: Roster, env: Record<string, string | undefined> = {}): DelegationLimitDrift[] {
  const drift: DelegationLimitDrift[] = [];
  const check = (variable: DelegationLimitVariable, count: number, noun: string) => {
    const deployed = setting(variable, env) ?? null;
    const limit = deployed === null ? limitDefaults[variable] : Number(deployed);
    if (Number.isInteger(limit) && limit > 0 && count > limit) drift.push({ variable, deployed, required: String(count), principals: count,
      reason: deployed === null
        ? `${variable} is unset and its default of ${limit} does not cover the ${count} ${noun} principals configured in MAINWORKS_PRINCIPALS; the limit is derived as ${count} for this start. Set ${variable}=${count} on the deployment so the value is explicit.`
        : `${variable}=${deployed} no longer covers the ${count} ${noun} principals configured in MAINWORKS_PRINCIPALS. Set ${variable}=${count} on the deployment.` });
  };
  check('MAINWORKS_MAX_SLICE_LEADS', countLeads(principals), 'slice-lead');
  check('MAINWORKS_MAX_REVIEWERS', countProducers(principals), 'producer');
  return drift;
}

/**
 * The limits a server runs with. An explicit variable is authoritative. An unset one derives
 * from the principals already configured: the default, or the roster size when the roster is
 * larger, so a new default can never refuse an installation that was starting before it. The
 * derivation is reported as drift, never silently.
 */
export function delegationLimits(env: NodeJS.ProcessEnv = process.env, principals: Roster = []): DelegationLimits {
  const integer = (name: DelegationLimitVariable, derived: number) => {
    if (setting(name, env) === undefined) return Math.max(limitDefaults[name], derived);
    const value = Number(setting(name, env)); demand(Number.isInteger(value) && value > 0, `${name} must be a positive integer`, 500); return value;
  };
  const result = { maxLeads: integer('MAINWORKS_MAX_SLICE_LEADS', countLeads(principals)), minReviewers: integer('MAINWORKS_MIN_REVIEWERS', 0), maxReviewers: integer('MAINWORKS_MAX_REVIEWERS', countProducers(principals)) };
  demand(result.minReviewers <= result.maxReviewers, 'Reviewer minimum cannot exceed maximum', 500);
  return result;
}

/**
 * Roster validation at start-up. Separation-of-duties rules refuse outright: they are the
 * security-relevant configuration. The capacity limits distinguish the principals this
 * installation already ran with (`known`, the producers and leads it seeded before) from
 * ones added since: an over-limit roster of known principals starts with an attention item
 * naming the variable and value to set, and only a principal added beyond the limit is
 * refused, with the same variable and value in the refusal. Without a known set every
 * principal counts as new, which is the strict check a fresh configuration gets.
 */
export function validateDelegationPrincipals(principals: (Principal & { token?: string })[], limits = defaultDelegationLimits, known?: readonly string[]): { attention: string[] } {
  const attention: string[] = [];
  const leads = principals.filter(p => p.role === 'slice-lead');
  const producers = principals.filter(p => p.role === 'producer'), reviewers = producers.filter(proofProducer);
  const overLimit = (group: Principal[], limit: number, variable: DelegationLimitVariable, what: string) => {
    if (group.length <= limit) return;
    const added = known ? group.filter(p => !known.includes(p.id)).map(p => p.id) : group.map(p => p.id);
    const fix = `set ${variable}=${group.length} on the deployment`;
    demand(!added.length, `${what} limit exceeded: ${group.length}/${limit}; ${fix} before adding ${added.join(', ')}`);
    attention.push(`${what} limit exceeded: ${group.length}/${limit}; the ${group.length} configured principals were already running here, so the server started and enforces ${group.length}. ${fix[0].toUpperCase()}${fix.slice(1)}.`);
  };
  overLimit(leads, limits.maxLeads, 'MAINWORKS_MAX_SLICE_LEADS', 'Slice lead');
  for (const lead of leads) demand(lead.sessionKind === 'ai' && lead.slice && sliceIds.includes(lead.slice), 'Slice leads must be AI sessions assigned to a formal slice');
  for (const slice of sliceIds) demand(leads.filter(p => p.slice === slice).length <= 1, `Slice ${slice} already has a lead`);
  overLimit(reviewers, limits.maxReviewers, 'MAINWORKS_MAX_REVIEWERS', 'Independent review/proof agent');
  // Review/proof agents are shared and independent: never a lead identity, never
  // bound to one slice. Co-located credentials are not a separation of duties.
  const leadIds = new Set(leads.map(p => p.id));
  for (const reviewer of producers) {
    demand(!leadIds.has(reviewer.id), `Producer ${reviewer.id} cannot also hold slice-lead authority`);
    demand(!reviewer.slice, `Producer ${reviewer.id} must remain independent of every slice`);
  }
  // Uniqueness is checked across the whole roster, not only among leads: a lead
  // sharing an ID or credential with a worker, coordinator, or producer is one
  // identity holding two authorities, which is what separation of duties exists
  // to prevent. Checked after the role-overlap rules so the specific refusal is
  // the one the operator reads.
  demand(new Set(principals.map(p => p.id)).size === principals.length, 'Slice leads require distinct principals and credentials');
  const tokens = principals.map(p => p.token).filter((token): token is string => !!token);
  demand(new Set(tokens).size === tokens.length, 'Slice leads require distinct principals and credentials');
  // Bootstrap (no leads) keeps working without any producer configured.
  if (leads.length) demand(reviewers.length >= limits.minReviewers, `Slice delegation requires at least ${limits.minReviewers} independent review/proof agent(s): ${reviewers.length} configured`);
  return { attention };
}

export { implementerIdentities } from './model.js';

// AC-4 independence, decided from the work item's own history and the configured
// roster, so trust cannot be minted by an implementer or by lead authority.
export function producerIndependenceRefusal(actor: Principal, work: Work, roster: Principal[] = []): string | null {
  const identities = [actor, ...roster.filter(p => p.id === actor.id)];
  if (implementerIdentities(work).includes(actor.id))
    return `Evidence for ${work.key} requires a producer identity distinct from its implementers; ${actor.id} has held an assignment on it`;
  if (identities.some(p => p.role === 'slice-lead'))
    return `Slice leads coordinate and never produce evidence; ${actor.id} holds slice-lead authority`;
  if (work.slice && identities.some(p => p.slice === work.slice))
    return `Evidence for slice ${work.slice} requires a producer independent of that slice; ${actor.id} is bound to it`;
  return null;
}

// A slice's engineers: two items held by one worker are two worker rows but one engineer.
export function activeEngineers(work: Work[], slice: SliceId, now: number): Set<string> {
  return new Set(work.filter(w => w.slice === slice && w.lease && Date.parse(w.lease.expiresAt) > now).map(w => w.lease!.owner));
}

// Every identity the dashboard renders carries its own declared session kind, so
// the human/AI distinction is read from data instead of assumed from a role.
export function delegationSnapshot(principals: Principal[], work: Work[], now: number, limits = defaultDelegationLimits) {
  const leads = principals.filter(p => p.role === 'slice-lead');
  const identify = (id: string) => {
    const principal = principals.find(p => p.id === id);
    return { id, displayName: principal?.displayName ?? null, role: principal?.role ?? null, sessionKind: sessionKind(principal) };
  };
  return { limits, slices: slices.map(slice => {
    const lead = leads.find(p => p.slice === slice.id);
    const items = work.filter(w => w.slice === slice.id);
    const workers = items.filter(w => w.lease && Date.parse(w.lease.expiresAt) > now);
    return { ...slice, lead: lead ? identify(lead.id) : null,
      engineers: [...activeEngineers(items, slice.id, now)].map(identify),
      workers: workers.map(w => ({ key: w.key, ...identify(w.lease!.owner) })),
      bottlenecks: items.filter(w => w.blocker || w.leadHold || w.gates.some(g => !g.passed))
        .map(w => ({ key: w.key, reason: w.blocker ?? leadHoldRefusal(w) ?? w.gates.find(g => !g.passed)?.reasons[0] ?? 'Awaiting a gate decision' })) };
  // The snapshot lists every producer that is not lane-only; the reviewer limits count only proof holders.
  }), reviewers: principals.filter(p => p.role === 'producer' && !laneOnlyProducer(p)).map(p => identify(p.id)) };
}

export async function recordLeadRuling(store: Store, actor: Principal, id: string, input: unknown, key: string) {
  demand(actor.role === 'slice-lead' && actor.slice, 'Slice lead permission required', 403);
  const data = rulingSchema.parse(input);
  return mutateOnce(store, actor, key, { command: 'lead.ruling', id, data }, async (db, now) => {
    const work = (await db.query(`SELECT document FROM work_items WHERE id = ${workIdByRef('$1')}`, [id])).rows[0]?.document as Work | undefined;
    demand(work, 'Work item not found', 404); demand(work.slice === actor.slice, 'Slice leads may coordinate only their own slice', 403);
    // Delivery is an immutable snapshot. A ruling must never bump a delivered
    // item's revision or attach new state to it; use a follow-up task.
    demand(work.stage !== 'done', 'Delivered work is immutable; rulings cannot rewrite it, so create a follow-up task', 409);
    demand(data.expectedRevision === undefined || data.expectedRevision === work.revision, 'Task revision changed; reload before ruling');
    // A hold is owned by the ruling that raised it. An approval clears one only
    // by naming that ruling, so an approval prepared against an earlier
    // rejection can never release a newer rejection it never saw.
    const standingRejection = work.leadHold?.action === 'reject-plan' && work.leadHold.leadId === actor.id ? work.leadHold : null;
    if (data.action === 'approve-plan') {
      if (data.supersedes) demand(standingRejection?.rulingId === data.supersedes, standingRejection ? `Standing plan rejection is ruling ${standingRejection.rulingId}; reload before approving` : 'No plan rejection of this lead stands to supersede; reload before approving');
      else demand(!standingRejection, `Approving over standing plan rejection ${standingRejection?.rulingId} must name the ruling it supersedes`);
    }
    const ruling = { id: randomUUID(), workId: work.id, leadId: actor.id, slice: actor.slice, ...data, at: now.toISOString() };
    await db.query('INSERT INTO lead_rulings(id,work_id,lead_id,slice_id,action,rule_id,reason) VALUES($1,$2,$3,$4,$5,$6,$7)', [ruling.id, work.id, actor.id, actor.slice, data.action, data.ruleId, data.reason]);
    // A blocking ruling is not advice: it takes merge authorization away in this
    // same transaction and leaves durable state the gate and the broker refuse on.
    if ((blockingRulingActions as readonly string[]).includes(data.action))
      holdDelivery(work, { action: data.action as BlockingRulingAction, rulingId: ruling.id, leadId: actor.id, slice: actor.slice!, ruleId: data.ruleId, reason: data.reason, at: ruling.at });
    // The one lead-side recovery: approving a plan supersedes that plan's own
    // rejection, and only the rejection the approval named. A send-back demands
    // new implementation, so only the operator rework lifecycle clears it.
    if (data.action === 'approve-plan' && data.supersedes && standingRejection) releaseLeadHold(work);
    await save(db, work, actor.id, `lead.${data.action}`, now, { ruleId: data.ruleId, reason: data.reason, ...(data.supersedes ? { supersedes: data.supersedes } : {}) });
    // A ruling withdraws the merge authorization; the observation that follows fails the
    // check and dequeues the pull request (GY-258) rather than waiting for its next reading.
    if (work.submission) await wakeJob(db, work.id);
    return { ruling, work };
  });
}

// Refusals are recorded outside the mutation transaction, which rolls back.
// `scoped` false writes an unscoped ledger entry: the attempt is still history,
// but it never appends to a work item the actor has no authority over. A refusal
// that names no existing item — creating work, or a call against an unknown id —
// has no ledger to append to at all and is therefore always unscoped, but it is
// still written: a forbidden request must never be silent history.
async function recordRefusal(store: Store, actor: Principal, id: string | null, kind: string, payload: (work?: Work) => Record<string, unknown>, scoped: (work: Work) => boolean = () => true) {
  await store.transaction(async (db, now) => {
    const work = id ? (await db.query(`SELECT document FROM work_items WHERE id = ${workIdByRef('$1')}`, [id])).rows[0]?.document as Work | undefined : undefined;
    await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES($1,$2,$3,$4)', [work && scoped(work) ? work.id : null, actor.id, kind, JSON.stringify({ ...payload(work), at: now.toISOString() })]);
  });
}

// Every forbidden lead request is recorded here, whatever route refused it, so
// the ledger does not depend on which handler happened to match first.
export async function recordLeadViolation(store: Store, actor: Principal, id: string | null, attemptedAction: string) {
  demand(actor.role === 'slice-lead', 'Slice lead permission required', 403);
  // The same slice check rulings use. A forbidden request aimed at another slice
  // is recorded against no ledger, with both the target and the source named, so
  // a lead cannot write into a slice it does not coordinate. A request that names
  // no item carries a null target and is recorded unscoped for the same reason.
  await recordRefusal(store, actor, id, 'lead.action.refused', work => ({
    attemptedAction, slice: actor.slice ?? null, targetKey: work?.key ?? null, targetSlice: work?.slice ?? null,
    reason: !work || work.slice === actor.slice ? 'Action exceeds slice-lead authority' : 'Action exceeds slice-lead authority and targets another slice',
  }), work => work.slice === actor.slice);
}

export async function recordEvidenceRefusal(store: Store, actor: Principal, id: string, proof: unknown, reason: string) {
  await recordRefusal(store, actor, id, 'evidence.producer.refused', () => ({ proof: typeof proof === 'string' ? proof : null, producer: actor.id, role: actor.role, reason }));
}

export async function recordIntake(store: Store, actor: Principal, input: unknown, key: string) {
  const data = intakeSchema.parse(input);
  demand(actor.role === 'admin' || actor.role === 'operator-agent' || actor.role === 'slice-lead', 'Intake permission required', 403);
  // Human-only origins belong to a declared human session, not to a role. An
  // admin credential that declares `ai`, or declares nothing, is not a human
  // operator. Routine intake is untouched, so bootstrap coordination is unchanged.
  if (classifyIntake(data.origin) !== 'routine') {
    demand(actor.role === 'admin', `${data.origin} intake is human-only`, 403);
    demand(sessionKind(actor) === 'human', `${data.origin} intake requires a declared human session; ${actor.id} is ${sessionKind(actor)}`, 403);
  }
  return mutateOnce(store, actor, key, { command: 'intake', data }, async (db, now) => {
    if (data.sourceWorkId) {
      // Existence is not authority: the cited source must be inside the actor's
      // own scope, or its history would gain an entry from outside that scope.
      const source = (await db.query('SELECT document FROM work_items WHERE id=$1', [data.sourceWorkId])).rows[0]?.document as Work | undefined;
      demand(source, 'Source work item not found', 404);
      demand(operatorScopeIncludes(actor, source), 'Source work item is outside this operator-agent scope', 403);
      demand(actor.role !== 'slice-lead' || source.slice === actor.slice, 'Slice leads may cite only their own slice', 403);
    }
    const item = { id: randomUUID(), ...data, submittedBy: actor.id, state: 'backlog', createdAt: now.toISOString() };
    await db.query('INSERT INTO intake_items(id,origin,title,description,source_work_id,submitted_by) VALUES($1,$2,$3,$4,$5,$6)', [item.id, data.origin, data.title, data.description, data.sourceWorkId ?? null, actor.id]);
    await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES($1,$2,$3,$4)', [data.sourceWorkId ?? null, actor.id, 'intake.created', JSON.stringify({ intake: item })]);
    return item;
  });
}


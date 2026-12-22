import { z } from 'zod';
import { demand } from '../../model.js';
import { workIdByRef } from '../../store/locked-read.js';
import { once, record } from '../../store/mutations.js';
import { mintCaretakerIdentity } from '../auth.js';
import { Next, defineRoutes, parseJson } from '../routes.js';

/**
 * GY-3593: the caretaker reads everything; it writes only an account's quota mark, an unblock, a
 * new item and its own report. Every other write — release, close, rework, requirements, a human
 * request's answer, a role change, code — is refused here, ahead of the route table.
 */
const permitted = [
  /^POST \/api\/work$/,
  /^POST \/api\/work\/[^/]+\/unblock$/,
  /^POST \/api\/agent-registry\/accounts\/[^/]+\/quota$/,
  /^POST \/api\/caretaker\/reports$/,
];
export const caretakerScope = defineRoutes('caretaker-scope', [{
  method: '*', path: /^\/api\//,
  async handle({ actor, req, url }) {
    if (actor.role !== 'caretaker' || req.method === 'GET') return Next;
    const route = `${req.method} ${url.pathname}`;
    demand(permitted.some(pattern => pattern.test(route)), `The caretaker may only read, correct an account's quota mark, unblock, file an item and save its report; ${route} is none of those`, 403);
    return Next;
  },
}]);

/** The newest caretaker report's lines, or null before the first. */
export async function newestCaretakerReport(db: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> }) {
  const row = (await db.query(`SELECT payload, created_at FROM events WHERE kind='caretaker.report' ORDER BY created_at DESC, seq DESC LIMIT 1`)).rows[0];
  if (!row) return null;
  const lines: string[] = row.payload.lines;
  return { at: new Date(row.created_at).toISOString(), lines, needsOwner: lines.filter(line => /^needs the owner:/i.test(line)).map(line => line.replace(/^needs the owner:\s*/i, '')) };
}

/**
 * GY-5269: a fault the dashboard itself reported through POST /api/caretaker/faults — a script error that escaped
 * it, an API read that failed, or a loading line that stayed for over 10 s. Each report is one `caretaker.fault`
 * row keyed by page and kind, the key a fault filing dedupes on, with the page, the version the page ran and a
 * short detail that carries no item content.
 */
export const caretakerFaultKind = 'caretaker.fault';
/** How long a reported fault stays on the Caretaker list: a day after the last session saw it. */
export const caretakerFaultWindowMs = 24 * 60 * 60_000;
export const clientFaultSchema = z.object({
  /** The dashboard page that saw it: its view id, or `item` for an open change. */
  route: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'a page is a view id'),
  kind: z.enum(['error', 'failed_request', 'stuck_loading']),
  detail: z.string().trim().min(1).max(300),
  version: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
}).strict();
export interface CaretakerFault extends z.infer<typeof clientFaultSchema> {
  /** The page and kind, as the fault filing's key names them. */
  faultKey: string;
  /** The list's one sentence, and the page that shows it. */
  summary: string; view: string;
  /** When it was last seen, and by how many sessions. */
  at: string; count: number;
}
const faultSummary = (fault: Pick<CaretakerFault, 'kind' | 'detail'>) => ({
  error: `Dashboard error: ${fault.detail}`,
  failed_request: `Dashboard read failed: ${fault.detail}`,
  stuck_loading: `Dashboard stuck on “${fault.detail}” for over 10 s`,
})[fault.kind];

/**
 * Each dashboard fault seen in the last day, one per page and kind — its newest report's words, and how many
 * sessions reported it — newest first: `/api/status` carries it as `dashboardFaults`, for the Caretaker list.
 */
export async function caretakerFaults(db: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> }, now = Date.now()): Promise<CaretakerFault[]> {
  const rows = (await db.query(`SELECT payload, created_at FROM events WHERE kind = $1 AND created_at > $2 ORDER BY created_at DESC, seq DESC LIMIT 1000`, [caretakerFaultKind, new Date(now - caretakerFaultWindowMs)])).rows;
  const faults = new Map<string, CaretakerFault>();
  for (const row of rows) {
    const fault = row.payload as CaretakerFault;
    const seen = faults.get(fault.faultKey);
    if (seen) seen.count++;
    else faults.set(fault.faultKey, { ...fault, summary: faultSummary(fault), view: fault.route, at: new Date(row.created_at).toISOString(), count: 1 });
  }
  return [...faults.values()];
}

/**
 * GY-5436: a Mainworks fault the caretaker asked the loop to file (`caretaker fault TITLE DESCRIPTION`), and where it
 * went — the item the upstream install (or this one, when it manages Mainworks) filed it as, with the address that opens
 * it, or why it was not filed. The loop records each attempt through POST /api/caretaker/filings as one `caretaker.filing`
 * row; `/api/status` carries the newest record of each fault for a day, for the Caretaker list.
 */
export const caretakerFilingKind = 'caretaker.filing';
/** How long a filed fault stays on the Caretaker list. */
export const caretakerFilingWindowMs = 24 * 60 * 60_000;
export const caretakerFilingSchema = z.object({
  faultKey: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  /** The item it was filed as; null when it was not filed. */
  key: z.string().regex(/^[A-Z][A-Z0-9]*-[A-Z0-9]+$/).nullable(),
  /** Where that item opens: its address on this install (`#GY-N`) or on the upstream one; null when there is none. */
  href: z.string().trim().min(1).max(1000).nullable(),
  /** Why it was not filed, in one line; null once it is. */
  reason: z.string().trim().min(1).max(300).nullable(),
}).strict();
export type CaretakerFilingInput = z.infer<typeof caretakerFilingSchema>;
/** One fault as `/api/status` lists it: the loop's record, and when it was last made. */
export interface CaretakerFiling extends CaretakerFilingInput {
  at: string;
}

/**
 * Each fault the caretaker asked to file in the last day, newest record first and each fault once: `/api/status` carries
 * it as `caretakerFilings`, for the Caretaker list.
 */
export async function caretakerFilings(db: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> }, now = Date.now()): Promise<CaretakerFiling[]> {
  const rows = (await db.query(`SELECT payload, created_at FROM events WHERE kind = $1 AND created_at > $2 ORDER BY created_at DESC, seq DESC LIMIT 1000`, [caretakerFilingKind, new Date(now - caretakerFilingWindowMs)])).rows;
  const filings = new Map<string, CaretakerFiling>();
  for (const row of rows) {
    const filing = row.payload as CaretakerFiling;
    if (!filings.has(filing.faultKey)) filings.set(filing.faultKey, { ...filing, at: new Date(row.created_at).toISOString() });
  }
  return [...filings.values()];
}

// Each line says what kind it is: checked, fixed, filed or needs the owner.
const report = z.object({ lines: z.array(z.string().trim().max(300).regex(/^(checked|fixed|filed|needs the owner):\s*\S/i, 'Start each line with checked:, fixed:, filed: or needs the owner:')).min(1).max(12) }).strict();
const dispatchRefusal = z.object({ work: z.string().trim().min(1).max(200), profile: z.string().trim().min(1).max(200), reason: z.string().trim().min(1).max(1000) }).strict();
export const caretakerRoutes = defineRoutes('caretaker', [
  { method: 'POST', path: '/api/caretaker-identity', handle: async ({ services, actor }) => mintCaretakerIdentity(services, actor) },
  { method: 'POST', path: '/api/caretaker/dispatch-refusal', async handle(context) {
    const { actor, services } = context;
    demand(actor.role === 'coordinator' || actor.role === 'admin', 'Only the coordinator records a caretaker dispatch refusal', 403);
    const { work: target, profile, reason } = dispatchRefusal.parse(await parseJson(context, 4096));
    return services.engine.store.transaction(db => once(db, actor, context.idempotencyKey(), { command: 'caretaker.dispatch.refused', target, profile, reason }, async () => {
      const row = (await db.query(`SELECT id, key FROM work_index WHERE id = ${workIdByRef('$1')}`, [target])).rows[0] as { id: string; key: string } | undefined;
      demand(row, `Unknown work item ${target}`, 404);
      await record(db, { id: row.id }, actor.id, 'caretaker.dispatch.refused', { details: { profile, reason } });
      return { recorded: true, work: row.id, key: row.key, profile, reason };
    }));
  } },
  { method: 'POST', path: '/api/caretaker/reports', async handle(context) {
    const { actor, services } = context;
    demand(actor.role === 'caretaker' || actor.role === 'admin', 'Only the caretaker saves a caretaker report', 403);
    const { lines } = report.parse(await parseJson(context, 20_000));
    return services.engine.store.transaction(db => once(db, actor, context.idempotencyKey(), { command: 'caretaker.report', lines }, async () => {
      const row = (await db.query("INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,'caretaker.report',$2) RETURNING seq", [actor.id, JSON.stringify({ lines })])).rows[0];
      return { id: Number(row.seq), saved: lines.length };
    }));
  } },
  { method: 'GET', path: '/api/caretaker/reports', handle: async ({ services }) => ({ report: await newestCaretakerReport(services.engine.store.pool) }) },
  // GY-5269: the dashboard's own report of a fault it saw. Any signed-in session reports; the row names who did.
  { method: 'POST', path: '/api/caretaker/faults', async handle(context) {
    const fault = clientFaultSchema.parse(await parseJson(context, 4_000));
    const payload = { faultKey: `${fault.route}:${fault.kind}`, ...fault };
    const row = (await context.services.engine.store.pool.query(`INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3) RETURNING seq, created_at`,
      [context.actor.id, caretakerFaultKind, JSON.stringify(payload)])).rows[0];
    return { id: Number(row.seq), faultKey: payload.faultKey, at: new Date(row.created_at).toISOString() };
  } },
  // GY-5436: the loop records where each caretaker fault went, for the Caretaker list. Only the loop and the operator write it.
  { method: 'POST', path: '/api/caretaker/filings', async handle(context) {
    const { actor, services } = context;
    demand(actor.role === 'coordinator' || actor.role === 'admin', 'Only the loop records where a caretaker fault was filed', 403);
    const filing = caretakerFilingSchema.parse(await parseJson(context, 4_000));
    const row = (await services.engine.store.pool.query(`INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3) RETURNING seq, created_at`,
      [actor.id, caretakerFilingKind, JSON.stringify(filing)])).rows[0];
    return { id: Number(row.seq), at: new Date(row.created_at).toISOString() };
  } },
]);

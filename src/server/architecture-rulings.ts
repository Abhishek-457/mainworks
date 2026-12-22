// GY-4980, GY-5111: Investigate on an inferred link of an architecture map files one read-only
// investigator ask; the loop's pass files at most five for edges without a ruling, and at most
// three component brief asks for internal components whose shape fingerprint has no brief and no
// brief in 24 h. Verdicts become rulings; validated component answers become rows in architecture_briefs.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { demand, type Principal } from '../model.js';
import type { Services } from './routes.js';
import type { ArchitectureDocument, Component, Edge, Evidence } from '../architecture/extract.js';
import type { InvestigatorNote } from '../investigator.js';
import { evidenceFingerprint, investigationQuestion, investigable, isOpen, sameKey, verdictOf, type AskView, type Ruling } from '../architecture/rulings.js';
import { briefable, briefQuestion, evidencePath, maxBriefAsksPerPass, parseBriefNote, type ComponentBrief } from '../architecture/briefs.js';
import { activeInvestigatorHost } from './investigator-ask-queue.js';
import { gitRunnerFor } from '../merge-writer/local-observation.js';
import { setting } from '../setting.js';

/** The asks one pass of the loop files: the rest wait for the next pass. */
export const maxAsksPerPass = 5;

const id = z.string().min(1).max(200);
const evidenceEntry = z.object({ path: z.string(), line: z.number().int(), text: z.string() }).passthrough();
/** The parts of a document an investigation reads; every other field passes through to the view unchanged. */
const documentSchema = z.object({
  revision: z.string().min(1).max(200),
  components: z.array(z.object({ id, name: z.string() }).passthrough()),
  edges: z.array(z.object({ from: id, to: id, kind: z.string().min(1).max(40), confidence: z.string().min(1).max(40), evidence: z.array(evidenceEntry), table: z.string().max(200).optional() }).passthrough()),
}).passthrough();
const investigateSchema = z.object({
  repository: z.string().min(1).max(200).optional(),
  document: documentSchema.optional(),
  revision: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  edge: z.object({ from: id, to: id, kind: z.string().min(1).max(40), table: z.string().max(200).nullable().optional() }).strict().optional(),
  host: z.string().min(1).max(200).optional(),
}).strict();
const briefSchema = z.object({
  repository: z.string().min(1).max(200).optional(),
  document: documentSchema.optional(),
  revision: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  component: id.optional(),
  host: z.string().min(1).max(200).optional(),
}).strict();

const scoped = (actor: Principal, repository: string) => demand(actor.role !== 'operator-agent' || !!actor.scope?.repositories.includes(repository), 'Repository is outside operator-agent scope', 403);

interface AskRow {
  id: string; repository: string; revision: string;
  subject: 'edge' | 'component'; component_id: string | null; component_name: string | null;
  from_id: string | null; to_id: string | null; from_name: string | null; to_name: string | null; kind: string | null; table_name: string | null;
  fingerprint: string; evidence: Evidence[] | null; question: string; host: string | null; state: AskView['state']; by_principal: string; note: InvestigatorNote | null;
  ruling: Ruling['ruling'] | null; created_at: string | Date; finished_at: string | Date | null;
}
interface BriefRow {
  repository: string; component_id: string; fingerprint: string; revision: string;
  name: string; purpose: string; responsibilities: string[]; gotchas: string[]; evidence: string[];
  ask_id: string | null; by_principal: string; at: string | Date;
}
const iso = (value: string | Date | null) => value ? new Date(value).toISOString() : null;
const askView = (row: AskRow): AskView => ({
  id: row.id, repository: row.repository, revision: row.revision,
  subject: row.subject ?? 'edge', component_id: row.component_id ?? null, component_name: row.component_name ?? null,
  from: row.from_id, to: row.to_id, from_name: row.from_name, to_name: row.to_name,
  kind: row.kind, table: row.table_name, fingerprint: row.fingerprint, evidence: row.evidence, question: row.question, state: row.state, host: row.host,
  by: row.by_principal, note: row.note, ruling: row.ruling, created_at: iso(row.created_at)!, finished_at: iso(row.finished_at),
});
const briefView = (row: BriefRow): ComponentBrief => ({
  repository: row.repository, component_id: row.component_id, fingerprint: row.fingerprint, revision: row.revision,
  name: row.name, purpose: row.purpose, responsibilities: row.responsibilities ?? [], gotchas: row.gotchas ?? [], evidence: row.evidence ?? [],
  ask_id: row.ask_id, by: row.by_principal, at: iso(row.at)!,
});
const askColumns = 'id, repository, revision, subject, component_id, component_name, from_id, to_id, from_name, to_name, kind, table_name, fingerprint, evidence, question, host, state, by_principal, note, ruling, created_at, finished_at';
const briefColumns = 'repository, component_id, fingerprint, revision, name, purpose, responsibilities, gotchas, evidence, ask_id, by_principal, at';
const key = (edge: Edge) => ({ from: edge.from, to: edge.to, kind: edge.kind, fingerprint: evidenceFingerprint(edge.evidence) });

async function storedDocument(services: Services, repository: string, revision?: string): Promise<ArchitectureDocument | null> {
  const pool = services.engine.store.pool;
  const row = revision
    ? (await pool.query('SELECT revision, document, same_as FROM architecture_graphs WHERE repository = $1 AND revision = $2', [repository, revision])).rows[0]
    : (await pool.query('SELECT revision, document, same_as FROM architecture_graphs WHERE repository = $1 ORDER BY created_at DESC LIMIT 1', [repository])).rows[0];
  if (!row) return null;
  const doc = row.document ?? (await pool.query('SELECT document FROM architecture_graphs WHERE repository = $1 AND revision = $2', [repository, row.same_as])).rows[0]?.document ?? null;
  return doc ? { ...doc, revision: row.revision } as ArchitectureDocument : null;
}

/** Every ruling and ask of a repository: the panel's reads, and what the next pass and the view are computed from. */
export async function readRulings(services: Services, repository: string): Promise<{ rulings: Ruling[]; asks: AskView[] }> {
  const asks = (await services.engine.store.pool.query(`SELECT ${askColumns} FROM architecture_asks WHERE repository = $1 ORDER BY created_at, id`, [repository])).rows.map(askView);
  const rows = (await services.engine.store.pool.query(
    'SELECT repository, from_id, to_id, kind, fingerprint, ruling, reason, ask_id, by_principal, at FROM architecture_rulings WHERE repository = $1 ORDER BY at, ask_id', [repository],
  )).rows as { repository: string; from_id: string; to_id: string; kind: string; fingerprint: string; ruling: Ruling['ruling']; reason: string; ask_id: string | null; by_principal: string; at: string | Date }[];
  const rulings = rows.flatMap((row): Ruling[] => {
    const ask = row.ask_id ? asks.find(entry => entry.id === row.ask_id) : undefined;
    return ask ? [{ repository: row.repository, from: row.from_id, to: row.to_id, from_name: ask.from_name ?? row.from_id, to_name: ask.to_name ?? row.to_id, kind: row.kind, table: ask.table, fingerprint: row.fingerprint, ruling: row.ruling, reason: row.reason, by: row.by_principal, at: iso(row.at)!, ask }] : [];
  });
  return { rulings, asks };
}

/** Every stored component brief of a repository, newest first per component. */
export async function readBriefs(services: Services, repository: string): Promise<ComponentBrief[]> {
  const { rows } = await services.engine.store.pool.query(
    `SELECT ${briefColumns} FROM architecture_briefs WHERE repository = $1 ORDER BY at DESC, component_id`,
    [repository],
  );
  return (rows as BriefRow[]).map(briefView);
}

/** GET /api/architecture/rulings?repository: the rulings with the ask each came from; a viewer may read them. */
export async function listRulings(services: Services, actor: Principal, repository: string) {
  scoped(actor, repository);
  return { rulings: (await readRulings(services, repository)).rulings };
}

/** GET /api/architecture/briefs?repository: the component briefs of a repository; a viewer may read them. */
export async function listBriefs(services: Services, actor: Principal, repository: string) {
  scoped(actor, repository);
  return { briefs: await readBriefs(services, repository) };
}

/** GET /api/investigator-asks?repository&id: asks on the map's inferred links and component briefs (or one ask when id is given); a viewer may read them. */
export async function listAsks(services: Services, actor: Principal, repository: string, askId?: string | null) {
  scoped(actor, repository);
  const asks = (await readRulings(services, repository)).asks;
  if (!askId) return { asks };
  const ask = asks.find(entry => entry.id === askId);
  demand(ask, 'Investigator ask not found', 404);
  return { ask };
}

/**
 * POST /api/architecture/investigate {repository?, document?, revision?, edge?: {from, to, kind, table}, host?}:
 * with `edge`, one ask for that inferred link (the Investigate control); without, the loop's pass over
 * the document, at most five asks for inferred edges with neither a standing ruling nor an open ask.
 * Answers the asks filed; the knowledge base (GET /api/architecture) shows each on its link.
 */
export async function investigate(services: Services, actor: Principal, body: unknown) {
  demand(!['reader', 'reporter'].includes(actor.role), 'A viewer reads rulings; an operator or the loop investigates', 403);
  const input = investigateSchema.parse(body);
  const repository = input.repository ?? services.repository;
  scoped(actor, repository);
  const document = (input.document as unknown as ArchitectureDocument | undefined) ?? await storedDocument(services, repository, input.revision);
  demand(document, 'No architecture map is stored for this revision', 404);
  const standing = await readRulings(services, repository);
  const chosen: Edge[] = [];
  if (input.edge) {
    const edge = document!.edges.find(entry => entry.from === input.edge!.from && entry.to === input.edge!.to && entry.kind === input.edge!.kind && (entry.table ?? null) === (input.edge!.table ?? null));
    demand(edge?.confidence === 'inferred', 'Only an inferred link can be investigated', 404);
    const ruling = standing.rulings.find(entry => sameKey(entry, key(edge)));
    demand(!ruling, ruling ? `This link was already ${ruling.ruling} by an investigation; the ruling stands while its evidence is unchanged` : '', 409);
    demand(!standing.asks.some(ask => ask.subject !== 'component' && isOpen(ask) && sameKey(ask, key(edge))), 'This link already has an open investigation', 409);
    chosen.push(edge);
  } else chosen.push(...investigable(document!, standing.rulings, standing.asks).slice(0, maxAsksPerPass));
  const host = activeInvestigatorHost(services, input.host);
  const name = (component: string) => document!.components.find(entry => entry.id === component)?.name ?? component;
  const asks: AskView[] = [];
  for (const edge of chosen) {
    const row = (await services.engine.store.pool.query(
      `INSERT INTO architecture_asks (id, repository, revision, subject, from_id, to_id, from_name, to_name, kind, table_name, fingerprint, evidence, question, host, state, by_principal)
       VALUES ($1, $2, $3, 'edge', $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, 'pending', $14) RETURNING ${askColumns}`,
      [randomUUID(), repository, document!.revision, edge.from, edge.to, name(edge.from), name(edge.to), edge.kind, edge.table ?? null, evidenceFingerprint(edge.evidence),
        JSON.stringify(edge.evidence), investigationQuestion(document!, edge), host, actor.id],
    )).rows[0] as AskRow;
    asks.push(askView(row));
  }
  return { asks };
}

/**
 * POST /api/architecture/brief {repository?, document?, revision?, component?, host?}:
 * files at most 3 component brief asks per pass for internal components whose current fingerprint
 * has no brief, no open ask, and no brief settled in the last 24 h.
 */
export async function brief(services: Services, actor: Principal, body: unknown) {
  demand(!['reader', 'reporter'].includes(actor.role), 'A viewer reads briefs; an operator or the loop files brief asks', 403);
  const input = briefSchema.parse(body);
  const repository = input.repository ?? services.repository;
  scoped(actor, repository);
  const document = (input.document as unknown as ArchitectureDocument | undefined) ?? await storedDocument(services, repository, input.revision);
  demand(document, 'No architecture map is stored for this revision', 404);
  const [standing, briefs] = await Promise.all([readRulings(services, repository), readBriefs(services, repository)]);
  const nowMs = (services.clock ?? Date.now)();
  const eligible = briefable(document!, briefs, standing.asks, nowMs);
  const chosen: Component[] = [];
  if (input.component) {
    const target = document!.components.find(entry => entry.id === input.component);
    demand(target && target.kind !== 'external', 'Component not found or external', 404);
    if (eligible.some(entry => entry.id === target!.id)) chosen.push(target!);
  } else {
    chosen.push(...eligible.slice(0, maxBriefAsksPerPass));
  }
  const host = activeInvestigatorHost(services, input.host);
  const asks: AskView[] = [];
  for (const component of chosen) {
    const previous = briefs.find(entry => entry.component_id === component.id) ?? null;
    const row = (await services.engine.store.pool.query(
      `INSERT INTO architecture_asks (id, repository, revision, subject, component_id, component_name, fingerprint, question, host, state, by_principal)
       VALUES ($1, $2, $3, 'component', $4, $5, $6, $7, $8, 'pending', $9) RETURNING ${askColumns}`,
      [randomUUID(), repository, document!.revision, component.id, component.name, component.fingerprint, briefQuestion(document!, component, previous), host, actor.id],
    )).rows[0] as AskRow;
    asks.push(askView(row));
  }
  return { asks };
}

/** The asks waiting for `host`, oldest first, marked running under `executor`: what the host pump takes beside its in-memory jobs. */
export async function takeOpenAsks(services: Services, host: string, executor: string): Promise<AskView[]> {
  const { rows } = await services.engine.store.pool.query(
    `UPDATE architecture_asks SET state = 'running', executor = $2, host = COALESCE(host, $1)
     WHERE id IN (SELECT id FROM architecture_asks WHERE state = 'pending' AND (host IS NULL OR host = $1) ORDER BY created_at, id)
     RETURNING ${askColumns}`, [host, executor]);
  return rows.map(askView);
}

/** A restarted host coordinator's running asks go back to waiting: the next take runs them again. */
export async function releaseRunningAsks(services: Services, executor: string) {
  await services.engine.store.pool.query(`UPDATE architecture_asks SET state = 'pending', executor = NULL WHERE state = 'running' AND executor = $1`, [executor]);
}

/** Returns any evidence paths that do not exist as files at `revision`. Runs outside any transaction. */
async function missingEvidencePaths(services: Services, repository: string, revision: string, paths: readonly string[]): Promise<string[]> {
  const unique = [...new Set(paths)];
  const runner = services.engine.gitRunner === undefined
    ? services.engine.gitRunner = gitRunnerFor(setting('REPOSITORY_ROOT') ?? process.cwd())
    : services.engine.gitRunner;
  const read = runner
    ? async (args: readonly string[]) => { const result = await runner(args); if (result.status !== 0) throw new Error(result.stderr); return result.stdout; }
    : null;
  if (read) {
    const hasCommit = await read(['cat-file', '-e', `${revision}^{commit}`]).then(() => true, () => false);
    if (hasCommit) {
      const missing: string[] = [];
      for (const path of unique) {
        const type = (await read(['cat-file', '-t', `${revision}:${path}`]).catch(() => '')).trim();
        if (type !== 'blob') missing.push(path);
      }
      return missing;
    }
  }
  const doc = await storedDocument(services, repository, revision);
  if (!doc) return unique;
  const known = new Set<string>();
  for (const component of doc.components) {
    for (const mod of component.modules) known.add(mod);
    if (component.manifest) known.add(component.manifest);
    for (const entry of component.deploy?.evidence ?? []) known.add(entry.path);
    for (const table of component.tables ?? []) for (const entry of table.evidence) known.add(entry.path);
  }
  for (const edge of doc.edges) for (const entry of edge.evidence) known.add(entry.path);
  return unique.filter(path => !known.has(path));
}

/** The host pump's answer for one ask: the note is kept; an edge verdict becomes a ruling, and a validated component brief becomes an architecture_briefs row. */
export async function settleAsk(services: Services, actor: Principal, askId: string, note: InvestigatorNote) {
  const existing = (await services.engine.store.pool.query(
    `SELECT ${askColumns} FROM architecture_asks WHERE id = $1 AND state = 'running' AND executor = $2`,
    [askId, actor.id],
  )).rows[0] as AskRow | undefined;
  demand(existing, 'No investigator ask assigned to this coordinator', 409);

  if (existing!.subject === 'component') {
    const parsed = parseBriefNote(note);
    let failure: string | null = 'error' in parsed ? parsed.error : null;
    if (!failure && !('error' in parsed)) {
      const paths = parsed.evidence.map(entry => evidencePath(entry)!);
      const missing = await missingEvidencePaths(services, existing!.repository, existing!.revision, paths);
      if (missing.length) failure = `Brief cited path outside ${existing!.revision.slice(0, 7)}: ${missing.join(', ')}`;
    }
    const storedNote: InvestigatorNote = failure ? { failure } : note;
    return services.engine.store.transaction(async (db, now) => {
      const at = services.clock ? new Date(services.clock()).toISOString() : now;
      const settled = (await db.query(
        `UPDATE architecture_asks SET state = $3, note = $2::jsonb, finished_at = $4
         WHERE id = $1 AND state = 'running' AND executor = $5 RETURNING ${askColumns}`,
        [askId, JSON.stringify(storedNote), failure ? 'failed' : 'answered', at, actor.id],
      )).rows[0] as AskRow | undefined;
      demand(settled, 'No investigator ask assigned to this coordinator', 409);
      if (!failure && !('error' in parsed) && settled!.component_id) {
        await db.query(
          `INSERT INTO architecture_briefs (repository, component_id, fingerprint, revision, name, purpose, responsibilities, gotchas, evidence, ask_id, by_principal, at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12)
           ON CONFLICT (repository, component_id, fingerprint) DO UPDATE
           SET revision = EXCLUDED.revision, name = EXCLUDED.name, purpose = EXCLUDED.purpose,
               responsibilities = EXCLUDED.responsibilities, gotchas = EXCLUDED.gotchas, evidence = EXCLUDED.evidence,
               ask_id = EXCLUDED.ask_id, by_principal = EXCLUDED.by_principal, at = EXCLUDED.at`,
          [settled!.repository, settled!.component_id, settled!.fingerprint, settled!.revision,
            parsed.name, parsed.purpose, JSON.stringify(parsed.responsibilities), JSON.stringify(parsed.gotchas), JSON.stringify(parsed.evidence),
            settled!.id, actor.id, at],
        );
      }
      return askView(settled!);
    }, { coordinationLock: false });
  }

  const verdict = verdictOf(note);
  return services.engine.store.transaction(async (db, now) => {
    const settled = (await db.query(
      `UPDATE architecture_asks SET state = $3, note = $2::jsonb, ruling = $4, finished_at = $5
       WHERE id = $1 AND state = 'running' AND executor = $6 RETURNING ${askColumns}`,
      [askId, JSON.stringify(note), 'failure' in note ? 'failed' : 'answered', verdict, now, actor.id],
    )).rows[0] as AskRow | undefined;
    demand(settled, 'No investigator ask assigned to this coordinator', 409);
    if (verdict && 'summary' in note) {
      await db.query(
        `INSERT INTO architecture_rulings (repository, from_id, to_id, kind, fingerprint, ruling, reason, ask_id, by_principal, at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (repository, from_id, to_id, kind, fingerprint) DO UPDATE SET ruling = EXCLUDED.ruling, reason = EXCLUDED.reason, ask_id = EXCLUDED.ask_id, by_principal = EXCLUDED.by_principal, at = EXCLUDED.at`,
        [settled!.repository, settled!.from_id, settled!.to_id, settled!.kind, settled!.fingerprint, verdict, note.summary, settled!.id, actor.id, now],
      );
    }
    return askView(settled!);
  }, { coordinationLock: false });
}

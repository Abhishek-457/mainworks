// Concern: GY-5107 — the reference designs a repository carries for its goals (docs/references/
// <goal>.html), read at the base branch's tip of the checkout the control plane serves from. The
// Goals page frames a file and records the owner's decisions here; `lead reference` records the
// same decisions for the Lead; the product review launcher asks which reference stands approved.
// A decision is one append-only ledger row, so the goal's history is the rows themselves.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { demand, type Principal } from '../model.js';
import type { Engine } from '../engine.js';
import { unownedFamilySql } from '../store/tables/work.js';
import { referenceDecisions, referenceDirectory, referenceEventKind, referencePath, referenceSlug, referenceState, type GoalReference, type ReferenceEntry } from '../model/goal-reference.js';
import { servingCheckout } from './routes/status.js';
import { Sent, type RouteContext } from './routes.js';

/** A reference file's path: lower-case letters, digits and dashes, under docs/references/. */
const filePattern = /^docs\/references\/[a-z0-9][a-z0-9-]*\.html$/;
/** Each engine's base tip with its reference files' content hashes, read again only when the tip moves. */
const listed = new WeakMap<Engine, { tip: string; files: Map<string, string> }>();
const none = () => ({ tip: null as string | null, files: new Map<string, string>() });

/** The reference files at the base branch's tip, each with the hash of its content; none where no checkout or base branch is readable. */
export async function referenceFiles(engine: Engine): Promise<{ tip: string | null; files: Map<string, string> }> {
  const { runner, read } = servingCheckout(engine);
  if (!runner || !read) return none();
  const ref = async (name: string) => (await runner(['rev-parse', '--verify', '--quiet', name])).stdout.trim();
  const base = engine.baseBranch;
  const tip = (await ref(`refs/remotes/origin/${base}`)) || (await ref(`refs/heads/${base}`));
  if (!/^[0-9a-f]{40}$/.test(tip)) return none();
  const known = listed.get(engine);
  if (known?.tip === tip) return known;
  const names = (await read(['ls-tree', '--name-only', tip, `${referenceDirectory}/`])).split('\n').map(name => name.trim()).filter(name => filePattern.test(name));
  const files = new Map<string, string>();
  for (const path of names) files.set(path, createHash('sha256').update(await read(['show', `${tip}:${path}`])).digest('hex'));
  const fresh = { tip, files };
  listed.set(engine, fresh);
  return fresh;
}

type DecisionRow = { actor: string; payload: { slug: string; at: string; decision: ReferenceEntry['decision']; note: string; sha: string } };
const entryOf = (row: DecisionRow): ReferenceEntry => ({ at: row.payload.at, by: row.actor, decision: row.payload.decision, note: row.payload.note, sha: row.payload.sha });
/** Every decision on one reference (or on all of them), oldest first. */
async function decisions(db: { query(text: string, values?: unknown[]): Promise<{ rows: DecisionRow[] }> }, slug?: string) {
  const result = await db.query(`SELECT actor, payload FROM events WHERE ${unownedFamilySql('goal-reference.')} AND kind=$1${slug ? ' AND payload->>\'slug\'=$2' : ''} ORDER BY seq`, slug ? [referenceEventKind, slug] : [referenceEventKind]);
  return result.rows as DecisionRow[];
}

/** The goals' references: one goal's (its file, state and history), or every file's with its name as the goal. */
export async function goalReferences(engine: Engine, goal?: string): Promise<GoalReference[]> {
  const slug = goal === undefined ? undefined : referenceSlug(goal);
  const { tip, files } = await referenceFiles(engine);
  const of = (path: string, name: string, rows: DecisionRow[]): GoalReference => {
    const sha = files.get(path)!, history = rows.filter(row => row.payload.slug === referenceSlug(name)).map(entryOf);
    return { goal: name, path, sha, state: referenceState(history, sha), history };
  };
  if (!tip) return [];
  if (slug !== undefined) return files.has(referencePath(slug)) ? [of(referencePath(slug), goal!, await decisions(engine.store.pool, slug))] : [];
  const rows = await decisions(engine.store.pool);
  return [...files.keys()].map(path => of(path, path.slice(referenceDirectory.length + 1, -'.html'.length), rows));
}

const decisionBody = z.object({ goal: z.string().trim().min(1).max(120), decision: z.enum(referenceDecisions), note: z.string().trim().max(2000).default('') }).strict();

/**
 * Record one decision on a goal's reference, appended to its history. The same decision with the
 * same note on the same file appends nothing. The file's content hash rides on the entry, so an
 * approval stands only while the file is the one that was approved.
 */
export async function decideGoalReference(engine: Engine, actor: Principal, body: unknown) {
  demand(actor.role === 'admin' || actor.role === 'coordinator', 'Only the owner or the Lead decides a reference design', 403);
  const data = decisionBody.parse(body);
  demand(data.decision !== 'changes-requested' || data.note, 'Say what should change in the note', 400);
  const slug = referenceSlug(data.goal), path = referencePath(slug);
  const sha = (await referenceFiles(engine)).files.get(path);
  demand(sha, `${path} is not on ${engine.baseBranch}: a goal's reference is an HTML file at that path, added through a work item`, 404);
  return engine.store.transaction(async (db, now) => {
    const history = (await decisions(db, slug)).map(entryOf);
    const latest = history.at(-1);
    const recorded = !(latest && latest.decision === data.decision && latest.note === data.note && latest.sha === sha);
    if (recorded) await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)', [actor.id, referenceEventKind, JSON.stringify({ slug, goal: data.goal, path, decision: data.decision, note: data.note, sha, at: now.toISOString() })]);
    const all = recorded ? [...history, { at: now.toISOString(), by: actor.id, decision: data.decision, note: data.note, sha }] : history;
    return { recorded, goal: data.goal, path, sha, state: referenceState(all, sha), history: all };
  });
}

/**
 * A reference runs as a picture and nothing more: its own inline script and styles (a mockup
 * draws with them), fonts and images from the web, and no same origin — sandboxed without
 * `allow-same-origin`, it cannot read the dashboard's session or call its API as the viewer.
 * Only the dashboard itself may frame it.
 */
export const referenceContentPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https:; font-src https:; img-src data: https: blob:; media-src https:; sandbox allow-scripts; frame-ancestors 'self'";

/** `/reference/<goal>.html`: the file at the base branch's tip, framed by the Goals page. */
export async function serveGoalReference(context: RouteContext, slug: string) {
  const { req, res, services } = context;
  demand(req.method === 'GET' || req.method === 'HEAD', 'Method not allowed', 405);
  const path = referencePath(slug);
  const { read } = servingCheckout(services.engine);
  const { tip, files } = await referenceFiles(services.engine);
  if (!read || !tip || !files.has(path)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`No reference design at ${path} is on ${services.engine.baseBranch}`);
    return Sent;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': referenceContentPolicy });
  res.end(await read(['show', `${tip}:${path}`]));
  return Sent;
}

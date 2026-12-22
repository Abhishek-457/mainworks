import { z } from 'zod';
import { defineRoutes, parseJson, Sent } from '../routes.js';
import { demand } from '../../model.js';
import { servingCheckout } from '../serving-checkout.js';
import { architectureMap, sameRepository } from '../architecture-shown.js';
import { findKnowledgeComponent, knowledgeCard, knowledgeDigest } from '../../architecture/knowledge.js';
import { brief, investigate, listBriefs, listRulings } from '../architecture-rulings.js';

// GY-4975: architecture graphs keyed by (repository, revision), joined to what serves. The map shows the
// served revision's graph, else its nearest ancestor's with the served revision named as pending.
// GY-5109: what it answers is that graph as the knowledge base — its components in their districts and
// its links with the rulings applied — the one read the Map and the agents share.

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const postSchema = z.object({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  revision: sha.optional(),
  document: z.object({ schema: z.literal('mainworks.architecture/1'), components: z.array(z.object({ id: z.string(), name: z.string(), paths: z.array(z.string()) }).passthrough()) }).passthrough().optional(),
  sameAs: sha.optional(),
  /** GY-4976: a loop pass that met its read bound: how far the first extraction has read; nothing is stored. */
  partial: z.literal(true).optional(),
  counts: z.object({ blobs: z.number().int().min(0), read: z.number().int().min(0), remaining: z.number().int().min(0) }).strict().optional(),
  /** GY-5057: the loop's last read failure for this repository, shown until a graph or partial pass succeeds. */
  error: z.string().min(1).max(2000).optional(),
  /** GY-5121: ISO timestamp when the loop will retry a failed knowledge build. */
  nextRetryAt: z.string().datetime().optional(),
}).refine(
  body => [body.document, body.sameAs, body.partial, body.error].filter(Boolean).length === 1
    && !body.partial === !body.counts
    && (body.error !== undefined || body.revision !== undefined)
    && (!body.nextRetryAt || body.error !== undefined),
  'Send one of document, sameAs, partial with counts (with revision), or error',
);

export const architectureRoutes = defineRoutes('architecture', [
  { method: 'POST', path: '/api/architecture/graphs', async handle(context) {
    const { actor, services } = context;
    demand(actor.role === 'operator-agent' || actor.role === 'coordinator' || actor.role === 'admin', 'Architecture graphs are posted by the loop', 403);
    const body = postSchema.parse(await parseJson(context, 64_000_000));
    const pool = services.engine.store.pool;
    if (body.error) {
      await pool.query(
        `INSERT INTO loop_state(scope, kind, id, data) VALUES ('architecture', 'error', $1, $2::jsonb)
         ON CONFLICT (scope, kind, id) DO UPDATE SET data = EXCLUDED.data`,
        [body.repository.toLowerCase(), JSON.stringify({
          repository: body.repository,
          revision: body.revision ?? null,
          error: body.error,
          nextRetryAt: body.nextRetryAt ?? null,
          at: new Date().toISOString(),
        })],
      );
      await pool.query("DELETE FROM loop_state WHERE scope = 'architecture' AND kind = 'progress' AND id = $1", [body.repository.toLowerCase()]);
      return { repository: body.repository, revision: body.revision ?? null, stored: false, error: body.error, nextRetryAt: body.nextRetryAt ?? null };
    }
    const revision = body.revision!;
    if (body.partial) {
      await pool.query(
        `INSERT INTO loop_state(scope, kind, id, data) VALUES ('architecture', 'progress', $1, $2::jsonb)
         ON CONFLICT (scope, kind, id) DO UPDATE SET data = EXCLUDED.data`,
        [body.repository.toLowerCase(), JSON.stringify({
          repository: body.repository,
          revision,
          ...body.counts!,
          at: new Date().toISOString(),
        })],
      );
      await pool.query("DELETE FROM loop_state WHERE scope = 'architecture' AND kind = 'error' AND id = $1", [body.repository.toLowerCase()]);
      return { repository: body.repository, revision, stored: false, partial: true, counts: body.counts };
    }
    let sameAs = body.sameAs ?? null;
    if (sameAs) {
      const target = (await pool.query('SELECT same_as FROM architecture_graphs WHERE repository = $1 AND revision = $2', [body.repository, sameAs])).rows[0];
      demand(target, `No graph is stored for ${sameAs.slice(0, 12)}; post its document first`, 409);
      sameAs = target.same_as ?? sameAs;
    }
    const inserted = await pool.query(`INSERT INTO architecture_graphs(repository, revision, document, same_as) VALUES ($1, $2, $3, $4)
      ON CONFLICT (repository, revision) DO NOTHING RETURNING revision`, [body.repository, revision, body.document ? JSON.stringify(body.document) : null, sameAs]);
    await pool.query("DELETE FROM loop_state WHERE scope = 'architecture' AND kind IN ('error', 'progress') AND id = $1", [body.repository.toLowerCase()]);
    if (inserted.rowCount && body.document) {
      const components = body.document.components;
      await pool.query(`INSERT INTO architecture_components(repository, id, name, roots, first_revision, last_revision)
        SELECT $1, c.id, c.name, c.roots, $2, $2 FROM jsonb_to_recordset($3::jsonb) AS c(id text, name text, roots jsonb)
        ON CONFLICT (repository, id) DO UPDATE SET name = EXCLUDED.name, roots = EXCLUDED.roots, last_revision = EXCLUDED.last_revision`,
      [body.repository, revision, JSON.stringify(components.map(component => ({ id: component.id, name: component.name, roots: component.paths })))]);
    }
    return { repository: body.repository, revision, stored: inserted.rowCount === 1 };
  } },
  // GY-5659: answered from the cache with its ETag; a read that sends the ETag back gets 304 until the revision tuple moves.
  { method: 'GET', path: '/api/architecture', async handle({ req, res, url, services }) {
    const { body, etag } = await architectureMap(services, url.searchParams.get('repository') || services.repository);
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) res.writeHead(304).end();
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
    return Sent;
  } },
  // GY-5113: a slice of the knowledge base for `mainworks map`: one component's card (by id, name or path), else the digest.
  { method: 'GET', path: '/api/architecture/card', async handle({ url, services }) {
    const repository = url.searchParams.get('repository') || services.repository;
    const { row, knowledge, emptyReason } = (await architectureMap(services, repository)).shown;
    demand(knowledge && row, `No knowledge base is stored for ${repository} yet. ${emptyReason}`, 404);
    const query = (url.searchParams.get('query') ?? '').trim();
    if (!query) {
      return {
        repository, revision: row.revision, digest: knowledgeDigest(knowledge),
        components: knowledge.components
          .filter(component => component.kind !== 'external')
          .map(({ id, name, kind, district, rule, paths, purpose }) => ({ id, name, kind, district, rule, paths, purpose })),
      };
    }
    const component = findKnowledgeComponent(knowledge, query);
    demand(component, `No component holds "${query}" at ${row.revision.slice(0, 12)}; mainworks map alone lists every component`, 404);
    return { repository, ...knowledgeCard(knowledge, component) };
  } },
  // GY-4980, GY-5111: rulings on inferred links, component briefs, and the loop passes that file read-only asks.
  { method: 'GET', path: '/api/architecture/rulings', async handle({ services, actor, url }) {
    return listRulings(services, actor, url.searchParams.get('repository') ?? services.repository);
  } },
  { method: 'GET', path: '/api/architecture/briefs', async handle({ services, actor, url }) {
    return listBriefs(services, actor, url.searchParams.get('repository') ?? services.repository);
  } },
  { method: 'POST', path: '/api/architecture/investigate', async handle(context) {
    return investigate(context.services, context.actor, await parseJson(context, 8_000_000));
  } },
  { method: 'POST', path: '/api/architecture/brief', async handle(context) {
    return brief(context.services, context.actor, await parseJson(context, 8_000_000));
  } },
  // A file at a revision, read from the served checkout, so the map can open a link's evidence.
  { method: 'GET', path: '/api/architecture/blob', async handle({ url, services }) {
    const revision = sha.parse(url.searchParams.get('revision'));
    const path = z.string().min(1).parse(url.searchParams.get('path'));
    const repository = url.searchParams.get('repository') || services.repository;
    demand(sameRepository(repository, services.repository), `Only ${services.repository}'s files are readable here`, 404);
    const { read } = servingCheckout(services.engine);
    demand(read, 'No checkout to read from', 404);
    const text = await read!(['show', `${revision}:${path}`]).catch(() => null);
    demand(text !== null, `${path} is not in ${revision.slice(0, 12)}`, 404);
    return { repository, revision, path, text };
  } },
]);

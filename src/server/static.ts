import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { demand } from '../model.js';
import { Next, Sent, defineRoutes } from './routes.js';
import { previewRequested, previewSitePathSchema, previewSiteUrl } from '../project-previews.js';
import { readEmblem } from '../model/emblem.js';
import { save } from '../store.js';
import { itemDocument } from '../store/bounded-snapshot.js';
import type { Services } from './routes.js';
import { setting } from '../setting.js';
import { serveGoalReference } from './goal-references.js';

/**
 * GY-5190: a standalone page shipped in web/public, such as how-mainworks-works.html, runs its own inline
 * scripts and loads its web font; the dashboard's policy allows neither, so it gets one naming exactly its
 * scripts by hash.
 */
const pagePolicy = (html: string) => {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, body]) => `'sha256-${createHash('sha256').update(body!).digest('base64')}'`);
  return `default-src 'self'; script-src 'self' ${scripts.join(' ')}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`;
};

const plain = (res: ServerResponse, status: number, text: string) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(`${text}\n`); return Sent; };

/**
 * The separate origin previews are served from (GY-1902), `MAINWORKS_PREVIEW_ORIGIN`: another host
 * name routed to this same server, such as `https://previews.example.com`. Null when unset or not an
 * http(s) origin.
 */
function previewOrigin(environment: NodeJS.ProcessEnv = process.env): URL | null {
  const value = setting('PREVIEW_ORIGIN', environment)?.trim();
  if (!value) return null;
  try { const origin = new URL(value); return /^https?:$/.test(origin.protocol) && origin.pathname === '/' && !origin.search ? origin : null; } catch { return null; }
}
const onPreviewHost = (req: IncomingMessage, origin: URL | null) => !!origin && String(req.headers.host ?? '').toLowerCase() === origin.host;

/** How often a running preview's use is written: its idle period is measured in minutes. */
const previewUseInterval = 60_000;
/** Records that `key`'s preview `id` was opened now (`lastUsedAt`), unless it was within `interval`. */
async function notePreviewUse(services: Services, key: string, id: string, interval: number) {
  await services.engine.store.transaction(async (db, now) => {
    const work = await itemDocument(db, key), preview = work?.preview;
    if (!preview || preview.id !== id || (preview.lastUsedAt && now.getTime() - Date.parse(preview.lastUsedAt) < interval)) return;
    work!.preview = { ...preview, lastUsedAt: now.toISOString() };
    await save(db, work!, 'preview-link', 'preview.used', now, { preview: { id } });
  }, { coordinationLock: false, itemLock: key });
}

/**
 * The built dashboard under dist/, with index.html standing in for client-side routes; ahead of it,
 * an item's running preview (GY-1902, project-previews.ts) at `/preview/KEY/`: the built site the
 * loop published with its running record (item_preview_files), served from the server's own store,
 * so the link answers wherever the loop runs. `/preview/KEY` redirects to that directory URL, so the
 * site's relative assets and links resolve under it; a directory serves its index.html. The preview
 * is the change's own code, so it never runs on the dashboard's origin: with a preview origin
 * (`previewOrigin`) the dashboard's link redirects there, where the site runs as it would on any
 * static host (its own storage, same-origin requests for its own files) and nothing but previews is
 * served, so no dashboard credential ever lives on that origin. Without one it is served sandboxed,
 * an opaque origin that cannot read the dashboard's storage or call its API as the viewer, its files
 * readable cross-origin so the site still loads its own data; storage is then unavailable to it.
 * An item with no running preview answers 404, except one stopped idle (GY-3291): opening its link
 * records the request and answers a page that reloads until the loop has started it again.
 */
export const staticRoutes = defineRoutes('static', [
  {
    method: '*', path: /^\/preview\/([A-Za-z0-9._-]{1,100})(\/.*)?$/,
    async handle({ req, res, url, services }, [key, rest]) {
      demand(req.method === 'GET' || req.method === 'HEAD', 'Method not allowed', 405);
      const origin = previewOrigin(), separate = onPreviewHost(req, origin);
      if (origin && !separate) { res.writeHead(308, { Location: `${origin.origin}${url.pathname}${rest === undefined ? '/' : ''}${url.search}` }); res.end(); return Sent; }
      if (rest === undefined) { res.writeHead(308, { Location: `${previewSiteUrl(key!)}${url.search}` }); res.end(); return Sent; }
      const work = await services.engine.store.workDocument(key!), preview = work?.key === key ? work.preview : null;
      if (preview?.endReason === 'idle') {
        if (!previewRequested(preview)) await notePreviewUse(services, key!, preview.id, 0);
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '15' });
        res.end(`<!doctype html><meta http-equiv="refresh" content="15"><title>${key} preview restarting</title><p>${key}'s preview stopped after going unused. It is starting again; this page reloads until it is ready.</p>\n`);
        return Sent;
      }
      if (preview?.state !== 'running') return plain(res, 404, `${key} has no running preview`);
      // Every asset of the page is a request: only one a minute is written.
      if (!preview.lastUsedAt || Date.now() - Date.parse(preview.lastUsedAt) >= previewUseInterval) await notePreviewUse(services, key!, preview.id, previewUseInterval);
      let path: string;
      try { path = decodeURIComponent(rest.slice(1)); } catch { return plain(res, 400, 'Invalid path'); }
      const file = async (name: string) => (await services.engine.store.pool.query('SELECT media_type, bytes FROM item_preview_files WHERE preview_id=$1 AND path=$2', [preview.id, name])).rows[0] as { media_type: string; bytes: Buffer } | undefined;
      const wanted = path === '' || path.endsWith('/') ? `${path}index.html` : path;
      const found = previewSitePathSchema.safeParse(wanted).success ? await file(wanted) : undefined;
      if (!found) {
        // A directory named without its slash is redirected to it, as a static host does, so its relative links resolve under it.
        if (wanted === path && previewSitePathSchema.safeParse(`${path}/index.html`).success && await file(`${path}/index.html`)) { res.writeHead(308, { Location: `${url.pathname}/${url.search}` }); res.end(); return Sent; }
        return plain(res, 404, `${key}'s preview has no ${path || 'index.html'}`);
      }
      if (separate) res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
      else { res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-forms allow-popups; frame-ancestors 'none'"); res.setHeader('Access-Control-Allow-Origin', '*'); }
      res.writeHead(200, { 'Content-Type': found.media_type, 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : found.bytes);
      return Sent;
    },
  },
  {
    // GY-5107: a goal's reference design (docs/references/<goal>.html at the base tip), framed by the Goals page.
    method: '*', path: /^\/reference\/([a-z0-9][a-z0-9-]{0,119})\.html$/,
    async handle(context, [slug]) {
      if (onPreviewHost(context.req, previewOrigin())) return plain(context.res, 404, 'This origin serves previews only');
      return serveGoalReference(context, slug!);
    },
  },
  {
    // The project's emblem (GY-3273) at the path the page's icon link and the top bar's <img>
    // already read: the newest emblem the master drew, served as an image so it never runs
    // script. Without one the route passes the request on, and the built default mark serves.
    method: '*', path: '/favicon.svg',
    async handle({ req, res, services }) {
      demand(req.method === 'GET' || req.method === 'HEAD', 'Method not allowed', 405);
      const emblem = await readEmblem(services.engine.store.pool);
      if (emblem === null) return Next;
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(req.method === 'HEAD' ? undefined : emblem.svg);
      return Sent;
    },
  },
  {
    method: '*', path: /^(?!\/api\/)/,
    async handle({ req, res, url }) {
      demand(req.method === 'GET' || req.method === 'HEAD', 'Method not allowed', 405);
      // The preview origin serves previews only: a dashboard there would keep its sign-in where preview code runs.
      if (onPreviewHost(req, previewOrigin())) return plain(res, 404, 'This origin serves previews only');
      const root = resolve('dist');
      const path = resolve(root, `.${decodeURIComponent(url.pathname)}`);
      demand(path.startsWith(root + '/') || path === root, 'Invalid path', 400);
      let file: Buffer; let extension = extname(path);
      try {
        file = await readFile(path);
        if (extension === '.html' && path !== resolve(root, 'index.html')) res.setHeader('Content-Security-Policy', pagePolicy(file.toString()));
      } catch { file = await readFile(resolve(root, 'index.html')); extension = '.html'; }
      res.writeHead(200, { 'Content-Type': ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extension] ?? 'application/octet-stream' });
      res.end(req.method === 'HEAD' ? undefined : file);
      return Sent;
    },
  },
]);

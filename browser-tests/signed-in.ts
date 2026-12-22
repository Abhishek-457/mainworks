import { expect, type BrowserContext, type Page, type Route } from '@playwright/test';
import { boardFromStatus } from '../src/model/board';
import type { Engine } from '../src/engine';
import type { server } from '../src/server';
import { boardApi } from './ui-board';

export const FIXTURE_TOKEN = 'browser-fixture';
export const FIXTURE_NOW = '2026-01-01T00:00:00Z';

type Lazy<T> = T | (() => T);
const valueOf = <T>(v: Lazy<T>): T => (typeof v === 'function' ? (v as () => T)() : v);
const DEFAULT_STATUS = { actor: { id: 'fixture', role: 'admin', sessionKind: 'human' }, github: true, reviewProviders: ['github'], repository: 'fixture/repository', jobs: [] };

export interface ApiFixtureOptions {
  token?: string | null;
  board?: boolean | string;
  work?: Lazy<any[]>;
  now?: Lazy<string | number>;
  status?: Lazy<Record<string, unknown>>;
  routes?: Record<string, Lazy<unknown>>;
  onRoute?: (route: Route, path: string, url: URL, fallback: () => Promise<void>) => Promise<void> | void;
  hash?: string;
}

/** Installs the signed-in Bearer mock API route with default /status, /work-snapshot and /board replies. */
export async function installApiFixture(page: Page, options: ApiFixtureOptions = {}) {
  const token = options.token === undefined ? FIXTURE_TOKEN : options.token;
  const boardRole = typeof options.board === 'string' ? options.board : options.board ? 'admin' : null;
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api\//, '');
    if (path === 'sign-in' && options.routes && 'sign-in' in options.routes) return route.fulfill({ json: valueOf(options.routes['sign-in']) });
    if (token !== null && route.request().headers().authorization !== `Bearer ${token}`) return route.fulfill({ status: 401, json: { error: 'Rejected' } });
    const fallback = async () => {
      if (options.routes && path in options.routes) return route.fulfill({ json: valueOf(options.routes[path]) });
      if (boardRole) {
        const json = boardApi(url.pathname.slice(1) + url.search, boardRole) as any;
        return route.fulfill({ json: path === 'status' && options.status ? { ...json, ...valueOf(options.status) } : json });
      }
      if (path === 'delivery') return route.fulfill({ json: { environments: [], releases: [], rollbacks: [] } });
      if (path === 'status') return route.fulfill({ json: { ...DEFAULT_STATUS, ...(options.status ? valueOf(options.status) : {}) } });
      const work = valueOf(options.work ?? []), rawNow = valueOf(options.now ?? FIXTURE_NOW);
      const iso = typeof rawNow === 'number' ? new Date(rawNow).toISOString() : rawNow;
      if (path === 'work-snapshot') return route.fulfill({ json: { work, now: iso, jobs: [] } });
      if (path === 'board') return route.fulfill({ json: boardFromStatus(work, typeof rawNow === 'number' ? rawNow : Date.parse(rawNow), null) });
      if (path === 'work') return route.fulfill({ json: work });
      if (path === 'scenarios/library') return route.fulfill({ json: { commit: null, cases: [], invalid: [] } });
      if (/^work\/[^/]+$/.test(path)) {
        const key = path.slice(5);
        return route.fulfill({ json: work.find((w: any) => w.id === key || w.key === key) ?? {} });
      }
      return route.fulfill({ json: [] });
    };
    return options.onRoute ? options.onRoute(route, path, url, fallback) : fallback();
  });
}

/**
 * Resolves once the page's read of /api/PATH whose query passes `query` has been answered in full: a real signal,
 * bounded by the test's own timeout, so a locator wait after it covers only the render (GY-4922).
 */
export const answered = (page: Page, path: string, query: (search: URLSearchParams) => boolean = () => true) =>
  page.waitForResponse(response => { const url = new URL(response.url()); return url.pathname === `/api/${path}` && query(url.searchParams); }).then(response => response.finished());

/** The dashboard's first load after sign-in: its open-work snapshot and its board, both answered. */
export const firstDashboardLoad = (page: Page) => Promise.all([answered(page, 'work-snapshot', query => !query.has('view') && !query.has('since')), answered(page, 'board')]);

/**
 * GY-5423: the seam that holds /api/status back. Register it after the page's other /api routes: every read of the
 * status waits at a gate until `release()`, then answers as `reply` says — the next route by default — so a test
 * sees what the page shows while the status is still on its way, and what a late answer or failure does to it.
 * `held` counts the reads waiting at the gate.
 */
export async function holdStatus(page: Page) {
  let open = () => {};
  const gate = new Promise<void>(resolve => { open = resolve; });
  const seam = { reply: (route: Route) => route.fallback(), held: 0, release: () => open() };
  await page.route('**/api/status', async route => { seam.held++; await gate; await seam.reply(route); });
  return seam;
}

/** Opens the sign-in screen (unless hash is null), fills the token and submits 'Open control plane'. */
export async function signIn(page: Page, hash: string | null = '#work', token = FIXTURE_TOKEN) {
  if (hash !== null) await page.goto(`/?sign-in${hash}`);
  await page.getByLabel('Access token').fill(token);
  await page.getByRole('button', { name: 'Open control plane' }).click();
}

/** Installs the API fixture and signs in with the Bearer fixture token. */
export async function openSignedIn(page: Page, options: ApiFixtureOptions = {}) {
  await installApiFixture(page, options);
  await signIn(page, options.hash ?? '#work', options.token ?? FIXTURE_TOKEN);
}

/** A real plane's start options: its repository, how it reads git, its principals and a last touch of its engine. */
export type PlaneOptions = { repository?: string; gitRunner?: Engine['gitRunner'] | 'default'; principals?: Parameters<typeof server>[1]; configure?: (engine: Engine) => void };

/**
 * Starts a real temporary control plane on its own database: what `openLivePlane` opens, without proxying a browser to it —
 * for a plane only this test's own process talks to (another install's, GY-5436).
 */
export async function startPlane(label: string, options: PlaneOptions = {}) {
  const [{ Engine }, { server }, { withDatabase }] = await Promise.all([
    import('../src/engine'),
    import('../src/server'),
    import('../tests/helpers/postgres'),
  ]);
  const store = await withDatabase(label);
  await store.init();
  const engine = new Engine(store, 120, options.repository ?? 'fixture/shop');
  if (options.gitRunner !== 'default') engine.gitRunner = options.gitRunner ?? null;
  (await import('../tests/helpers/builder-check')).checkedSubmissions(engine);
  options.configure?.(engine);
  const http = server(engine, options.principals ?? [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
  ]);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const close = async () => { http.closeAllConnections(); await new Promise<void>(resolve => http.close(() => resolve())); await store.close(); };
  return { store, engine, url, close };
}

/** Starts a real temporary control plane and proxies context /api/* requests to it, and the reference designs it serves at /reference/. */
export async function openLivePlane(context: BrowserContext, label: string, options: PlaneOptions = {}) {
  const plane = await startPlane(label, options);
  const { url } = plane;
  await context.route('**/*', async route => {
    const { pathname, search } = new URL(route.request().url());
    await route.fetch(pathname.startsWith('/api/') || pathname.startsWith('/reference/') ? { url: url + pathname + search } : {})
      .then(response => route.fulfill({ response }), () => route.abort('connectionrefused')).catch(() => {});
  });
  const close = async () => { await context.unrouteAll(); await plane.close(); };
  return { ...plane, close };
}

/** Creates a one-time sign-in link on a live plane and opens the dashboard with it. */
export async function signInWithLink(page: Page, url: string, hash = 'work', token = 'test-human-operator') {
  const res = await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  const { code } = await res.json() as { code: string };
  await page.goto(`/#sign-in=${code}${hash ? `&${hash}` : ''}`);
}

/** GY-5362: open a destination as a person does: its link in the main navigation, or on a phone, where the bottom bar holds five, from the account menu. */
export async function openPlace(page: Page, label: string) {
  const nav = page.getByRole('navigation', { name: 'Main' }), link = nav.getByRole('link', { name: new RegExp(`^${label}(\\s+\\d+)?$`) });
  // The bar first, so a page still loading is not read as a phone's.
  await expect(nav.getByRole('link').first()).toBeVisible({ timeout: 15_000 });
  if (await link.isVisible()) return link.click();
  await page.locator('details.account-menu > summary').click();
  await page.getByRole('navigation', { name: 'More places' }).getByRole('link', { name: label, exact: true }).click();
}

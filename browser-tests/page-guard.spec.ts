import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test, expect, type Page, type Route } from '@playwright/test';
import { serveSeed } from '../src/e2e/realistic-seed';
import { ensureDashboardBuilt } from '../tests/helpers/run-tests';
import { signIn } from './signed-in';

// GY-5268: One generic page guard for every dashboard route the navigation links to, on the GY-5264
// realistic seed as the owner, in one theme. No per-page assertions: load each route once, resize in
// place across widths, open non-mutating disclosures, fire one simulated merge event, and fail on:
// - > 2 px overlap between visible controls or text in the same stacking context
// - text painted outside its element
// - elements off screen or sideways scroll (explicit horizontal-scroll containers excepted)
// - any loading status lasting over 5 s
// - console errors or 5xx responses
// - a collection fetch returning over 500 rows without paging
// - a merge event restarting an in-flight fetch
// Opt-out only via data-layout-guard-ignore="reason" (every opt-out is printed).
// A failed route is retried once and the retry logged.

const WIDTHS = [360, 390, 600, 768, 1024, 1140, 1280, 1440, 1920] as const;
const VIEWPORT_HEIGHT = 800;
const LOADING_LIMIT_MS = 5_000;
const COLLECTION_ROW_LIMIT = 500;
const PAGING_PARAMS = ['cursor', 'pageSize', 'limit', 'offset', 'page', 'after'];

interface LayoutViolation {
  kind: 'overlap' | 'text-spill' | 'offscreen' | 'sideways';
  detail: string;
}

interface LayoutReport {
  violations: LayoutViolation[];
  optOuts: string[];
}

interface Failure {
  route: string;
  width: number;
  kind: string;
  detail: string;
  screenshot?: string;
}

async function checkLayoutInPage(): Promise<LayoutReport> {
  await new Promise<void>(done => requestAnimationFrame(() => done()));
  const describe = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
      : '';
    const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return `${tag}${id}${cls}${text ? `("${text}")` : ''}`;
  };

  const styles = new Map<Element, CSSStyleDeclaration>();
  const style = (el: Element) => {
    let s = styles.get(el);
    if (!s) { s = getComputedStyle(el); styles.set(el, s); }
    return s;
  };

  const animations = document.getAnimations()
    .map(a => (a.effect as KeyframeEffect | null)?.target)
    .filter((t): t is Element => t instanceof Element);
  const isMoving = (el: Element) => animations.some(t => t.contains(el) || el.contains(t));

  const isPainted = (el: Element): boolean => {
    const closed = el.closest('details:not([open])');
    if (closed && !closed.querySelector(':scope > summary')?.contains(el)) return false;
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
  };

  const isSrOnly = (el: Element, rect: DOMRect): boolean =>
    rect.width < 2 && rect.height < 2 && style(el).position === 'absolute';

  const isIgnored = (el: Element): boolean => Boolean(el.closest('[data-layout-guard-ignore]'));

  const optOuts: string[] = [];
  for (const el of document.querySelectorAll('[data-layout-guard-ignore]')) {
    const reason = el.getAttribute('data-layout-guard-ignore') ?? '';
    optOuts.push(`${describe(el)} data-layout-guard-ignore="${reason}"`);
  }

  const clipRects = (el: Element): { left: number; top: number; right: number; bottom: number; by: Element }[] => {
    const boxes: { left: number; top: number; right: number; bottom: number; by: Element }[] = [];
    for (let at: Element | null = el.parentElement; at && at !== document.body && at !== document.documentElement; at = at.parentElement) {
      const s = style(at);
      if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
        const r = at.getBoundingClientRect();
        boxes.push({
          by: at,
          left: r.left + at.clientLeft,
          top: r.top + at.clientTop,
          right: r.left + at.clientLeft + at.clientWidth,
          bottom: r.top + at.clientTop + at.clientHeight,
        });
      }
    }
    return boxes;
  };

  const inHorizontalScroller = (el: Element): boolean => {
    for (let at: Element | null = el.parentElement; at && at !== document.body && at !== document.documentElement; at = at.parentElement) {
      const ox = style(at).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
    return false;
  };

  const stackingContext = (el: Element): Element => {
    for (let at: Element | null = el; at && at !== document.documentElement; at = at.parentElement) {
      const s = style(at);
      const pos = s.position;
      if (pos === 'fixed' || pos === 'sticky') return at;
      if (pos !== 'static' && s.zIndex !== 'auto') return at;
      if (s.zIndex !== 'auto' && at.parentElement) {
        const pd = style(at.parentElement).display;
        if (pd.includes('flex') || pd.includes('grid')) return at;
      }
      if (Number(s.opacity) < 1) return at;
      if (s.transform !== 'none' || s.filter !== 'none' || s.backdropFilter !== 'none' || s.clipPath !== 'none') return at;
      if (s.isolation === 'isolate') return at;
      if (/\b(layout|paint|strict|content)\b/.test(s.contain)) return at;
    }
    return document.documentElement;
  };

  const clipBox = (
    rect: { left: number; top: number; right: number; bottom: number },
    clips: { left: number; top: number; right: number; bottom: number }[],
  ) => clips.reduce((acc, c) => ({
    left: Math.max(acc.left, c.left),
    top: Math.max(acc.top, c.top),
    right: Math.min(acc.right, c.right),
    bottom: Math.min(acc.bottom, c.bottom),
  }), rect);

  const violations: LayoutViolation[] = [];
  const seenViolations = new Set<string>();
  const addViolation = (kind: LayoutViolation['kind'], detail: string) => {
    const key = `${kind}:${detail}`;
    if (!seenViolations.has(key)) { seenViolations.add(key); violations.push({ kind, detail }); }
  };

  // 1. Sideways scroll on documentElement
  const sideways = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  if (sideways > 1) {
    addViolation('sideways', `document scrolls ${sideways} px sideways (${document.documentElement.scrollWidth} > ${document.documentElement.clientWidth})`);
  }

  // 2. Collect visible controls and leaf text boxes for overlap, text-spill and offscreen checks.
  interface BoxItem {
    el: Element;
    rect: { left: number; top: number; right: number; bottom: number };
    context: Element;
    kind: 'control' | 'text';
  }
  const boxes: BoxItem[] = [];

  // Controls
  const controlSelector = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="link"]';
  for (const el of document.querySelectorAll(controlSelector)) {
    if (isIgnored(el) || !isPainted(el) || isMoving(el)) continue;
    const raw = el.getBoundingClientRect();
    if (raw.width < 2 || raw.height < 2 || isSrOnly(el, raw)) continue;
    const clips = clipRects(el);
    const vis = clipBox({ left: raw.left, top: raw.top, right: raw.right, bottom: raw.bottom }, clips);
    if (vis.right - vis.left < 2 || vis.bottom - vis.top < 2) continue;
    if (!inHorizontalScroller(el) && (vis.right > window.innerWidth + 2 || vis.left < -2)) {
      addViolation('offscreen', `${describe(el)} extends off screen (left=${Math.round(vis.left)}, right=${Math.round(vis.right)}, viewport=${window.innerWidth})`);
    }
    boxes.push({ el, rect: vis, context: stackingContext(el), kind: 'control' });
  }

  // Text nodes: check text painted outside its element, offscreen text, and collect text boxes for overlap.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node.textContent ?? '').trim()) continue;
    const el = node.parentElement;
    if (!el || el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'NOSCRIPT') continue;
    if (isIgnored(el) || !isPainted(el) || isMoving(el)) continue;
    const elRect = el.getBoundingClientRect();
    if (elRect.width < 1 && elRect.height < 1) continue;
    if (isSrOnly(el, elRect)) continue;

    const range = document.createRange();
    range.selectNodeContents(node);
    const lineRects = [...range.getClientRects()].filter(r => r.width > 1 && r.height > 1);
    if (!lineRects.length) continue;

    const elStyle = style(el);
    const ownClip = elStyle.overflowX !== 'visible' || elStyle.overflowY !== 'visible';
    const ancestorClips = clipRects(el);
    const allClips = ownClip
      ? [{
          by: el,
          left: elRect.left + el.clientLeft,
          top: elRect.top + el.clientTop,
          right: elRect.left + el.clientLeft + el.clientWidth,
          bottom: elRect.top + el.clientTop + el.clientHeight,
        }, ...ancestorClips]
      : ancestorClips;

    // Text painted outside its element (or outside an unclipped container box):
    // Find nearest non-inline box owning this text.
    let container: Element | null = el;
    while (container && style(container).display === 'inline') container = container.parentElement;
    const owner = container ?? el;
    const ownerStyle = style(owner);
    const ownerRect = owner.getBoundingClientRect();
    const ownerClipsX = ownerStyle.overflowX !== 'visible';

    const ctx = stackingContext(el);
    const inScroller = inHorizontalScroller(el);

    for (const line of lineRects) {
      const painted = clipBox({ left: line.left, top: line.top, right: line.right, bottom: line.bottom }, allClips);
      if (painted.right - painted.left < 2 || painted.bottom - painted.top < 2) continue;

      if (!ownerClipsX && (painted.right > ownerRect.right + 2 || painted.left < ownerRect.left - 2)) {
        addViolation('text-spill', `${describe(el)} paints text outside ${describe(owner)} (text right=${Math.round(painted.right)} vs box right=${Math.round(ownerRect.right)})`);
      } else {
        // Also check unclipped flex/header/pill ancestors (e.g. a flex-shrink:0 child painting outside its pill container).
        for (let anc: Element | null = owner.parentElement; anc && anc !== document.body && anc !== document.documentElement; anc = anc.parentElement) {
          const as = style(anc);
          if (as.overflowX !== 'visible') break;
          if (as.display.includes('flex') || as.display.includes('grid')) {
            const ar = anc.getBoundingClientRect();
            if (painted.right > ar.right + 2 || painted.left < ar.left - 2) {
              addViolation('text-spill', `${describe(el)} paints text outside ${describe(anc)} (text right=${Math.round(painted.right)} vs box right=${Math.round(ar.right)})`);
              break;
            }
          }
        }
      }

      if (!inScroller && (painted.right > window.innerWidth + 2 || painted.left < -2)) {
        addViolation('offscreen', `${describe(el)} text extends off screen (left=${Math.round(painted.left)}, right=${Math.round(painted.right)}, viewport=${window.innerWidth})`);
      }

      // Clamp text box vertically to the owning line's element box so tight line-height display numerals
      // do not report empty font-metric descender space as overlapping the next line, while keeping
      // full horizontal text extent to catch horizontal text spill onto sibling controls.
      const clampedTop = Math.max(painted.top, ownerRect.top);
      const clampedBottom = Math.min(painted.bottom, ownerRect.bottom);
      if (clampedBottom - clampedTop > 2) {
        boxes.push({ el, rect: { left: painted.left, top: clampedTop, right: painted.right, bottom: clampedBottom }, context: ctx, kind: 'text' });
      }
    }
  }

  // 3. Pairwise overlap > 2 px within the same stacking context.
  // Group by stacking context so we only compare elements in the same context.
  const byContext = new Map<Element, BoxItem[]>();
  for (const box of boxes) {
    let list = byContext.get(box.context);
    if (!list) { list = []; byContext.set(box.context, list); }
    list.push(box);
  }
  for (const list of byContext.values()) {
    // Sort by top so we can break early once b.top >= a.bottom - 2.
    list.sort((a, b) => a.rect.top - b.rect.top);
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]!;
        if (b.rect.top >= a.rect.bottom - 2) break;
        const iw = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
        if (iw <= 2) continue;
        const ih = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
        if (ih <= 2) continue;
        if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
        addViolation('overlap', `${describe(a.el)} overlaps ${describe(b.el)} by ${Math.round(iw)}x${Math.round(ih)} px`);
        if (violations.length >= 25) break;
      }
      if (violations.length >= 25) break;
    }
  }

  return { violations, optOuts };
}

async function currentLoadingStatus(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    for (const el of document.querySelectorAll('[role="status"]')) {
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const text = (el.textContent ?? '').trim();
      if (/(?:Loading|Reading|Verifying|Reconnecting)/i.test(text)) return text;
    }
    const busy = document.querySelector('main [aria-busy="true"]');
    if (busy && busy.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      return (busy.textContent ?? 'aria-busy').trim().slice(0, 80);
    }
    const mainText = document.querySelector('main')?.innerText ?? '';
    const match = /^(?:Loading|Reading|Verifying|Reconnecting)[^\n]*…$/m.exec(mainText);
    return match ? match[0] : null;
  });
}

async function waitForLoadingSettled(page: Page, limitMs = LOADING_LIMIT_MS): Promise<string | null> {
  const deadline = Date.now() + limitMs;
  let last: string | null = await currentLoadingStatus(page);
  while (last && Date.now() < deadline) {
    await page.waitForTimeout(100);
    last = await currentLoadingStatus(page);
  }
  return last;
}

function largestUnpagedCollection(body: unknown): { field: string; count: number } | null {
  if (Array.isArray(body) && body.length > COLLECTION_ROW_LIMIT) {
    return { field: '<root>', count: body.length };
  }
  if (body && typeof body === 'object') {
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (Array.isArray(value) && value.length > COLLECTION_ROW_LIMIT) {
        return { field: key, count: value.length };
      }
    }
  }
  return null;
}

// GY-5710: the cold seed is built in its own hook, outside the walk's budget. A trial's seed template is built from
// nothing, and on a loaded host that took 40-70 s of the test's 120 s, so a walk that held its own 60 s bound still
// ended as a bare "Test timeout". The hook's bound is the e2e case step's own, set with test.setTimeout inside the hook
// (beforeAll takes no timeout argument); the walk keeps its 60 s.
const SEED_TIMEOUT_MS = 180_000;
let seeded!: Awaited<ReturnType<typeof serveSeed>>, seedMs = 0;
test.beforeAll(async () => {
  test.setTimeout(SEED_TIMEOUT_MS);
  const repoRoot = resolve('.'), seedStarted = Date.now();
  if (!existsSync(join(repoRoot, 'dist', 'index.html'))) await ensureDashboardBuilt(repoRoot);
  seeded = await serveSeed(join(repoRoot, 'dist'));
  seedMs = Date.now() - seedStarted;
});

test('e2e:page-guard — every dashboard route holds across widths, disclosures, loading, errors, paging and merge events on the realistic seed', async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const shotDir = resolve(process.env.E2E_SCREENSHOTS_DIR || testInfo.outputDir);
  await mkdir(shotDir, { recursive: true });

  const started = Date.now();
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: VIEWPORT_HEIGHT },
      colorScheme: 'light',
      reducedMotion: 'reduce',
    });
    await context.addInitScript(() => {
      localStorage.setItem('mainworks.theme', 'daylight');
    });

    const page = await context.newPage();
    // Silence terminal websocket errors (no terminal daemon in seed).
    await page.routeWebSocket(/\/api\/terminal/, () => {});

    let currentRoute = 'initial';
    let currentWidth = 1280;
    let routeFailures: Failure[] = [];
    let simulatedMergeOffset = 0;
    let holdNextCollectionMs = 0;
    let triggerMergeOnCollection = false;
    const inFlightByEndpoint = new Map<string, number>();
    const allOptOuts = new Set<string>();
    const retriedRoutes: string[] = [];

    const captureShot = async (route: string, width: number, tag: string): Promise<string> => {
      const safe = `${route.replace(/[^a-z0-9-]+/gi, '_')}-${width}-${tag}.png`;
      const path = join(shotDir, safe);
      await page.screenshot({ path, fullPage: false }).catch(() => {});
      return path;
    };

    const recordFailure = async (kind: string, detail: string, takeShot = true) => {
      const screenshot = takeShot ? await captureShot(currentRoute, currentWidth, `${kind}-${routeFailures.length + 1}`) : undefined;
      routeFailures.push({ route: currentRoute, width: currentWidth, kind, detail, screenshot });
    };

    page.on('console', msg => {
      if (msg.type() === 'error') {
        routeFailures.push({ route: currentRoute, width: currentWidth, kind: 'console-error', detail: msg.text() });
      }
    });
    page.on('pageerror', err => {
      routeFailures.push({ route: currentRoute, width: currentWidth, kind: 'page-error', detail: err.message });
    });

    // Intercept API requests to:
    // 1. Detect 5xx responses
    // 2. Detect collection fetches returning > 500 rows without paging
    // 3. Inject simulated merge events (incrementing counts.delivered) and detect in-flight fetch restarts
    await page.route('**/api/**', async (route: Route) => {
      const req = route.request();
      const url = new URL(req.url());
      const key = `${req.method()} ${url.pathname}${url.search}`;
      const isPollingSnapshot = url.pathname === '/api/work-snapshot' && !url.searchParams.has('view');

      if (!isPollingSnapshot) {
        const active = inFlightByEndpoint.get(key) ?? 0;
        if (active > 0) {
          routeFailures.push({
            route: currentRoute,
            width: currentWidth,
            kind: 'merge-restart',
            detail: `in-flight fetch ${key} was restarted while ${active} request(s) were still in flight`,
          });
        }
        inFlightByEndpoint.set(key, active + 1);
      }

      try {
        if (!isPollingSnapshot && holdNextCollectionMs > 0) {
          const wait = holdNextCollectionMs;
          holdNextCollectionMs = 0;
          if (triggerMergeOnCollection) {
            triggerMergeOnCollection = false;
            simulatedMergeOffset++;
            void page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); }).catch(() => {});
          }
          await new Promise(r => setTimeout(r, wait));
        }

        const response = await route.fetch().catch(() => null);
        if (!response) {
          await route.abort('failed').catch(() => {});
          return;
        }
        const status = response.status();
        if (status >= 500) {
          routeFailures.push({
            route: currentRoute,
            width: currentWidth,
            kind: 'http-5xx',
            detail: `${key} returned HTTP ${status}`,
          });
        }

        const contentType = response.headers()['content-type'] ?? '';
        const hasPaging = PAGING_PARAMS.some(p => url.searchParams.has(p));
        // GY-5710: a paged collection is never an unbounded fetch, and only a poll is rewritten after a merge, so a paged
        // answer that is not a poll passes through untouched. Reading and re-serializing every answer (67 MB per walk, 52 MB
        // of it the closed ledger's pages) ran on the one thread that serves the control plane and drives the browser, and a
        // loaded host spent more than half the walk there.
        if (hasPaging && !isPollingSnapshot) {
          await route.fulfill({ response }).catch(() => {});
          return;
        }
        if (contentType.includes('application/json')) {
          const body = await response.json().catch(() => null);
          if (body !== null) {
            if (!hasPaging) {
              const big = largestUnpagedCollection(body);
              if (big) {
                routeFailures.push({
                  route: currentRoute,
                  width: currentWidth,
                  kind: 'unbounded-fetch',
                  detail: `${key} returned ${big.count} rows in "${big.field}" without paging`,
                });
              }
            }
            if (isPollingSnapshot && simulatedMergeOffset > 0 && body && typeof body === 'object' && body.counts && typeof body.counts.delivered === 'number') {
              body.counts.delivered += simulatedMergeOffset;
              await route.fulfill({ response, json: body }).catch(() => {});
              return;
            }
            await route.fulfill({ response, json: body }).catch(() => {});
            return;
          }
        }
        await route.fulfill({ response }).catch(() => {});
      } finally {
        if (!isPollingSnapshot) {
          const cur = inFlightByEndpoint.get(key) ?? 1;
          if (cur <= 1) inFlightByEndpoint.delete(key);
          else inFlightByEndpoint.set(key, cur - 1);
        }
      }
    });

    // Sign in as the owner (admin human principal) and wait for shell + navigation to appear.
    await page.goto(`${seeded.url}/?sign-in#overview`, { waitUntil: 'domcontentloaded' });
    await signIn(page, null, seeded.ownerToken);
    await expect(page.locator('nav[aria-label="Main"] a[href^="#"]').first()).toBeVisible({ timeout: 15_000 });
    await waitForLoadingSettled(page, 15_000);

    // Discover every route the primary navigation links to.
    const mainRoutes = await page.locator('nav[aria-label="Main"] a[href^="#"]').evaluateAll(els =>
      els.map(el => el.getAttribute('href')!).filter(Boolean),
    );
    expect(mainRoutes.length, 'main navigation links discovered').toBeGreaterThan(0);

    const walkRoute = async (routeHash: string, subTabLabel?: string, isRetry = false): Promise<Failure[]> => {
      currentRoute = subTabLabel ? `${routeHash} (${subTabLabel})` : routeHash;
      currentWidth = 1280;
      routeFailures = [];
      inFlightByEndpoint.clear();

      await page.setViewportSize({ width: 1280, height: VIEWPORT_HEIGHT });
      if (isRetry) {
        await page.goto(`${seeded.url}/${routeHash}`, { waitUntil: 'domcontentloaded' });
        await expect(page.locator('nav[aria-label="Main"] a[href^="#"]').first()).toBeVisible({ timeout: 15_000 });
        if (subTabLabel) {
          await page.locator('nav[aria-label="Pages in this section"] button').filter({ hasText: subTabLabel }).first().click();
        }
      } else if (subTabLabel) {
        await page.locator('nav[aria-label="Pages in this section"] button').filter({ hasText: subTabLabel }).first().click();
      } else {
        await page.evaluate(hash => { location.hash = hash; }, routeHash);
      }
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

      // Check initial loading settles within 5 s.
      const stuckInitial = await waitForLoadingSettled(page, LOADING_LIMIT_MS);
      if (stuckInitial) {
        await recordFailure('stuck-loading', `initial load still showing "${stuckInitial}" after ${LOADING_LIMIT_MS} ms`);
      }

      // Resize in place across all widths and check generic layout rules.
      for (const width of WIDTHS) {
        currentWidth = width;
        await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
        const report = await page.evaluate(checkLayoutInPage);
        for (const opt of report.optOuts) allOptOuts.add(`${currentRoute} @ ${width}px: ${opt}`);
        if (report.violations.length) {
          const shot = await captureShot(currentRoute, width, 'layout');
          for (const v of report.violations) {
            routeFailures.push({ route: currentRoute, width, kind: v.kind, detail: v.detail, screenshot: shot });
          }
        }
      }

      // Restore 1280 px for disclosures and simulated merge event.
      currentWidth = 1280;
      await page.setViewportSize({ width: 1280, height: VIEWPORT_HEIGHT });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

      // Open each non-mutating disclosure on the page, check it settles, then close <details> so dropdowns
      // do not stay open across subsequent routes/widths.
      // 1) Closed <details> summaries inside main and header
      const allDetails = page.locator('details');
      const detailsCount = Math.min(await allDetails.count(), 8);
      for (let i = 0; i < detailsCount; i++) {
        const details = allDetails.nth(i);
        const isOpen = await details.evaluate(el => el.hasAttribute('open')).catch(() => true);
        if (isOpen) continue;
        const summary = details.locator(':scope > summary').first();
        if (!(await summary.isVisible().catch(() => false))) continue;
        holdNextCollectionMs = 120;
        triggerMergeOnCollection = true;
        await summary.click({ timeout: 3_000 }).catch(() => {});
        const stuck = await waitForLoadingSettled(page, LOADING_LIMIT_MS);
        if (stuck) {
          await recordFailure('stuck-loading', `disclosure <summary> still showing "${stuck}" after ${LOADING_LIMIT_MS} ms`);
        }
        // Close it again so header dropdowns / disclosures do not obscure later checks.
        if (await details.evaluate(el => el.hasAttribute('open')).catch(() => false)) {
          await summary.click({ timeout: 3_000 }).catch(() => {});
        }
      }

      // 2) Non-mutating disclosure rows/buttons: [aria-expanded="false"], [data-goal] (first one)
      const disclosureSelectors = ['main [aria-expanded="false"]', 'main [data-goal]'];
      for (const selector of disclosureSelectors) {
        const el = page.locator(selector).first();
        if (await el.isVisible().catch(() => false)) {
          const label = ((await el.textContent().catch(() => '')) ?? selector).trim().slice(0, 60);
          holdNextCollectionMs = 120;
          triggerMergeOnCollection = true;
          await el.click().catch(() => {});
          const stuck = await waitForLoadingSettled(page, LOADING_LIMIT_MS);
          if (stuck) {
            await recordFailure('stuck-loading', `disclosure "${label}" still showing "${stuck}" after ${LOADING_LIMIT_MS} ms`);
          }
        }
      }

      // Fire one simulated merge event on this route and ensure no in-flight fetch restarts or loading stalls.
      holdNextCollectionMs = 120;
      triggerMergeOnCollection = false;
      simulatedMergeOffset++;
      await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await page.waitForTimeout(150);
      const stuckAfterMerge = await waitForLoadingSettled(page, LOADING_LIMIT_MS);
      if (stuckAfterMerge) {
        await recordFailure('stuck-loading', `after simulated merge event, still showing "${stuckAfterMerge}" after ${LOADING_LIMIT_MS} ms`);
      }

      return [...routeFailures];
    };

    const finalFailures: Failure[] = [];
    const visitedTabs = new Set<string>();

    for (const routeHash of mainRoutes) {
      let failures = await walkRoute(routeHash);
      if (failures.length) {
        const retryMsg = `page-guard: retrying failed route ${routeHash} once (${failures.length} failure(s))`;
        console.log(retryMsg);
        retriedRoutes.push(retryMsg);
        failures = await walkRoute(routeHash, undefined, true);
      }
      finalFailures.push(...failures);

      // Also visit any sub-tabs in "Pages in this section" navigation.
      const subTabs = await page.locator('nav[aria-label="Pages in this section"] button').evaluateAll(els =>
        els.filter(el => el.getAttribute('aria-current') !== 'page').map(el => (el.textContent ?? '').trim()).filter(Boolean),
      );
      for (const tabLabel of subTabs) {
        const key = `${routeHash}:${tabLabel}`;
        if (visitedTabs.has(key)) continue;
        visitedTabs.add(key);
        let tabFailures = await walkRoute(routeHash, tabLabel);
        if (tabFailures.length) {
          const retryMsg = `page-guard: retrying failed route ${routeHash} (${tabLabel}) once (${tabFailures.length} failure(s))`;
          console.log(retryMsg);
          retriedRoutes.push(retryMsg);
          tabFailures = await walkRoute(routeHash, tabLabel, true);
        }
        finalFailures.push(...tabFailures);
      }
    }

    if (allOptOuts.size) {
      console.log(`page-guard opt-outs (${allOptOuts.size}):\n${[...allOptOuts].join('\n')}`);
    } else {
      console.log('page-guard opt-outs: none');
    }

    const elapsedMs = Date.now() - started;
    console.log(`page-guard completed ${mainRoutes.length + visitedTabs.size} routes in ${(elapsedMs / 1000).toFixed(1)}s (seed setup ${(seedMs / 1000).toFixed(1)}s)`);

    await context.close();

    if (finalFailures.length) {
      const summary = finalFailures
        .map(f => `[${f.kind}] ${f.route} @ ${f.width}px: ${f.detail}${f.screenshot ? ` (screenshot: ${f.screenshot})` : ''}`)
        .join('\n');
      expect(finalFailures, `page-guard failures:\n${summary}`).toEqual([]);
    }
    expect(elapsedMs, `page-guard must finish in under 60 seconds (took ${(elapsedMs / 1000).toFixed(1)}s)`).toBeLessThan(60_000);
  } finally {
    await seeded?.close();
  }
});

// GY-4790: the whole-page screenshots a product review of a web/ change is given — every dashboard
// page the diff touches, full page, at 1280x800, 1140 and 390 px wide, before (the base tip's built
// dashboard) and after (the head's), each served by a real control plane on a fresh copy of the
// realistic seed (GY-5264, src/e2e/realistic-seed.ts: 5,000 closed items, 40 open, 5 Caretaker
// faults, 200-character titles). The review launcher runs it (src/review-page-shots.ts) with the two
// built dist/ directories and hands the reviewer the files:
//
//   node scripts/product-review-pages.mjs --before DIST --after DIST --pages home,work --out DIR [--root REPO] [--widths 1280,1140,390] [--height 800] [--deadline-ms MS]
//
// GY-5505: with --deadline-ms the capture starts no shot once that long has passed, and lists each
// page-width it did not reach in notLoaded, so it ends before the runner that launched it kills it.
//
// GY-5103: a side may instead be a served control plane (--after-url URL): the head served by its own
// e2e.serve command on the install's own repository and a snapshot of its database, read as the
// local viewer at the real clock, so the screenshots show the install's own data:
//
//   node scripts/product-review-pages.mjs --after-url http://127.0.0.1:4391 --pages home,work --out DIR
//
// GY-5264: the same walk is the layout guard. With --guard it writes no file and only measures:
//
//   node scripts/product-review-pages.mjs --after DIST --pages home,work --out DIR --widths 390,800,1140,1280 --guard
//
// Prints one JSON object: {"shots": ["before-home-1280.png", …], "sideways": ["after-work at 390 px scrolls 12 px sideways"],
// "clipped": ["after-work at 390 px: a.row's text is cut off by div.cell (\"Keep orders on a phone\")"],
// "offscreen": ["after-work at 390 px: span.title ends 40 px past the window's edge (\"Keep orders on a phone\")"],
// "covered": ["after-work at 390 px: span.title is drawn under div.overlay (\"Keep orders on a phone\")"],
// "notLoaded": ["after-work at 1280 px did not load its work snapshot within 30 s", "after-work at 390 px was still loading after 15 s: Loading work…"]}.

import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(process.argv.find(arg => arg === '--root') ? process.argv[process.argv.indexOf('--root') + 1] : fileURLToPath(new URL('..', import.meta.url)));
const { launchBrowser } = await import(pathToFileURL(join(root, 'scripts/demo-server.mjs')).href);
// The seed and the control plane are TypeScript: load them through tsx, as the CLI's tests do.
const { register } = await import(pathToFileURL(join(root, 'node_modules/tsx/dist/esm/api/index.mjs')).href);
register();
const { serveSeed } = await import(pathToFileURL(join(root, 'src/e2e/realistic-seed.ts')).href);

const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const sides = Object.fromEntries(['before', 'after'].flatMap(side => {
  const dist = arg(`--${side}`, null), url = arg(`--${side}-url`, null);
  return dist || url ? [[side, { dist, url }]] : [];
}));
const pages = (arg('--pages') ?? '').split(',').map(page => page.trim()).filter(Boolean);
const out = resolve(arg('--out') ?? '.');
const widths = (arg('--widths') ?? '1280,1140,390').split(',').map(Number).filter(width => width > 0);
const height = Number(arg('--height') ?? 800);
/** The layout guard's walk: measure each page and write no file. */
const guard = process.argv.includes('--guard');
const deadline = arg('--deadline-ms') ? Date.now() + Number(arg('--deadline-ms')) : Infinity;
const pastDeadline = () => Date.now() > deadline;
if (!Object.keys(sides).length || !pages.length) { console.error('usage: --before DIST --after DIST --pages a,b --out DIR [--after-url URL] [--widths 1280,1140,390] [--guard]'); process.exit(2); }
if (!guard) await mkdir(out, { recursive: true });

// A loading line as a reader sees it: `innerText` leaves out what a page hides at a width (the Overview's folded details).
// A page is read where its content is: its main, else its body (GY-5531). A page may have no main — the
// dashboard's sign-in mounts none until it has something to show — and read as empty for want of one,
// such a page waited out every capture and was listed as still loading.
const loadingLine = page => page.evaluate(() => {
  const text = (document.querySelector('main') ?? document.body)?.innerText ?? '';
  return /(?:Verifying|Reading|Loading|Reconnecting)[^\n]*…/.exec(text)?.[0] ?? (text.trim() ? null : 'empty page');
});
/** A page is read once two checks 250 ms apart show no loading line, or once `waitMs` has passed whatever it shows: the line still there, or null. */
const settle = async (page, waitMs) => {
  const deadline = Date.now() + waitMs;
  for (let line = await loadingLine(page), quiet = 0; line || quiet < 2; await page.waitForTimeout(250)) {
    if (Date.now() > deadline) return line;
    line = await loadingLine(page); quiet = line ? 0 : quiet + 1;
  }
  return null;
};

/**
 * What a page's layout gets wrong, one line each, read once the page has settled: text a box cuts
 * off with no ellipsis or scroller to reach the rest, text painted past the window's edge, and text
 * drawn under another element. What a page hides on purpose is not judged: text out of sight, in a
 * closed fold, kept for readers alone, or under a bar that stays put while the page scrolls. An
 * element still moving is not judged either: it is on its way somewhere.
 */
const layoutFaults = () => {
  const describe = element => `${element.tagName.toLowerCase()}${element.id ? '#' + element.id : ''}${typeof element.className === 'string' && element.className.trim() ? '.' + element.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`;
  const words = element => `"${(element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 60)}"`;
  const styles = new Map();
  const style = element => styles.get(element) ?? (styles.set(element, getComputedStyle(element)), styles.get(element));
  // The boxes that cut what the element paints — its own and every container's up to the page, when they hide overflow — each with the element that owns it.
  const cuts = element => { const boxes = []; for (let at = element; at && at !== document.body; at = at.parentElement) { const { overflowX, overflowY } = style(at); if (overflowX !== 'visible' || overflowY !== 'visible') { const rect = at.getBoundingClientRect(); boxes.push({ by: at, left: rect.left + at.clientLeft, top: rect.top + at.clientTop, right: rect.left + at.clientLeft + at.clientWidth, bottom: rect.top + at.clientTop + at.clientHeight }); } } return boxes; };
  const animations = document.getAnimations().map(animation => animation.effect?.target).filter(target => target instanceof Element);
  const moving = element => animations.some(target => target.contains(element) || element.contains(target));
  // Painted for the eye: not display none, invisible or transparent, not inside a closed fold, and not skipped by content-visibility.
  const painted = element => { const closed = element.closest('details:not([open])'); return !(closed && !closed.querySelector(':scope > summary')?.contains(element)) && element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }); };
  // In a bar that stays put while the page scrolls: content under it is only waiting to be scrolled into view.
  const pinned = element => { for (let at = element; at && at !== document.body; at = at.parentElement) { const position = style(at).position; if (position === 'fixed' || position === 'sticky') return true; } return false; };
  const clipped = [], offscreen = [], covered = [], seen = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement;
    if (!element || seen.has(element) || !(node.textContent ?? '').trim()) continue;
    seen.add(element);
    // Text a page hides on purpose is not judged: not painted, still moving, or kept for readers alone (a 1 px clipped box).
    const box = element.getBoundingClientRect();
    if (!painted(element) || moving(element) || (box.width < 2 && box.height < 2 && style(element).position === 'absolute')) continue;
    const range = document.createRange(); range.selectNodeContents(node);
    const cutsOf = cuts(element), lines = [...range.getClientRects()].filter(rect => rect.width > 1 && rect.height > 1);
    // What each line of the text paints, once every box that cuts it has: a sliver under 4 px wide is no text to read.
    const shown = lines.map(rect => cutsOf.reduce((part, cut) => { const left = Math.max(part.left, cut.left), top = Math.max(part.top, cut.top); return { left, top, right: Math.min(part.right, cut.right), bottom: Math.min(part.bottom, cut.bottom) }; }, rect)).filter(part => part.right - part.left > 3 && part.bottom - part.top > 1);
    if (!shown.length) continue;
    // The innermost box that ends a line decides: an ellipsis or a scroller keeps the rest reachable; any other box loses the reader's text.
    for (const line of lines) {
      const cut = cutsOf.find(clip => line.right > clip.right + 1 || line.left < clip.left - 1);
      if (!cut) break;
      if (style(cut.by).textOverflow !== 'ellipsis' && !/^(auto|scroll)$/.test(style(cut.by).overflowX)) clipped.push(`${describe(element)}'s text is cut off by ${describe(cut.by)} (${words(element)})`);
      break;
    }
    const right = Math.max(...shown.map(part => part.right));
    if (right > innerWidth + 1) offscreen.push(`${describe(element)} ends ${Math.round(right - innerWidth)} px past the window's edge (${words(element)})`);
    // The first line's middle: hit-tested there, the text itself or something in its own line of ancestry must answer.
    const part = shown[0], x = Math.min(part.left + (part.right - part.left) / 2, innerWidth - 1), y = Math.min(part.top + (part.bottom - part.top) / 2, innerHeight - 1);
    if (x < 0 || y < 0 || part.top > innerHeight || part.bottom < 0) continue;
    const hit = document.elementFromPoint(x, y);
    if (!hit || hit.contains(element) || element.contains(hit) || style(hit).pointerEvents === 'none' || !painted(hit) || pinned(hit)) continue;
    covered.push(`${describe(element)} is drawn under ${describe(hit)} (${words(element)})`);
  }
  return { clipped: [...new Set(clipped)], offscreen: [...new Set(offscreen)], covered: [...new Set(covered)] };
};

/** A served control plane's pages as a person on that machine first sees them: the local viewer, at the real clock, in the light theme, without ambient motion. The seeded plane is read the same way. One browser context serves every page at a width, so the dashboard's own files are fetched once. */
const servedContext = (browser, viewport) => (async () => {
  const context = await browser.newContext({ viewport, colorScheme: 'light', reducedMotion: 'reduce' });
  await context.addInitScript(() => localStorage.setItem('mainworks.theme', 'daylight'));
  return context;
})();

/** How long a page's work snapshot is waited for (Playwright's own default): past it, the page is a finding, not a failed capture. */
const snapshotWaitMs = 30_000;

const shots = [], sideways = [], notLoaded = [], clipped = [], offscreen = [], covered = [];
const browser = await launchBrowser();
try {
  for (const [side, { dist, url }] of Object.entries(sides)) {
    const skip = (page, width) => notLoaded.push(`${side}-${page} at ${width} px was not captured: the capture ran out of time`);
    if (pastDeadline()) { for (const width of widths) for (const page of pages) skip(page, width); continue; }
    const seeded = dist ? await serveSeed(dist) : null;
    const origin = seeded?.url ?? url;
    try {
      for (const width of widths) {
        const context = await servedContext(browser, { width, height });
        // The guard walks the pages of a width in one tab, opening each as a reader does from the first; a capture loads each page afresh.
        const tab = guard ? await context.newPage() : null;
        try {
          for (const [index, page] of pages.entries()) {
            if (pastDeadline()) { skip(page, width); continue; }
            const shot = guard ? tab : await context.newPage();
            const fresh = !guard || index === 0;
            const snapshot = fresh ? shot.waitForResponse(response => new URL(response.url()).pathname === '/api/work-snapshot' && response.ok(), { timeout: snapshotWaitMs }) : null;
            if (fresh) await shot.goto(`${origin}/#${page}`);
            else await shot.evaluate(hash => { location.hash = hash; }, `#${page}`);
            // GY-5244: a page whose snapshot does not answer in time is captured as it stands and listed, and the rest go on.
            const response = snapshot ? await snapshot.then(answer => answer, () => null) : undefined;
            if (response) await response.finished();
            // A capture gives a page 15 s; the guard, which judges it, a minute, so a loaded machine is no finding.
            const waitMs = guard ? 60_000 : 15_000;
            const loading = await settle(shot, waitMs);
            if (response === null) notLoaded.push(`${side}-${page} at ${width} px did not load its work snapshot within ${snapshotWaitMs / 1000} s`);
            else if (loading) notLoaded.push(`${side}-${page} at ${width} px was still loading after ${waitMs / 1000} s: ${loading}`);
            const over = await shot.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            if (over > 0) sideways.push(`${side}-${page} at ${width} px scrolls ${over} px sideways`);
            for (const [kind, faults] of Object.entries(await shot.evaluate(layoutFaults))) ({ clipped, offscreen, covered })[kind].push(...faults.map(fault => `${side}-${page} at ${width} px: ${fault}`));
            if (!guard) {
              const name = `${side}-${page}-${width}.png`;
              await shot.screenshot({ path: join(out, name), fullPage: true });
              // The page's visible text beside its image, so a finding can quote what the page said.
              await writeFile(join(out, `${side}-${page}-${width}.txt`), await shot.evaluate(() => document.body.innerText));
              shots.push(name);
              await shot.close();
            }
          }
        } finally { await context.close(); }
      }
    } finally {
      await seeded?.close();
    }
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify({ shots, sideways, clipped, offscreen, covered, notLoaded }));

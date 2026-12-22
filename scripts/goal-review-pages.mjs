// GY-5104: the goal review's screenshots — the goal's pages on the install's own running dashboard,
// signed in with the loop's credential, full page (up to three screens) at 1280x800 and 390x844. The
// goal opens on the Goals page; any other page the goal names opens at its #id. Beside each image,
// the page's text. The walk is read-only: every request but a GET or HEAD is refused in the browser and
// listed under "refused".
//
// GY-5267: --explore is the QA walk after a deploy (no --goal): on each page it opens every disclosure
// and toggle, waits out each loading line, and lists each defect it sees under its structured key
// (route, symptom: stuck_loading, auth_splash, error_text, sideways_scroll).
//
//   node scripts/goal-review-pages.mjs --url URL --token-file FILE (--goal NAME | --explore) --pages goals,map [--viewports 1280x800,390x844] --out DIR
//
// GY-5787: a page given as route=path (a project's featureMap url) opens at URL + path, without the dashboard's sign-in.
//
// Prints one JSON object: {"shots": ["goal-review-goals-1280.png", …], "notes": {"goal-review-map-390.png": "scrolls 40 px sideways"}, "refused": ["POST /api/…"], "defects": [{route, symptom, detail, screenshot}]}
//
// GY-5651: the loading line a page is read on is scripts/qa-explore.mjs's: a line of the page's own, never a sentence
// that quotes one. The Caretaker list reports the line a browser was stuck on, and read from the whole body's text it left every
// page whose list the walk opened filed as stuck.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const { launchBrowser } = await import(pathToFileURL(join(root, 'scripts/demo-server.mjs')).href);
const { addDefect, explorePage, readOnly, settle } = await import(pathToFileURL(join(root, 'scripts/qa-explore.mjs')).href);
const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const url = arg('--url')?.replace(/\/$/, ''), goal = arg('--goal'), out = resolve(arg('--out') ?? '.');
const viewports = (arg('--viewports') ?? '1280x800,390x844').split(',').map(size => { const [width, height] = size.split('x').map(Number); return { width, height }; });
const pages = (arg('--pages') ?? 'goals').split(',').map(page => page.trim()).filter(Boolean);
const explore = process.argv.includes('--explore');
if (!url || !(goal || explore) || !arg('--token-file')) { console.error('usage: --url URL --token-file FILE (--goal NAME | --explore) --pages a,b --out DIR'); process.exit(2); }
const token = (await readFile(arg('--token-file'), 'utf8')).trim();
await mkdir(out, { recursive: true });

/** Opens every shortened list on the Goals page, so a goal past its list's fifth row can be opened. */
const expandLists = async tab => {
  for (let more = tab.getByRole('button', { name: /^Show \d+ more$/ }); await more.count() > 0; more = tab.getByRole('button', { name: /^Show \d+ more$/ })) await more.first().click();
};
const shots = [], notes = {}, refused = [], defects = [];
const browser = await launchBrowser();
try {
  for (const viewport of viewports) {
    for (const entry of pages) {
      const [page, path] = entry.split(/=(.*)/s), address = path ? `${url}${path}` : `${url}/#${page}`;
      const context = await browser.newContext({ viewport });
      // Read-only: the walk reads the live dashboard and never changes it.
      await readOnly(context, refused);
      const tab = await context.newPage();
      if (!path) await tab.addInitScript(value => { localStorage.setItem('mainworks.theme', 'daylight'); localStorage.setItem('mainworks-token', value); }, token);
      await tab.goto(address);
      // The QA walk waits once per page; a page already seen stuck is not waited on again at the next width.
      const stuck = defects.some(seen => seen.route === page && seen.symptom === 'stuck_loading');
      await (explore ? settle(tab, stuck ? 2_000 : 15_000, 1) : settle(tab));
      const name = `goal-review-${page}-${viewport.width}.png`;
      if (explore) await explorePage(tab, { url, page, address: path ? address : undefined, width: viewport.width, name, defects, refused });
      if (page === 'goals' && goal) {
        await expandLists(tab);
        await tab.locator(`[data-goal="${goal.replace(/["\\]/g, '\\$&')}"]`).first().click({ timeout: 20_000 }).catch(() => {});
        await settle(tab);
      }
      const over = await tab.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (over > 0) notes[name] = `the page scrolls ${over} px sideways at ${viewport.width} px`;
      if (over > 0 && explore) addDefect(defects, page, 'sideways_scroll', `The ${page} page scrolls ${over} px sideways at ${viewport.width} px`, name);
      // The whole page up to three screens tall, so each image stays within the control plane's 2 MB upload.
      const tall = await tab.evaluate(() => document.documentElement.scrollHeight);
      // GY-5323: Chromium paints position:fixed bottom chrome (.main-nav, .version-label) at the first
      // viewport's bottom across the middle of tall fullPage:true captures. Move them to document bottom
      // for the shot so the scrollable layout shows without mid-page overlays.
      if (tall > viewport.height) {
        await tab.evaluate(height => {
          for (const el of document.querySelectorAll('.main-nav, .version-label')) {
            if (getComputedStyle(el).position !== 'fixed') continue;
            const rect = el.getBoundingClientRect();
            const fromBottom = window.innerHeight - rect.bottom;
            el.style.position = 'absolute';
            const parent = el.offsetParent && getComputedStyle(el.offsetParent).position !== 'static' ? el.offsetParent : null;
            const offsetTop = parent ? parent.getBoundingClientRect().top + window.scrollY : 0;
            el.style.top = `${Math.max(0, height - fromBottom - rect.height - offsetTop)}px`;
            el.style.bottom = 'auto';
          }
        }, tall);
      }
      await tab.screenshot({ path: join(out, name), fullPage: true, clip: { x: 0, y: 0, width: viewport.width, height: Math.min(tall, viewport.height * 3) } });
      await writeFile(join(out, name.replace(/\.png$/, '.txt')), await tab.evaluate(() => document.body.innerText));
      shots.push(name);
      await context.close();
    }
  }
} finally { await browser.close(); }
console.log(JSON.stringify({ shots, notes, refused: [...new Set(refused)], defects }));

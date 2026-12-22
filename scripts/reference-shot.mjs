// GY-5107: a goal's reference design (docs/references/<goal>.html) rendered to whole-page PNGs at
// each width a product review captures, so the reviewer opens the approved picture beside the
// candidate's screenshots (src/review-reference.ts runs it and compares them):
//
//   node scripts/reference-shot.mjs --file FILE --out DIR [--widths 1280,390] [--height 800] [--root REPO]
//
// Prints one JSON object: {"shots": ["reference-1280.png", …]}.
//
// A reference renders from its own file alone: nothing outside it is fetched, so an offline host
// and a connected one draw the same picture (a web font falls back to a local one).

import { writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(process.argv.find(arg => arg === '--root') ? process.argv[process.argv.indexOf('--root') + 1] : fileURLToPath(new URL('..', import.meta.url)));
const { launchBrowser } = await import(pathToFileURL(join(root, 'scripts/demo-server.mjs')).href);

const arg = (name) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const file = arg('--file'), out = resolve(arg('--out') ?? '');
const widths = (arg('--widths') ?? '1280,390').split(',').map(Number).filter(width => width > 0);
const height = Number(arg('--height') ?? 800);
if (!file || !arg('--out') || !widths.length) { console.error('usage: --file FILE --out DIR [--widths 1280,390]'); process.exit(2); }

// The page's scripts and fonts settle briefly; a canvas a mockup draws is painted by then.
const settle = page => page.waitForTimeout(300);
const shots = [];
const browser = await launchBrowser();
try {
  for (const width of widths) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    await page.route(/^https?:\/\//, route => route.abort());
    await page.goto(pathToFileURL(resolve(file)).href, { waitUntil: 'load' });
    await settle(page);
    const name = `${basename(file, '.html')}-${width}.png`;
    await page.screenshot({ path: join(out, name), fullPage: true });
    // The reference's visible text beside its image, as the candidate's screenshots carry theirs.
    await writeFile(join(out, `${basename(file, '.html')}-${width}.txt`), await page.evaluate(() => document.body.innerText));
    shots.push(name);
    await context.close();
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify({ shots }));

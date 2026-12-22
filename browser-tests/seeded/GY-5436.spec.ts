import { test, expect } from '@playwright/test';
import { NOW } from '../ui-board';
import { ownerBar, rowReadsWhole } from '../status-pill';
import { checkBuilderList } from '../builder-ui-preflight';
import { openSignedIn } from '../signed-in';
import { iso, minute } from './seed';

// GY-5436 AC-3: the Caretaker count opens its list in two labelled parts — 'Filed to Mainworks · 24 h', the faults the Caretaker
// filed upstream in the last 24 h and where each went, and 'Open here', the faults open on this install that the header counts.
// The seed holds one fault filed to Mainworks (its item, out of this project's backlog), one Mainworks refused, and one open only
// here. At 1280 and 390 px the list opens from the header, both parts read under their headings, and no line contradicts the count.
const filedFaults = [
  { faultKey: 'caretaker-fault:filed', title: 'Claude launcher loops on the folder trust prompt', key: 'GY-5436', href: 'https://mainworks.example.com/#GY-5436', reason: null, at: iso(-45 * minute) },
  { faultKey: 'caretaker-fault:refused', title: 'The Lead stops dispatching after a restart', key: null, href: null, reason: '403 Operator permission required', at: iso(-20 * minute) },
];
const openHere = { view: 'setup', summary: 'The remote refused the fetch of main: Repository not found.' };
/** The faults open here once the seed's live poll has grown them: twelve, more than the list shows at once. */
const twelveOpen = () => {
  const seeded = ownerBar().status().caretaker.faults;
  return [...seeded, ...Array.from({ length: 12 - seeded.length }, (_, n) => ({ view: 'lead', summary: `Job ${n + 1} starved for an hour.` }))];
};
/** The owner's top bar with the given Caretaker faults, checked 12 min ago, and filings. */
const caretaker = (faults: { view: string; summary: string }[], filings: unknown[]) => ({ caretaker: { checkedAt: iso(-12 * minute), faults }, caretakerFilings: filings });
const filedPart = 'Filed to Mainworks · 24 h';

for (const width of [1280, 390]) {
  test(`e2e:pages-seeded-review — GY-5436: the Caretaker count opens two labelled parts, one fault filed to Mainworks and one refused over one open here, all readable at ${width} px`, async ({ page }) => {
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize({ width, height: 900 });
    const bar = ownerBar();
    await openSignedIn(page, { board: true, hash: '#work', onRoute: bar.onRoute, status: () => ({ ...bar.status(), ...caretaker([openHere], filedFaults) }) });
    await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
    const pill = page.locator('header.main-top-bar .caretaker-pill'), panel = pill.locator('.caretaker-faults-panel');
    const count = pill.locator('summary.caretaker-count');
    await expect(count, 'the header counts the one fault open here').toHaveText('Caretaker: 1 fault · 12 min ago', { timeout: 15_000 });

    // The list opens from the header's count, in two labelled parts, each heading readable.
    await count.click();
    await expect(panel.getByRole('heading')).toHaveText([filedPart, 'Open here']);
    for (const heading of await panel.getByRole('heading').all()) await rowReadsWhole(heading, width);
    const filed = panel.getByRole('list', { name: filedPart, exact: true }), open = panel.getByRole('list', { name: 'Caretaker faults', exact: true });
    await checkBuilderList(filed, 'li', 2);
    await checkBuilderList(open, 'li', 1);
    // Filed to Mainworks · 24 h: the fault filed as its Mainworks item (a link that opens it) and out of this project's backlog...
    const [filedRow, refusedRow] = await filed.getByRole('listitem').all();
    await expect(filedRow).toContainText('Claude launcher loops on the folder trust prompt');
    await expect(filedRow).toContainText("· filed to Mainworks as GY-5436 · not in this project's backlog");
    await expect(filedRow.getByRole('link'), 'the filed key opens the item on Mainworks').toHaveAttribute('href', 'https://mainworks.example.com/#GY-5436');
    await rowReadsWhole(filedRow, width);
    // ... and the one Mainworks refused: its reason in one line, and no key.
    await expect(refusedRow).toContainText('The Lead stops dispatching after a restart');
    await expect(refusedRow).toContainText('· not filed: 403 Operator permission required');
    await expect(refusedRow.getByRole('link'), 'a refused filing shows no key').toHaveCount(0);
    await rowReadsWhole(refusedRow, width);
    // Open here: the one fault open on this install, the count the header shows, leading to its page.
    const here = open.getByRole('listitem');
    await expect(here).toHaveText('The remote refused the fetch of main: Repository not found. · Setup');
    await expect(here.getByRole('link')).toHaveAttribute('href', '#setup');
    await rowReadsWhole(here, width);
    // No line in the panel contradicts the count.
    await expect(panel).not.toContainText(/No faults|None filed|Faults not read/);
    // The open list stays on screen, above the page, and the page does not scroll sideways.
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(900);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width} px`).toBe(true);
    // The count closes its list.
    await count.click();
    await expect(panel).toBeHidden();
  });

  test(`e2e:pages-seeded-review — GY-5436: with faults open here and none filed, the list says none was filed to Mainworks above them and nothing says there are no faults at ${width} px`, async ({ page }) => {
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize({ width, height: 900 });
    const bar = ownerBar(), faults = twelveOpen();
    expect(faults, 'the seed grows to twelve faults open here, more than the list shows at once').toHaveLength(12);
    await openSignedIn(page, { board: true, hash: '#work', onRoute: bar.onRoute, status: () => ({ ...bar.status(), ...caretaker(faults, []) }) });
    await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
    const pill = page.locator('header.main-top-bar .caretaker-pill'), panel = pill.locator('.caretaker-faults-panel');
    const count = pill.locator('summary.caretaker-count');
    await expect(count, 'the header counts the faults open here').toHaveText(`Caretaker: ${faults.length} faults · 12 min ago`, { timeout: 15_000 });
    await count.click();
    // Both parts stand under their own headings: the filed part is empty and says so — none was filed to Mainworks — over the
    // open faults, which is a different thing, and no line says there are no faults.
    await expect(panel.getByRole('heading')).toHaveText([filedPart, 'Open here']);
    for (const heading of await panel.getByRole('heading').all()) await rowReadsWhole(heading, width);
    const none = panel.locator('.caretaker-panel-line');
    await expect(none).toHaveText('None filed to Mainworks in 24 h');
    await rowReadsWhole(none, width);
    await expect(panel.getByRole('list', { name: filedPart, exact: true })).toHaveCount(0);
    const open = panel.getByRole('list', { name: 'Caretaker faults', exact: true });
    await expect(open.getByRole('listitem')).toHaveCount(5);
    // None was filed, so every row and the expanding count the panel holds belong to 'Open here': twelve faults, five shown.
    await checkBuilderList(panel, 'li', faults.length);
    for (const row of await open.getByRole('listitem').all()) await rowReadsWhole(row, width);
    await expect(panel).not.toContainText(/No faults|Faults not read/);
    await expect(panel).toHaveText(new RegExp(`^${filedPart}\\s*None filed to Mainworks in 24 h\\s*Open here`));
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width} px`).toBe(true);
    await count.click();
    await expect(panel).toBeHidden();
  });
}

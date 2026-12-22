import { test, expect, type Page } from '@playwright/test';
import { NOW } from '../ui-board';
import { ownerBar, liveFigures } from '../status-pill';
import { openSignedIn } from '../signed-in';

// GY-5541 AC-1: at 1280 and 1440 px the top bar shows the whole repository name, 'cryptob1/mainworks', on every page,
// beside the live status pill with its real-sized figures; the name gives way only when the bar has no free space left,
// which a phone's 390 px checks: the bar keeps the name on one line and nothing overflows sideways.
const repository = 'cryptob1/mainworks';
const pages = ['#overview', '#work', '#lead', '#goals', '#map', '#features', '#tests', '#releases', '#settings'];

async function nameShows(page: Page, where: string) {
  const name = page.locator('header.main-top-bar .repo-pill .project-name');
  await expect(name, `${where}: the top bar names the repository`).toHaveText(repository, { timeout: 15_000 });
  const fit = await name.evaluate(node => ({ scroll: node.scrollWidth, client: node.clientWidth }));
  expect(fit.scroll, `${where}: the repository name is not clipped`).toBeLessThanOrEqual(fit.client);
}

for (const width of [1280, 1440]) {
  test(`e2e:pages-seeded-review — the top bar shows the whole repository name on every page at ${width} px`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize({ width, height: 900 });
    // The owner's install: its live commit beside the name and an Open app link, over the seed's own day.
    await openSignedIn(page, { board: true, hash: '#overview', status: { ...ownerBar().status(), repository } });
    await expect(page.locator('header.main-top-bar .repo-pill .repo-sha')).toHaveText('3f9c2a1b', { timeout: 15_000 });
    for (const hash of pages) {
      await page.evaluate(next => { location.hash = next; }, hash);
      await nameShows(page, `${hash} at ${width} px`);
    }
  });
}

// A busier day than the bar holds at 1280 px (137 merged, 12 faults on the Lead's status pill): the name trims only
// because the bar has no free space left — its items fill its width — and the bar keeps one row with no overflow.
test('e2e:pages-seeded-review — the repository name trims only when the top bar is full at 1280 px', async ({ page }) => {
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await page.setViewportSize({ width: 1280, height: 900 });
  const bar = ownerBar();
  await openSignedIn(page, { board: true, hash: '#lead', onRoute: bar.onRoute, status: () => ({ ...bar.status(), repository }) });
  await liveFigures(page, 'lead');
  await expect(page.locator('header.main-top-bar .repo-pill .project-name')).toHaveText(repository);
  const fill = await page.locator('header.main-top-bar').evaluate(node => {
    const style = getComputedStyle(node), name = node.querySelector('.repo-pill .project-name')!;
    const used = [...node.children].filter(child => child.getBoundingClientRect().width > 0).reduce((sum, child, n) => sum + child.getBoundingClientRect().width + (n ? parseFloat(style.columnGap) : 0), 0);
    return { clipped: name.scrollWidth > name.clientWidth, free: node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - used, scroll: node.scrollWidth, client: node.clientWidth, height: node.getBoundingClientRect().height };
  });
  if (fill.clipped) expect(fill.free, 'the name trims only when the bar has no free space left').toBeLessThanOrEqual(1);
  expect(fill.scroll, 'the top bar does not overflow sideways at 1280 px').toBeLessThanOrEqual(fill.client);
  expect(fill.height, 'the top bar stays one row at 1280 px').toBeLessThanOrEqual(56);
});

test('e2e:pages-seeded-review — at 390 px the top bar keeps the repository name on one line with no sideways overflow', async ({ page }) => {
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await page.setViewportSize({ width: 390, height: 844 });
  const bar = ownerBar();
  await openSignedIn(page, { board: true, hash: '#lead', onRoute: bar.onRoute, status: () => ({ ...bar.status(), repository }) });
  await liveFigures(page, 'lead');
  const name = page.locator('header.main-top-bar .repo-pill .project-name');
  await expect(name).toHaveText(repository);
  const line = await name.evaluate(node => ({ height: node.getBoundingClientRect().height, line: parseFloat(getComputedStyle(node).lineHeight) || 20 }));
  expect(line.height, 'the repository name stays one line at 390 px').toBeLessThanOrEqual(line.line + 1);
  const header = await page.locator('header.main-top-bar').evaluate(node => ({ scroll: node.scrollWidth, client: node.clientWidth }));
  expect(header.scroll, 'the top bar does not overflow sideways at 390 px').toBeLessThanOrEqual(header.client);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'the page does not scroll sideways at 390 px').toBeLessThanOrEqual(0);
});

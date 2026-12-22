import { test, expect, type Page } from '@playwright/test';
import { NOW } from '../ui-board';
import { openSignedIn } from '../signed-in';
import { serveXterm } from '../xterm';

// GY-5363: the dashboard reads plainly. No boot screen, rain, grain or flicker-in plays and the Lead's terminal carries
// no scanlines, while Night Yard keeps its colours; a disabled button shows not-allowed and only a busy one shows the
// wait cursor; a failure reads red (--danger), apart from the amber (--warn) of a held item; headings are IBM Plex Sans.
// It asks for motion, so a gimmick that still ran would show.
test.use({ reducedMotion: 'no-preference' });

const live = { timeout: 15_000 };
const noSideScroll = async (page: Page, where: string) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${where} never scrolls sideways`).toBeLessThanOrEqual(0);
/** The layers the rain and grain painted behind the page: html::after, body::after and body::before. */
const atmosphere = (page: Page) => page.evaluate(() => [getComputedStyle(document.documentElement, '::after').backgroundImage,
  getComputedStyle(document.body, '::after').backgroundImage, getComputedStyle(document.body, '::before').backgroundImage]);
const rgb = (colour: string) => (/(\d+)[, ]+(\d+)[, ]+(\d+)/.exec(colour) ?? []).slice(1, 4).map(Number);
const token = (page: Page, name: string) => page.evaluate(n => { const probe = document.createElement('i'); probe.style.color = `var(${n})`; document.body.append(probe);
  const colour = getComputedStyle(probe).color; probe.remove(); return colour; }, name);

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5363: Night Yard plays no boot, rain, grain, flicker or terminal scanlines, and headings are IBM Plex Sans at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await serveXterm(page);
    await page.setViewportSize(viewport);
    await openSignedIn(page, { board: true, hash: '#work' });
    await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible(live);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'night');
    await expect(page.locator('[data-boot], .boot'), 'no boot veil').toHaveCount(0);
    expect(await atmosphere(page), 'no rain or grain behind the page').toEqual(['none', 'none', 'none']);
    const h1 = page.getByRole('heading', { level: 1 }).first();
    expect(await h1.evaluate(el => getComputedStyle(el).animationName), 'the heading arrives without a flicker').toBe('none');
    expect(await h1.evaluate(el => getComputedStyle(el).fontFamily), 'the heading is IBM Plex Sans').toMatch(/^"?IBM Plex Sans"?,/);
    for (const row of await page.locator('.task-row:not(.trial)').all())
      expect(await row.evaluate(el => getComputedStyle(el).animationName), 'a row neither flickers in nor glitches').toBe('none');
    await noSideScroll(page, `Work at ${viewport.width}`);
    await page.goto('/#lead');
    const host = page.locator('.terminal-host').first();
    await expect(host).toBeAttached(live);
    for (const pseudo of ['::after', '::before'])
      expect(await host.evaluate((el, ps) => getComputedStyle(el, ps).backgroundImage, pseudo), `the terminal carries no scanline ${pseudo}`).toBe('none');
    await noSideScroll(page, `Lead at ${viewport.width}`);
  });

  test(`e2e:pages-seeded-review — GY-5363: a disabled button that is not busy shows not-allowed at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.setViewportSize(viewport);
    // A coordinator may not delegate a milestone: the top bar's button stands disabled, not busy.
    await openSignedIn(page, { board: true, hash: '#work', status: { actor: { id: 'fixture', role: 'coordinator', sessionKind: 'human' } } });
    await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible(live);
    const delegate = page.getByRole('button', { name: 'Delegate milestone' });
    await expect(delegate).toBeDisabled(live);
    expect(await delegate.evaluate(el => getComputedStyle(el).cursor), 'a disabled button shows not-allowed').toBe('not-allowed');
    await noSideScroll(page, `Work at ${viewport.width}`);
  });

  test(`e2e:pages-seeded-review — GY-5363: creating a work item shows the wait cursor only while it is busy at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.setViewportSize(viewport);
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    // The create request waits at a gate, so the button stays busy until the test lets it fail.
    await openSignedIn(page, { board: true, hash: '#work', onRoute: async (route, path, _url, fallback) => {
      if (path === 'work' && route.request().method() === 'POST') { await held; return route.fulfill({ status: 500, json: { error: 'The control plane refused the item.' } }); }
      return fallback();
    } });
    await page.getByRole('button', { name: '＋ New work item' }).click();
    const form = page.getByRole('dialog', { name: 'New work item' });
    await form.getByLabel('Title', { exact: true }).fill('Make exports easier to find');
    await form.getByLabel('Why it helps users').fill('Owners find exports where they look.');
    await form.getByLabel('Why it is the simplest thing that works').fill('One link on the page they already use.');
    await form.getByRole('button', { name: 'Create work item', exact: true }).click();
    const busy = form.getByRole('button', { name: 'Creating…' });
    await expect(busy).toBeDisabled(live);
    await expect(busy).toHaveAttribute('aria-busy', 'true');
    expect(await busy.evaluate(el => getComputedStyle(el).cursor), 'a busy button shows the wait cursor').toBe('wait');
    // The request fails: the button is free again, with the pointer, and the failure is said.
    release();
    const create = form.getByRole('button', { name: 'Create work item', exact: true });
    await expect(create).toBeEnabled(live);
    await expect(form.getByRole('alert')).toBeVisible();
    expect(await create.evaluate(el => getComputedStyle(el).cursor)).toBe('pointer');
  });

  test(`e2e:pages-seeded-review — GY-5363: a failed test reads red, apart from the amber of a held item, at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.setViewportSize(viewport);
    await openSignedIn(page, { board: true, hash: '#tests' });
    await page.locator('summary').filter({ hasText: 'Latest test runs' }).click(live);
    await page.getByRole('button', { name: 'By item and criterion' }).click();
    const failed = page.locator('.result-fail').first();
    await expect(failed, 'the seeded Tests page shows a failed result').toBeAttached(live);
    for (const theme of ['night', 'daylight']) {
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      const [danger, warn, held] = await Promise.all([token(page, '--danger'), token(page, '--warn'), token(page, '--blocked')]);
      expect(danger, `${theme}: --danger is its own colour, not --warn`).not.toBe(warn);
      expect(held, `${theme}: a held item stays amber`).toBe(warn);
      const [r, g, b] = rgb(danger);
      expect(r, `${theme}: --danger (${danger}) is red`).toBeGreaterThan(g * 1.6);
      expect(r, `${theme}: --danger (${danger}) is red`).toBeGreaterThan(b * 1.6);
      expect(await failed.evaluate(el => getComputedStyle(el).color), `${theme}: a failed result reads --danger`).toBe(danger);
    }
    await noSideScroll(page, `Tests at ${viewport.width}`);
  });
}

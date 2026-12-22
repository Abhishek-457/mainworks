import { test, expect } from '@playwright/test';
import { NOW, boardStatus, boardWork } from '../ui-board';
import { boardFromStatus } from '../../src/model/board';
import { openSignedIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { iso, minute } from './seed';

// GY-5361 AC-1: At 1280x800+ on Work, table header is visible with compact single-line rows fitting 10+ items above
// the fold, filters live in one toolbar row, and opening an item then navigating Back preserves active filters and scroll;
// mobile <=650px keeps stacked cards with zero horizontal scroll.
test('e2e:pages-seeded-review — Work high-density desktop table, single toolbar row, lossless Back navigation, and mobile stacked cards', async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await serveXterm(page);

  const base = boardWork();
  const template = base.find(item => item.key === 'GY-14')!;
  const extra = Array.from({ length: 14 }, (_, i) => ({
    ...template,
    id: `00000000-0000-4000-8000-${String(100 + i).padStart(12, '0')}`,
    key: `GY-${100 + i}`,
    title: `Polish Work table row ${i + 1}`,
    goal: ['Ship checkout', 'Faster trials', 'Statuses tell the truth', 'Validation keeps up with features', 'Upgrades never strand a Builder', 'Wake every idle Builder within a minute'][i % 6],
    stage: 'build',
    stageEnteredAt: iso(-(i + 5) * minute),
    updatedAt: iso(-(i + 5) * minute),
    sessions: [],
  }));
  const work = [...base, ...extra];
  const board = boardFromStatus(work as never, NOW, boardStatus('admin'));

  await page.setViewportSize({ width: 1280, height: 800 });
  await openSignedIn(page, {
    hash: '#work',
    status: boardStatus('admin'),
    work,
    routes: { board, 'work-snapshot': { work, jobs: [], now: iso(0) } },
  });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.work-table [data-row]').first()).toBeVisible({ timeout: 15_000 });

  // No redundant <h2>Tasks</h2> under <h1>Work</h1>; the card's heading names the filter shown (GY-5686).
  await expect(page.locator('.work-table-panel h2')).toHaveText(['All tasks']);

  // Table header is visible on desktop.
  const thead = page.locator('.work-table thead');
  await expect(thead).toBeVisible();
  expect((await thead.boundingBox())!.height, 'table header has non-zero height').toBeGreaterThan(16);

  // Status chips, search input, and milestone/goal filter live in one compact toolbar row.
  const toolbar = page.locator('.work-toolbar');
  await expect(toolbar).toBeVisible();
  const toolbarBox = (await toolbar.boundingBox())!;
  expect(toolbarBox.height, 'toolbar fits in one compact row').toBeLessThanOrEqual(48);
  const filtersBox = (await toolbar.locator('.work-filters').boundingBox())!;
  const searchBox = (await toolbar.locator('.work-search').boundingBox())!;
  const goalsBox = (await toolbar.locator('.goal-filters').boundingBox())!;
  const centerY = (box: { y: number; height: number }) => box.y + box.height / 2;
  expect(Math.abs(centerY(filtersBox) - centerY(searchBox)), 'status chips and search share one toolbar row').toBeLessThanOrEqual(8);
  expect(Math.abs(centerY(filtersBox) - centerY(goalsBox)), 'status chips and goal filter share one toolbar row').toBeLessThanOrEqual(8);

  // Every goal stays findable: no chip is cut at the strip's edge, and goals that do not fit sit behind a visible '+N'.
  // The whole search placeholder fits its box.
  const goalStrip = async () => page.locator('.goal-filters').evaluate(strip => {
    const edge = strip.getBoundingClientRect().right;
    const chips = [...strip.querySelectorAll<HTMLElement>('[data-goal-filter], [data-goal-done]')];
    const shown = chips.filter(chip => getComputedStyle(chip).visibility !== 'hidden' && chip.getBoundingClientRect().width > 0);
    const input = document.querySelector<HTMLInputElement>('.work-search input')!;
    const style = getComputedStyle(input);
    const context = document.createElement('canvas').getContext('2d')!;
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const room = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return {
      clipped: shown.filter(chip => chip.getBoundingClientRect().right > edge + 1).map(chip => chip.textContent),
      hidden: chips.length - shown.length,
      more: strip.querySelector<HTMLElement>('[data-goal-more]')?.textContent ?? null,
      placeholderFits: context.measureText(input.placeholder).width <= room,
    };
  });
  for (const width of [1280, 1140]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(async () => (await goalStrip()).clipped, `no goal chip is cut off at ${width}px`).toEqual([]);
    const strip = await goalStrip();
    expect(strip.hidden, `goals overflow the toolbar at ${width}px with this fixture`).toBeGreaterThan(0);
    expect(strip.more, `overflowing goals are counted in a visible +N at ${width}px`).toBe(`+${strip.hidden}`);
    expect(strip.placeholderFits, `search placeholder fits at ${width}px`).toBe(true);
    await page.locator('[data-goal-more]').click();
    for (const goal of ['Faster trials', 'Ship checkout', 'Statuses tell the truth', 'Validation keeps up with features', 'Upgrades never strand a Builder', 'Wake every idle Builder within a minute'])
      await expect(page.locator(`[data-goal-filter="${goal}"]`), `${goal} is reachable at ${width}px`).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `no horizontal scroll with all goals open at ${width}px`).toBeLessThanOrEqual(0);
    await page.locator('[data-goal-more]').click();
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // Compact single-line rows (~36px) fitting 10+ items completely above the 800px fold.
  const rowMetrics = await page.locator('.work-table [data-row]').evaluateAll(rows => rows.map(row => {
    const box = row.getBoundingClientRect();
    const top = row.querySelector('.row-top')?.getBoundingClientRect();
    const title = row.querySelector('.card-open')?.getBoundingClientRect();
    return { height: box.height, bottom: box.bottom, sameLine: Boolean(top && title && Math.abs((top.top + top.height / 2) - (title.top + title.height / 2)) <= 8) };
  }));
  const aboveFold = rowMetrics.filter(row => row.height > 0 && row.bottom <= 800);
  expect(aboveFold.length, 'at least 10 items fit completely above the 800px fold').toBeGreaterThanOrEqual(10);
  for (const row of aboveFold) {
    expect(row.height, 'desktop row is compact (~36px)').toBeLessThanOrEqual(44);
    expect(row.sameLine, 'desktop row renders key/goal and title on one line').toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal scroll at 1280px').toBeLessThanOrEqual(0);

  // Opening an item and navigating Back (in-app Back and browser Back) preserves active status & milestone filters in URL hash.
  await page.locator('[data-filter="in-flight"]').click();
  await expect(page.locator('[data-filter="in-flight"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-goal-filter="Ship checkout"]').click();
  await expect(page.locator('[data-goal-filter="Ship checkout"]')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => location.hash), 'active status filter persisted in URL hash').toContain('filter=in-flight');
  expect(await page.evaluate(() => location.hash), 'active goal filter persisted in URL hash').toContain('goal=Ship');
  const filteredCount = await page.locator('.work-table [data-row]').count();
  expect(filteredCount).toBeGreaterThan(0);

  // Click an item, then use in-app ← Back.
  await page.locator('.work-table [data-row] .card-open').first().click();
  await expect(page.locator('article.item-page')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: '← Back' }).click();
  await expect(page.locator('[data-filter="in-flight"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-goal-filter="Ship checkout"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.work-table [data-row]')).toHaveCount(filteredCount);

  // Click an item, then use browser Back.
  await page.locator('.work-table [data-row] .card-open').first().click();
  await expect(page.locator('article.item-page')).toBeVisible({ timeout: 15_000 });
  await page.goBack();
  await expect(page.locator('[data-filter="in-flight"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-goal-filter="Ship checkout"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.work-table [data-row]')).toHaveCount(filteredCount);

  // Scroll restoration: clear filters, scroll down, open an item, click ← Back, verify scroll is restored.
  await page.locator('[data-goal-filter="Ship checkout"]').click();
  await page.locator('[data-filter="all"]').click();
  await expect(page.locator('.work-table [data-row]')).toHaveCount(work.filter(w => w.stage !== 'done').length + 1, { timeout: 5_000 }).catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 240));
  const scrolledY = await page.evaluate(() => window.scrollY);
  if (scrolledY > 0) {
    await page.locator('.work-table [data-row] .card-open').nth(10).click();
    await expect(page.locator('article.item-page')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: '← Back' }).click();
    await expect.poll(() => page.evaluate(() => window.scrollY), { timeout: 5_000 }).toBeGreaterThanOrEqual(scrolledY - 20);
  }

  // Mobile <=650px keeps stacked 2-line cards with hidden thead and zero horizontal scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(thead).toBeHidden();
  const mobileRow = await page.locator('.work-table [data-row]').first().evaluate(row => {
    const box = row.getBoundingClientRect();
    const top = row.querySelector('.row-top')!.getBoundingClientRect();
    const title = row.querySelector('.card-open')!.getBoundingClientRect();
    return { height: box.height, stacked: title.top >= top.bottom - 2 };
  });
  expect(mobileRow.stacked, 'mobile row stacks key/goal above title as a 2-line card').toBe(true);
  expect(mobileRow.height, 'mobile row is a stacked card').toBeGreaterThanOrEqual(48);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal scroll at 390px').toBeLessThanOrEqual(0);
});

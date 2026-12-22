import { expect, type Locator, type Page, type Route } from '@playwright/test';
import { dashboardCounts } from '../src/model/dashboard-snapshot';
import { NOW, boardApi } from './ui-board';

// GY-5369: the top bar as the owner's install fills it — a full repository name with its live commit, Open app, and a
// status pill with real-sized figures (137 merged today, 12 checks running, three caretaker faults checked 12 min ago)
// that arrive by the live poll after the first read showed smaller ones — reads whole at 1280 px.
// GY-5376: the same figures on a phone (390 px), where the pill keeps one compact line and still reads its whole
// fault status with the age's 'ago'; GY-5437: and its 'Caretaker:' label.
const iso = (offset: number) => new Date(NOW + offset).toISOString();

/** Seeds the owner's top bar over `snapshot` (the seeded board by default); spread `status()` into the fixture's status and pass `onRoute` to it. */
export function ownerBar(snapshot: () => { work: any[] } = () => boardApi('work-snapshot') as { work: any[] }) {
  let reads = 0;
  const live = () => reads > 1;
  return {
    status: () => ({
      repository: 'northwind-retail/storefront', production: { observedAt: iso(-60_000), serving: '3f9c2a1be07d4c55a1f0e2b6c9d84a7e5b1c3d20' },
      app: { url: 'https://shop.example.com', machine: 'web-1', commit: '3f9c2a1be07d4c55a1f0e2b6c9d84a7e5b1c3d20', deployedAt: iso(-20 * 60_000) },
      // The live poll also takes the Caretaker from three faults to twelve, so the pill grows a digit mid-view.
      caretaker: { checkedAt: iso(-12 * 60_000), faults: [
        { view: 'setup', summary: 'The remote refused the fetch of main: Repository not found.' },
        { view: 'setup', summary: 'Cycle step dispatch failed the same way ten cycles running.' },
        { view: 'agents', summary: 'The worker pool cannot grow: every account is held.' },
      ].concat(live() ? Array.from({ length: 9 }, (_, n) => ({ view: 'lead', summary: `Job ${n + 1} starved for an hour.` })) : []) },
      checksRunning: live() ? 12 : 1,
    }),
    onRoute: (route: Route, path: string, url: URL, fallback: () => Promise<void>) => {
      if (path !== 'work-snapshot' || url.searchParams.has('view')) return fallback();
      reads++;
      const json = snapshot();
      return route.fulfill({ json: { ...json, counts: { ...dashboardCounts(json.work, NOW, new Date(NOW).setHours(0, 0, 0, 0)), mergedToday: live() ? 137 : 9 } } });
    },
  };
}

/** The owner's figures once the live poll has grown them: today's merges in the strip, and the Caretaker at twelve faults. */
export async function liveFigures(page: Page, id: string) {
  const pill = page.locator('header.main-top-bar .caretaker-pill');
  // Work leaves today's merges to its Shipped today chip (GY-3987), and Home shows no activity strip.
  if (id !== 'home') await expect(pill.locator('.activity-strip'), `${id}: the live figures reach the pill`).toHaveAttribute('data-shipped-tonight', '137', { timeout: 15_000 });
  if (id !== 'home' && id !== 'work') await expect(pill.locator('.activity-strip')).toContainText('12 checks · 137 merged');
  await expect(pill.locator('.caretaker-count'), `${id}: the live fault count reaches the pill`).toContainText('12 faults', { timeout: 15_000 });
}

/**
 * The status pill's text is whole and on one compact line at `width` px: fails on any clipped height or width, a word folded
 * away, or a box taller than its line, and when it overlaps or pushes off screen another top-bar control. At 390 px (GY-5376)
 * the fault status reads 'Caretaker: N faults · M min ago' (GY-5437) beside the whole goal-velocity line, both figures included (GY-5426).
 */
export async function pillFits(page: Page, id: string, width: number) {
  const bar = page.locator('header.main-top-bar'), pill = bar.locator('.caretaker-pill'), count = pill.locator('.caretaker-count');
  if (width === 390) {
    await expect(count, `${id}: the fault status ends with its age's 'ago' at 390 px`).toHaveText(/min ago$/);
    // GY-5437: the phone's pill reads 'Caretaker: N faults' — the label is on the line, not left only for readers.
    await expect(pill, `${id}: the status pill names the Caretaker at 390 px`).toContainText('Caretaker:');
    const label = (await count.locator('.caretaker-label').boundingBox())!;
    expect(label.width, `${id}: the 'Caretaker:' label shows on the pill's line at 390 px`).toBeGreaterThan(30);
  }
  // GY-5426: the pill leads with goal velocity; agents, checks and today's merges sit in its closed fold.
  await expect(pill.locator('.goal-pace-line'), `${id}: the status pill leads with goal velocity at ${width} px`).toHaveText(/^(Milestones \d+\/day|No milestone merges yet|Milestone merges unavailable)/);
  // The pill itself is listed explicitly alongside its count and (whole) goal-velocity line, so its own scrollWidth is always checked.
  for (const part of [pill, count, ...await pill.locator('.goal-pace-line').all()]) {
    const fit = await part.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = node.getBoundingClientRect(), style = getComputedStyle(node);
      const inner = box.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth);
      return { name: node.className, scroll: node.scrollWidth, client: node.clientWidth, scrollH: node.scrollHeight, clientH: node.clientHeight, text: range.getBoundingClientRect().width, inner };
    });
    expect(fit.scroll, `${id}: the status pill's ${fit.name} shows its whole text at ${width} px`).toBeLessThanOrEqual(fit.client);
    expect(fit.scrollH, `${id}: the status pill's ${fit.name} shows its whole height at ${width} px`).toBeLessThanOrEqual(fit.clientH);
    // The pill's own range spans its closed fault list and fold; its goal-velocity line and count hold all its text. A word folded away
    // (' ago' on a phone) or a subpixel share of a shrink still lays out past its box, so the range names it where
    // the rounded scrollWidth would not.
    if (part !== pill) expect(fit.text, `${id}: the status pill's ${fit.name} text fits its box to the subpixel at ${width} px`).toBeLessThanOrEqual(fit.inner + 0.01);
  }
  // A min-height or padding around one line of text reads as a double-height pill: the content box is the line itself.
  const shape = await pill.evaluate(node => { const style = getComputedStyle(node); return { inner: node.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom), line: parseFloat(style.lineHeight) }; });
  expect(shape.inner, `${id}: the status pill is one line of its text tall at ${width} px`).toBeLessThanOrEqual(shape.line + 1);
  const box = (await pill.boundingBox())!;
  expect(box.height, `${id}: the status pill is one row at ${width} px`).toBeLessThan(40);
  for (const control of await bar.locator(':scope > *:not(.caretaker-pill)').all()) {
    if (!await control.isVisible()) continue;
    const other = (await control.boundingBox())!, name = await control.evaluate(node => node.className);
    // A phone's bar wraps, so a control may sit above or below the pill as well as beside it.
    const apart = other.x >= box.x + box.width || other.x + other.width <= box.x || other.y >= box.y + box.height || other.y + other.height <= box.y;
    expect(apart, `${id}: the status pill overlaps ${name} at ${width} px`).toBe(true);
    expect(other.x + other.width, `${id}: ${name} stays on screen at ${width} px`).toBeLessThanOrEqual(width);
  }
}

/**
 * Fails when the status pill truncates its text, wraps, or overlaps or pushes off screen another top-bar control, at `width` px.
 * GY-5426: at 390 px 'Caretaker: 12 faults · 12 min ago' and goal velocity with the share of fixes both read whole on the row.
 */
export async function pillWhole(page: Page, id: string, width = 1280) {
  await liveFigures(page, id);
  await pillFits(page, id, width);
}

/**
 * GY-5436: a row of the pill's opened list reads whole at `width` px: scrolled into view, on screen, nothing of it cut
 * off, and every word painted inside it.
 */
export async function rowReadsWhole(row: Locator, width: number) {
  await row.scrollIntoViewIfNeeded();
  const label = ((await row.textContent()) ?? '').slice(0, 50);
  const read = await row.evaluate(node => {
    const box = node.getBoundingClientRect(), walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT), outside: string[] = [];
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (!text.textContent!.trim()) continue;
      const range = document.createRange(); range.selectNodeContents(text);
      for (const rect of range.getClientRects()) if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5 || rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5) outside.push(text.textContent!.trim());
    }
    return { x: box.x, right: box.right, scroll: [node.scrollWidth, node.scrollHeight], client: [node.clientWidth, node.clientHeight], outside };
  });
  expect(read.scroll[0], `"${label}" is not cut off sideways`).toBeLessThanOrEqual(read.client[0]);
  expect(read.scroll[1], `"${label}" is not cut off at its end`).toBeLessThanOrEqual(read.client[1]);
  expect(read.outside, `"${label}" paints every word inside the row`).toEqual([]);
  expect(read.x, `"${label}" starts on screen`).toBeGreaterThanOrEqual(0);
  expect(read.right, `"${label}" ends on screen`).toBeLessThanOrEqual(width);
  await expect(row, `"${label}" is in view`).toBeInViewport({ ratio: 1 });
}

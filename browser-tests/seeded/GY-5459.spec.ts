import { test, expect, type Page } from '@playwright/test';
import { boardFromStatus } from '../../src/model/board';
import { NOW, boardApi, boardWork, realDeliveredWork } from '../ui-board';
import { ownerBar } from '../status-pill';
import { openSignedIn } from '../signed-in';
import { delivery, iso, minute, open } from './seed';

// GY-5459 AC-1 / AC-3: a submitted item held out of the merge queue because the item it depends on was reverted.
// The goal review of "Red main never blocks Builders" found no page showing it: the owner saw an approved change
// sitting at Merge with nothing to do. Here the seed holds one such item beside the same head with no dependency:
// its Work row and its page say it is Held and why, in one sentence with the reverted item linked, the row beside
// it shows nothing extra, and at 1280 and 390 px the sentence reads whole, inside the screen, with no sideways scroll
// and no internal word.
const internal = /\b(?:trial|epoch|lease)s?\b/i;
const sentence = 'Held: GY-601 was reverted; merges after GY-601 lands again';
const sha = (seed: string) => seed.repeat(40).slice(0, 40);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const mergeSha = sha('c');

/** The delivery a revert took back off main, as the control plane holds it after the batch gate's revert: done, with the revert on its ledger. */
const reverted = {
  ...realDeliveredWork()[0], id: id(601), key: 'GY-601', title: 'Map the checkout route', stageEnteredAt: iso(-3 * 60 * minute), updatedAt: iso(-2 * 60 * minute),
  delivery: { mergeSha, mergedAt: iso(-3 * 60 * minute), authorizationRevision: 1 },
  mergeLedger: { key: 'GY-601', state: 'reconciled', head: sha('a'), baseTip: sha('b'), mergeSha, risk: 'normal', intentAt: iso(-3 * 60 * minute), pushedAt: iso(-3 * 60 * minute), observedTip: mergeSha, refusal: null, events: 3,
    serveReverts: [{ serve: sha('d'), mergeSha, at: iso(-2 * 60 * minute), outcome: 'reverted', revertSha: sha('e'), reason: 'e2e:checkout-pays failed on main', reland: null, failingCase: 'checkout-pays', failingStep: null, failingReason: null }] },
};
/** A head the control plane observed and approved that depends on it: owed a merge, and kept out of the queue until GY-601 lands again. */
const approved = boardWork().find(item => item.key === 'GY-21');
const held = { ...approved, id: id(602), key: 'GY-602', title: 'Show the delivery date on each order', dependencies: [reverted.id], observation: { ...approved.observation, source: 'control-plane' } };
const seeded = [...boardWork(), reverted, held];

/** The sentence reads plainly: whole (nothing clipped), inside the screen, and the page scrolls no sideways. */
async function readsPlainly(page: Page, reason: ReturnType<Page['locator']>, width: number, where: string) {
  await expect(reason).toHaveText(sentence, { timeout: 15_000 });
  await expect(reason.getByRole('link'), `${where}: the reverted item is linked once`).toHaveCount(1);
  await expect(reason.getByRole('link'), `${where}: the link is the reverted item`).toHaveAttribute('href', '#GY-601');
  const box = (await reason.boundingBox())!;
  expect(box.x, `${where}: the sentence starts on screen`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${where}: the sentence ends on screen`).toBeLessThanOrEqual(width);
  expect(await reason.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1), `${where}: the sentence is whole, nothing clipped`).toBe(true);
  const lines = await reason.evaluate(node => { const range = document.createRange(); range.selectNodeContents(node); return [...range.getClientRects()].map(rect => rect.width); });
  expect(lines.length, `${where}: the sentence is laid out`).toBeGreaterThan(0);
  expect(lines.every(width => width > 0), `${where}: every line of the sentence has width`).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${where}: no sideways scroll`).toBeLessThanOrEqual(0);
  for (const line of (await page.locator('main').innerText()).split('\n')) expect(line, `${where}: names no internal word`).not.toMatch(internal);
}

for (const { width, height } of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5459: an item held behind a reverted dependency reads why on its Work row and its page at ${width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize({ width, height });
    const bar = ownerBar(() => ({ ...boardApi('work-snapshot'), work: seeded }));
    const status = () => ({ ...bar.status(), project: { delivery } });
    await openSignedIn(page, { board: true, hash: '#work', status,
      onRoute: (route, path, url, fallback) => path === 'board' ? route.fulfill({ json: boardFromStatus(seeded as never[], NOW, status() as never) }) : bar.onRoute(route, path, url, fallback) });
    await open(page, 'work');

    // Its Work row says it is held and why, once; the same head with no dependency shows nothing extra.
    const row = page.locator('[data-row="GY-602"]');
    await expect(row).toBeVisible({ timeout: 15_000 });
    await readsPlainly(page, row.locator('[data-col="state"]'), width, 'the Work row');
    await expect(page.locator('[data-col="state"]', { hasText: 'Held: GY-601 was reverted' }), 'only the held row carries the sentence').toHaveCount(1);
    const plain = page.locator('[data-row="GY-21"] [data-col="state"]');
    await expect(plain, 'the same head with no dependency keeps its plain state').not.toContainText('Held');

    // Its page says the same, with the same link, and sends the owner on to the reverted item.
    await row.locator('a.card-open').click();
    const task = page.locator('article.item-page');
    await expect(task.locator('h1')).toHaveText('Show the delivery date on each order');
    await expect(task.locator('[data-task-state] .badge')).toHaveText('Held');
    await expect(task.locator('[data-task-state]'), 'the header states Held once, with no step beside it').not.toContainText('Merging');
    await readsPlainly(page, task.locator('[data-stuck-why]'), width, 'the item page');
    await expect(task.locator('[data-stuck-next]')).toHaveText('Next: Nobody yet');
    await expect(task.locator('[data-hold-reason]'), 'the page says it once').toHaveCount(1);
    await task.locator('[data-stuck-why]').getByRole('link').click();
    await expect(page.locator('article.item-page h1'), 'the link opens the reverted item').toHaveText('Map the checkout route', { timeout: 15_000 });
  });
}

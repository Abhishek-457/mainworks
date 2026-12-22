import { test, expect, type Page } from '@playwright/test';
import { NOW, boardWork } from '../ui-board';
import { openSignedIn } from '../signed-in';
import { ownerBar } from '../status-pill';
import { serveXterm } from '../xterm';
import { iso, minute, operatorLine, itemId, seededPlanReview } from './seed';

// GY-5478: the QA walk (scripts/goal-review-pages.mjs --explore) opens every disclosure on the live dashboard's Lead page and its
// judge reads what is left. At 390 px it saw 'Latest update' list operator lines with raw paste markers, ending in a sliced word,
// rather than the Lead's latest decision or plan review: the lines were stored as rows recorded before GY-3602 hold them, and the plan
// review was newer than the Lead's last decision, so the feed opened on the chat. Now the feed's first entry is the Lead's latest
// decision, its words in view, at open and under each of the walk's clicks, and no marker shows on either tab.
const words = ['Ship the checkout goal first, then the reports', 'Why is the release check still red?', operatorLine];
/** `/api/typed-input` answers newest first; each line is stored as rows recorded before GY-3602 hold it. */
const stored = words.map((line, n) => ({ who: 'operator', at: iso((n - words.length) * 10 * minute - 2 * minute), text: `[200~${line}[201~` })).reverse();
const olderDecision = { seq: '41', work_id: itemId('Move sessions to Postgres'), actor: 'lead', kind: 'hold', created_at: iso(-90 * minute), details: { reason: 'needs a second Postgres instance' } };

/**
 * What the judge reads: the page's text, and the feed entries the screenshot shows, first to last. `reads`: the first entry's own
 * words (a card's decision or filing, a message's text) end inside the feed, so what shows first is never a slice of an entry.
 * `whole`: that entry ends inside the feed too, buttons included.
 */
const judge = (page: Page) => page.evaluate(() => {
  const feed = document.querySelector('.lead-feed')!.getBoundingClientRect();
  const shown = [...document.querySelectorAll('.lead-feed > .lead-entry')].filter(entry => { const box = entry.getBoundingClientRect(); return box.bottom > feed.top + 1 && box.top < feed.bottom - 1; });
  const first = shown[0], words = first?.querySelector('.lead-what, .lead-message p');
  return { markers: /\[(?:200|201)~/.test(document.body.innerText), first: first?.getAttribute('data-kind') ?? '',
    reads: (words?.getBoundingClientRect().bottom ?? Infinity) <= feed.bottom + 1, whole: (first?.getBoundingClientRect().bottom ?? Infinity) <= feed.bottom + 1 };
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 1024, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5478: at ${viewport.width} px and under the QA walk's own clicks the Lead page shows its latest decision first, and no paste marker`, async ({ page }) => {
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await serveXterm(page);
    await page.setViewportSize(viewport);
    // A full page, as the live one is: twelve lines not moving and four held under the composer, and a plan review newer than the Lead's last decision.
    const board = boardWork() as { key: string; title: string; stage: string }[];
    const bar = ownerBar();
    await openSignedIn(page, { board: true, hash: '#lead', status: () => ({ ...bar.status(), setup: { lastReview: seededPlanReview } }),
      onRoute: (route, path, url, fallback) => path === 'events' && url.searchParams.has('kind') ? route.fulfill({ json: [olderDecision] }) : fallback(),
      routes: { 'typed-input': { typed: stored },
        'not-moving': { notMoving: board.slice(0, 12).map((item, n) => ({ key: item.key, title: item.title, stage: item.stage, ageMs: (n + 1) * 7 * minute, owner: 'nobody' })),
          held: board.slice(12, 16).map((item, n) => ({ key: item.key, title: item.title, stage: item.stage, ageMs: (n + 1) * 20 * minute, reason: 'waits for the owner' })) } } });
    await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.lead-feed > .lead-entry[data-kind="message"]'), 'the operator\'s stored lines reach the feed').toHaveCount(words.length, { timeout: 15_000 });
    const at = `${viewport.width} px`;
    // The feed's first entry is the Lead's latest decision, its words inside the feed; the chat may follow it, and no paste marker shows.
    // The whole card fits the feed at every width, a phone's included, now the Lead's own velocity line is gone (GY-5426).
    await expect.poll(() => judge(page), { message: `at ${at} Latest update shows the Lead's latest decision first, and no paste marker` }).toEqual({ markers: false, first: 'decision', reads: true, whole: true });
    // The plan review, newer than that decision, stays the one latest update under the heading; the operator's newest line follows the decision with its words.
    const latest = page.locator('[data-latest-update]');
    await expect(latest, `lead shows one latest update at ${at}`).toHaveCount(1);
    await expect(latest).toHaveAttribute('data-plan-review');
    const newest = page.locator('.lead-feed > .lead-entry').last();
    await expect(newest).toContainText(operatorLine);
    expect((await newest.boundingBox())!.y, `the newest line follows the Lead's decision at ${at}`).toBeGreaterThan((await page.locator('.lead-feed > .lead-entry[data-kind="decision"]').last().boundingBox())!.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `lead never scrolls sideways at ${at}`).toBeLessThanOrEqual(0);
    // The walk's exploration: every closed disclosure and toggle, in page order, the first twelve, each click given its 5 s.
    for (const toggle of (await page.locator('details:not([open]) > summary, [aria-expanded="false"], [aria-pressed="false"]').elementHandles()).slice(0, 12)) {
      if (!await toggle.isVisible().catch(() => false)) continue;
      await toggle.click({ timeout: 5_000 }).catch(() => {});
      if (!page.url().endsWith('#lead')) { await page.goto('/#lead'); break; }
      await page.waitForTimeout(500);
      const opened = (await toggle.innerText().catch(() => '')).trim().replace(/\s+/g, ' ').slice(0, 40);
      await expect.poll(() => judge(page), { message: `at ${at} after the walk opened "${opened}"`, timeout: 5_000 }).toEqual({ markers: false, first: 'decision', reads: true, whole: expect.any(Boolean) });
    }
    // History's own list of what was typed reads the same words, newest first.
    await page.reload();
    await page.getByRole('tab', { name: 'History' }).click();
    await page.getByText(/^Typed into the Lead \(\d+\)$/).click();
    await expect(page.locator('.typed-input code')).toHaveText([...words].reverse(), { timeout: 15_000 });
    await expect(page.locator('body'), `History shows no raw paste marker at ${at}`).not.toContainText(/\[(?:200|201)~/);
  });
}

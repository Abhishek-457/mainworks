import { test, expect, type Locator, type Page } from '@playwright/test';
import { openLivePlane, signIn } from './signed-in';
import { serveXterm } from './xterm';
import { encodeLoopLastReview, loopLastReviewHeader, loopPresenceHeader, loopSupervisionHeader } from '../src/model/loop-presence';
import { coordinationViewHeader } from '../src/server/work-view';

// GY-5640: the goal review saw the Lead page's Latest update cut its title mid-word ('...the whole produc' at 1280 px) and clip it
// after a few lines at 390 px. An update whose title is over 200 characters now shows its whole title and text, each word on one
// line, nothing hidden behind an ellipsis or a scroll box, at 1280 and 390 px.
const title = 'Milestone "Readable lead page" needs its plan reworked because the owner reads the newest update first and every word of it has to stay readable on a laptop and on a phone across the whole product surface';
const detail = 'split the long items, reorder them so the readable page ships first, and drop what no longer serves the whole product';
const cause = `${title}. Review the plan: ${detail}.`;

/** Where the element's text lays out: each word's line boxes, and whether any of it is hidden by its own box or an ancestor's. */
const layout = (element: Locator) => element.evaluate(node => {
  const words: { word: string; lines: number }[] = [];
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    for (const match of (text.textContent ?? '').matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(text, match.index!); range.setEnd(text, match.index! + match[0].length);
      words.push({ word: match[0], lines: new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size });
    }
  }
  const box = node.getBoundingClientRect();
  const hidden: string[] = [];
  for (let at: Element | null = node; at && at !== document.documentElement; at = at.parentElement) {
    const style = getComputedStyle(at);
    if (style.textOverflow === 'ellipsis' || style.webkitLineClamp !== 'none') hidden.push(`${at.className} clamps`);
    if (at.scrollWidth > at.clientWidth + 1 && style.overflowX !== 'visible') hidden.push(`${at.className} hides sideways`);
    const outer = at.getBoundingClientRect();
    if (at !== node && style.overflowY !== 'visible' && (box.top < outer.top - 1 || box.bottom > outer.bottom + 1)) hidden.push(`${at.className} cuts it off`);
  }
  if (node.scrollHeight > node.clientHeight + 1) hidden.push('its own box cuts it off');
  return { split: words.filter(word => word.lines > 1).map(word => word.word), hidden, right: box.right, bottom: box.bottom };
});
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('e2e:lead-latest-update-full-title — GY-5640: the Lead page\'s Latest update shows a 200-character title and its text whole at 1280 and 390 px', async ({ page, context }) => {
  test.setTimeout(180_000);
  expect(title.length).toBeGreaterThanOrEqual(200);
  const { url, close } = await openLivePlane(context, 'lead_latest_update_full_title', {
    principals: [
      { id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
      { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
    ],
  });
  try {
    // The loop records the plan review as it does in production: on its own poll of the work snapshot.
    const response = await fetch(`${url}/api/work-snapshot`, { headers: {
      Authorization: 'Bearer test-loop', [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '900', [loopSupervisionHeader]: 'autonomous',
      [loopLastReviewHeader]: encodeLoopLastReview({ at: new Date(Date.now() - 5 * 60_000).toISOString(), cause }),
    } });
    expect(response.status).toBe(200);
    await serveXterm(context);
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await signIn(page, '#lead', 'test-human-operator');
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      const at = `${viewport.width} px`;
      await page.setViewportSize(viewport);
      await page.reload();
      const latest = page.getByRole('region', { name: 'Conversation with the Lead' }).locator('[data-latest-update]');
      await expect(latest, `the plan review is the latest update at ${at}`).toHaveAttribute('data-plan-review', { timeout: 15_000 });
      const summary = latest.locator('summary');
      await expect(summary, `the whole title shows at ${at}`).toContainText(title);
      const shut = await layout(summary);
      expect(shut.split, `no word of the title breaks across lines at ${at}`).toEqual([]);
      expect(shut.hidden, `nothing hides the title at ${at}`).toEqual([]);
      expect(shut.right, `the title ends on screen at ${at}`).toBeLessThanOrEqual(viewport.width);
      await summary.click();
      const text = latest.locator('.lead-plan-review-cause');
      await expect(text, `the full text shows at ${at}`).toContainText(detail);
      const open = await layout(latest);
      expect(open.split, `no word of the text breaks across lines at ${at}`).toEqual([]);
      expect(open.hidden, `nothing hides the open update at ${at}`).toEqual([]);
      expect(open.bottom, `the open update ends on screen at ${at}`).toBeLessThanOrEqual(viewport.height);
      expect(await sideways(page), `the Lead page never scrolls sideways at ${at}`).toBeLessThanOrEqual(0);
    }
  } finally {
    await page.close();
    await close();
  }
});

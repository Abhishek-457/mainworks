import { expect, type Page } from '@playwright/test';
import { dashboardCounts } from '../src/model/dashboard-snapshot';
import { checkBuilderList } from './builder-ui-preflight';
import { expectRowsHoldTheirText } from './rows';
import { LONG_GOAL, NOW, longGoalTitles, longGoalWork } from './ui-board';

/**
 * GY-5375: API routes that serve the seeded board with the long-titled goal, and `moveOn`, after which the
 * next poll answers with the goal's open items moved to review: a live update arriving while the Goal page is open.
 */
export function longGoalBoard() {
  let moved = false;
  const work = () => longGoalWork().map(item => moved && item.goal === LONG_GOAL && item.stage === 'build' ? { ...item, stage: 'review', stageEnteredAt: new Date(NOW).toISOString() } : item);
  const snapshot = () => { const items = work(); return { work: items, jobs: [], now: new Date(NOW).toISOString(), counts: dashboardCounts(items, NOW, NOW) }; };
  return { routes: { 'work-snapshot': snapshot, work }, moveOn: () => { moved = true; } };
}

/**
 * Opens the long-titled goal from Goals (or reads it where it is open) and checks every item title shows its
 * whole text: not clipped sideways or below, every line break between words, the page never scrolls sideways,
 * and (GY-5438) every line clear of its row's border.
 */
export async function expectGoalTitlesRead(page: Page, width: number, when: string) {
  const items = page.getByRole('region', { name: 'Milestone items' });
  if (!await items.isVisible()) await page.locator(`.goal-row[data-goal="${LONG_GOAL}"]`).click({ timeout: 15_000 });
  await checkBuilderList(items, '.goal-name', longGoalTitles.length, 15_000);
  for (const title of longGoalTitles) {
    const name = items.locator('.goal-name', { hasText: title.slice(0, 40) });
    await expect(name, `${title} is listed ${when}`).toHaveText(title);
    const fit = await name.evaluate(el => {
      const node = el.firstChild as Text, text = node.data, range = document.createRange(), cuts: string[] = [];
      range.selectNodeContents(el);
      const box = el.getBoundingClientRect(), shown = range.getBoundingClientRect();
      // A line that ends between two non-space characters ends partway through a word.
      let top = -1;
      for (let i = 0; i < text.length; i++) {
        range.setStart(node, i); range.setEnd(node, i + 1);
        const y = Math.round(range.getBoundingClientRect().top);
        if (top >= 0 && y > top && /\S/.test(text[i - 1]!) && /\S/.test(text[i]!)) cuts.push(text.slice(Math.max(0, i - 12), i + 12));
        top = y;
      }
      return { wide: el.scrollWidth - el.clientWidth, tall: el.scrollHeight - el.clientHeight, below: shown.bottom - box.bottom, right: shown.right - box.right, cuts };
    });
    expect(fit.wide, `${title} is not clipped sideways ${when} at ${width} px`).toBeLessThanOrEqual(0);
    expect(fit.tall, `${title} is not clipped below ${when} at ${width} px`).toBeLessThanOrEqual(0);
    expect(fit.below, `${title} shows its last line ${when} at ${width} px`).toBeLessThanOrEqual(1);
    expect(fit.right, `${title} ends inside its row ${when} at ${width} px`).toBeLessThanOrEqual(1);
    expect(fit.cuts, `${title} wraps between words ${when} at ${width} px`).toEqual([]);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `the Goal page scrolls sideways ${when} at ${width} px`).toBeLessThanOrEqual(0);
  await expectRowsHoldTheirText(page, `the Goal page ${when} at ${width} px`);
}

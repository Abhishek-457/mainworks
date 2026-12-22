import { test, expect, type Page } from '@playwright/test';
import { boardStatus, boardWork, NOW } from './ui-board';
import { openSignedIn } from './signed-in';

// This spec proves motion, so it asks for it over the suite's reduced-motion default.
test.use({ reducedMotion: 'no-preference' });

// GY-3272 AC-4: the yard moves. An item in trial carries a light streak along its row and the top
// line types itself out; reduced motion stills all of it. GY-5363 removed the boot screen, the rain,
// the grain and the flicker-in, so none of them runs.
const ledger = (item: any, state: string) => ({ key: item.key, state, head: item.candidate.sha, baseTip: null, mergeSha: null, risk: null, intentAt: null, pushedAt: null, observedTip: null, refusal: null, events: 1 });
/** The board fixture with one merge trial out (GY-21 pushed, the streak) and one refused on its own head (GY-15). */
const movingWork = () => boardWork().map(item => {
  if (item.key === 'GY-21') return { ...item, mergeLedger: ledger(item, 'pushed') };
  if (item.key === 'GY-15') return { ...item, mergeLedger: ledger(item, 'refused') };
  return item;
});

const live = { timeout: 15_000 };

async function serve(page: Page) {
  const state = { work: movingWork() };
  await openSignedIn(page, { work: () => state.work, now: NOW, status: boardStatus('admin') });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible(live);
  await expect(page.locator('.task-row').first()).toBeVisible(live);
  return state;
}

/** One element's (or pseudo-element's) running animation, so a test can say it moves — or that it does not. */
const animationOf = (page: Page, selector: string, pseudo = '') =>
  page.evaluate(([sel, ps]) => getComputedStyle(document.querySelector(sel)!, ps ? (ps as any) : undefined).animationName, [selector, pseudo]);

test('e2e:night-yard-animation — a row in trial carries the streak and the line types itself out, with no boot, rain, grain or flicker', async ({ page }) => {
  test.setTimeout(60_000);
  await serve(page);
  // The streak: exactly the row whose merge trial is out.
  const streak = page.locator('.task-row.trial');
  await expect(streak).toHaveCount(1);
  await expect(streak).toHaveAttribute('data-row', 'GY-21');
  expect(await streak.evaluate(el => getComputedStyle(el, '::after').animationName)).toBe('gy-streak');
  // GY-5363: no boot veil, no rain or grain behind the page, and headings and rows arrive without a flicker.
  await expect(page.locator('[data-boot], .boot')).toHaveCount(0);
  for (const [selector, pseudo] of [['body', '::after'], ['html', '::after'], ['body', '::before']] as const)
    expect(await page.locator(selector).evaluate((el, ps) => getComputedStyle(el, ps).backgroundImage, pseudo), `${selector}${pseudo}`).toBe('none');
  expect(await animationOf(page, 'h1')).toBe('none');
  expect(await animationOf(page, '.task-row:not(.trial)')).toBe('none');
  // The top line types itself out — a clip-path wipes it open a character step at a time — and finishes open.
  // GY-3369: read on the animation's own record, not the wall clock — a loaded trial host renders no
  // frame for seconds, and a CSS animation's time stands still until one comes, so a timed poll saw it closed.
  const wipe = await page.locator('.build-line .typed').evaluate(el => {
    const animation = el.getAnimations().find(a => (a as CSSAnimation).animationName === 'gy-type')!;
    animation.currentTime = 0;
    const closed = getComputedStyle(el).clipPath;
    animation.finish();
    return { name: getComputedStyle(el).animationName, closed, open: getComputedStyle(el).clipPath };
  });
  expect(wipe).toEqual({ name: 'gy-type', closed: 'inset(0px 100% 0px 0px)', open: 'none' });
});

test('e2e:night-yard-animation — with reduced motion every animation stills', async ({ page }) => {
  test.setTimeout(60_000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const state = await serve(page);
  // The streak, the beacons and the typing line: all still.
  for (const [selector, pseudo] of [['.task-row.trial', '::after'], ['.activity-strip .beacon', ''], ['.build-line .typed', '']] as const)
    expect(await animationOf(page, selector, pseudo), `${selector}${pseudo}`).toBe('none');
  // A stage change still happens: the row lands in its new group at once.
  state.work = state.work.map(item => item.key === 'GY-20' ? { ...item, humanRequest: null, blocker: null } : item);
  await expect(page.locator('[data-row="GY-20"]')).not.toHaveClass(/group-needs-you/, live);
});


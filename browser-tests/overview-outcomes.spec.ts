import { test, expect } from '@playwright/test';
import { openLivePlane, signIn } from './signed-in';

// GY-5661 AC-3: the Overview shows the last 24 hours' four outcome numbers beside their limits on one line, marking any past
// its limit, and the line fits at 390 and 1280 px. The live plane serves the real /api/flow; the second pass widens two
// numbers past their limits, the longest the line gets.
for (const width of [390, 1280]) test(`e2e:outcome-limits-alarm — the Overview shows the four outcome numbers beside their limits on one line at ${width} px`, async ({ page, context }) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(30_000);
  await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
  const plane = await openLivePlane(context, `overview-outcomes-${width}`);
  let widen = false;
  await page.route('**/api/flow', async route => {
    const response = await route.fetch({ url: `${plane.url}/api/flow` });
    const body = await response.json();
    if (widen && body.outcomes) body.outcomes = body.outcomes.map((reading: any) => reading.name === 'mergeToLive' ? { ...reading, value: 1234, past: true } : reading.name === 'redMain' ? { ...reading, value: 640, past: true } : reading);
    await route.fulfill({ response, json: body });
  });
  try {
    await signIn(page, '#overview', 'test-human-operator');
    const line = page.locator('[data-outcomes]');
    await expect(line).toHaveText('Last 24 h: Slowest merges to go live — (limit 60 min) · Main red 0 min (limit 15 min) · Reverts per 1,000 merges — (limit 5) · Fixes — (limit 30%)', { timeout: 60_000 });
    await expect(line.locator('[data-past]')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `the line fits at ${width} px`).toBe(true);

    widen = true;
    await page.reload();
    await expect(line).toHaveText('Last 24 h: Slowest merges to go live 1234 min (limit 60 min, past) · Main red 640 min (limit 15 min, past) · Reverts per 1,000 merges — (limit 5) · Fixes — (limit 30%)', { timeout: 60_000 });
    await expect(line.locator('[data-past]')).toHaveText(['Slowest merges to go live 1234 min (limit 60 min, past)', 'Main red 640 min (limit 15 min, past)']);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `the marked line fits at ${width} px`).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`overview-outcomes-${width}.png`) });
  } finally { await plane.close(); }
});

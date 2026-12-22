import { test, expect, type Locator } from '@playwright/test';
import { NOW } from '../ui-board';
import { openSignedIn } from '../signed-in';
import { iso, minute } from './seed';

// GY-5368 AC-2: per-branch deploy rows on the Delivery page show each configured branch's latest SHA and clickable URL
// cleanly at 1440 px and 390 px without overflow or overlap. Each row sits on one status line ('Live · 11111111 · 10m ago'):
// the sheet styles code as a block, so the SHA's own rule keeps it inline. A command that ran says its outcome by its
// exit code alone, so a failed one adds no line; only what stopped a deploy running, or what to add first, gets a second
// line. The muted status and that line take their colours from defined tokens, never from a variable the theme does not define.
const branchDeploys = [
  { branch: 'integration', commit: '1'.repeat(40), url: 'https://staging-preview.example.com/app/integration', startedAt: iso(-12 * minute), endedAt: iso(-10 * minute), exitCode: 0, tail: [], problem: null, state: 'Live' },
  { branch: 'main', commit: '2'.repeat(40), url: 'https://production.example.com', startedAt: iso(-35 * minute), endedAt: iso(-30 * minute), exitCode: 0, tail: [], problem: null, state: 'Live' },
  { branch: 'uat', commit: '3'.repeat(40), url: null, startedAt: iso(-50 * minute), endedAt: iso(-49 * minute), exitCode: 4, tail: ['health check timed out'], problem: null, state: 'Failed' },
  // The line an operator acts on, long enough to wrap on a phone.
  { branch: 'preview', commit: '4'.repeat(40), url: 'https://preview.example.com/app', startedAt: iso(-20 * minute), endedAt: iso(-20 * minute), exitCode: null, tail: [], problem: 'Run chmod 600 /home/operator/.config/mainworks/shopfloor/deploy.env: the deploy env file holds secrets.', state: 'Failed' },
];
/** The widths the rows are read at: the criterion's two, and the laptop width every page must fit. */
const viewports = [{ width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 390, height: 844 }];

/** One row reads whole at this viewport: its branch, state and SHA on one inline status line, inside the screen, its text clear of its link. */
async function expectRowClean(section: Locator, entry: typeof branchDeploys[number], viewport: { width: number; height: number }) {
  const at = `${entry.branch} at ${viewport.width} px`, row = section.locator(`[data-branch-deploy="${entry.branch}"]`);
  await expect(row, `${at} shows`).toBeVisible();
  await expect(row, `${at} names its branch`).toContainText(entry.branch);
  const status = row.locator('.delivery-branch-status');
  await expect(status, `${at} reads its state, SHA and age on one line`).toHaveText(new RegExp(`^${entry.state} · ${entry.commit.slice(0, 8)} · \\d+m ago$`));
  await expect(status.locator('code'), `${at} keeps its SHA inline`).toHaveCSS('display', 'inline');
  expect(await status.evaluate(node => node.getClientRects().length), `${at} keeps its status on one line`).toBe(1);
  const problem = row.locator('.delivery-branch-problem');
  if (entry.problem) await expect(problem, `${at} says what to do before its deploy can run`).toHaveText(entry.problem);
  else await expect(problem, `${at} adds no line: its exit code already says its outcome`).toHaveCount(0);
  const rowBox = (await row.boundingBox())!, metaBox = (await row.locator('.delivery-branch-meta').boundingBox())!;
  expect(rowBox.x, `${at} starts on screen`).toBeGreaterThanOrEqual(0);
  expect(rowBox.x + rowBox.width, `${at} ends on screen`).toBeLessThanOrEqual(viewport.width + 0.5);
  if (!entry.url) { await expect(row.getByRole('link'), `${at} links nowhere without a URL`).toHaveCount(0); return rowBox; }
  const link = row.getByRole('link');
  await expect(link, `${at} links to its URL`).toHaveAttribute('href', entry.url);
  const linkBox = (await link.boundingBox())!;
  expect(linkBox.x + linkBox.width, `${at} keeps its link on screen`).toBeLessThanOrEqual(viewport.width + 0.5);
  const apart = metaBox.x + metaBox.width <= linkBox.x + 1 || linkBox.x + linkBox.width <= metaBox.x + 1 || metaBox.y + metaBox.height <= linkBox.y + 1 || linkBox.y + linkBox.height <= metaBox.y + 1;
  expect(apart, `${at} keeps its text and its link apart`).toBe(true);
  return rowBox;
}

for (const viewport of viewports) {
  test(`e2e:pages-seeded-review — GY-5368: per-branch deploy rows on Delivery render cleanly at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    const main = branchDeploys[1]!;
    await openSignedIn(page, { now: iso(0), hash: '#releases', status: { deliveryStatus: {
      main: main.commit,
      pending: 0,
      observed: { commit: main.commit, at: main.endedAt, stale: false },
      verified: { commit: main.commit, at: main.endedAt },
      branches: branchDeploys,
      check: { state: 'Passed', commit: main.commit, at: main.endedAt, reason: null, cases: {}, red: false },
    } } });
    const section = page.locator('[data-branch-deploys]');
    await expect(section, `Delivery shows branch deploys at ${viewport.width} px`).toBeVisible({ timeout: 15_000 });
    await expect(section.locator('[data-branch-deploy]'), `one row per configured branch at ${viewport.width} px`).toHaveCount(branchDeploys.length);
    const boxes = [];
    for (const entry of branchDeploys) boxes.push(await expectRowClean(section, entry, viewport));
    for (const [index, box] of boxes.slice(1).entries()) expect(box.y, `${branchDeploys[index + 1]!.branch} starts below ${branchDeploys[index]!.branch} at ${viewport.width} px`).toBeGreaterThanOrEqual(boxes[index]!.y + boxes[index]!.height - 1);
    // The muted status and the failure line resolve to the theme's own tokens: an undefined variable would fall back to the body's text colour.
    const colours = await page.evaluate(() => {
      const probe = (token: string) => { const node = document.createElement('i'); node.style.color = `var(${token})`; document.body.append(node); const colour = getComputedStyle(node).color; node.remove(); return colour; };
      const shown = (selector: string) => getComputedStyle(document.querySelector(selector)!).color;
      return { status: shown('.delivery-branch-status'), text2: probe('--text-2'), problem: shown('.delivery-branch-problem'), blocked: probe('--blocked') };
    });
    expect(colours.status, `the status line reads in --text-2 at ${viewport.width} px`).toBe(colours.text2);
    expect(colours.problem, `a failure reads in --blocked at ${viewport.width} px`).toBe(colours.blocked);
    // As the product walk reads the page, with every disclosure open below the rows.
    await page.locator('main details > summary').evaluateAll(summaries => summaries.forEach(summary => (summary.parentElement as HTMLDetailsElement).open = true));
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `Delivery never scrolls sideways at ${viewport.width} px, its disclosures open`).toBeLessThanOrEqual(0);
  });
}

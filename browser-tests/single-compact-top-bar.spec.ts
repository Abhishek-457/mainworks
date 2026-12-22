import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate';
import { deployRecordPath } from '../src/deploy-watch';
import { stateDirectory } from '../src/install/layout';
import { openLivePlane, openPlace } from './signed-in';

// e2e:single-compact-top-bar — GY-4762: one global bar, at most 56 px tall on desktop, holds the
// brand, the repository pill with the live commit, one status pill and Pause
// team (GY-4953 moved the destinations to a sidebar); this week's reverts and the release line sit in Work's own page header, never in the bar.
// Every page stays within two clicks of the bar and old hash routes still land, with no sideways
// scroll at 1280 or 390 px. Over a real control plane managing a repository whose deploy serves
// the commit before main and whose batch gate reverted one change this week.

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

async function repository() {
  const root = await temporaryDirectory('compact-top-bar');
  git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'README.md'), 'shop\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'start');
  const live = git(root, 'rev-parse', 'HEAD');
  await writeFile(join(root, 'README.md'), 'shop v2\n');
  git(root, 'commit', '-q', '-am', 'next');
  const main = git(root, 'rev-parse', 'HEAD');
  await mkdir(stateDirectory(root), { recursive: true });
  await writeFile(deployRecordPath(root), JSON.stringify({ tip: live, failed: null, reason: null, at: new Date().toISOString(), repository: 'fixture/shop' }));
  await writeGateRecord(gateRecordPath(root), { ...bootstrapGate('fixture/shop', main), reverts: [{ item: 'GY-77', at: new Date().toISOString() }] });
  return { root, live };
}

async function plane(context: BrowserContext, root: string) {
  const restoreRoot = pointRepositoryRoot(root);
  const { url, close } = await openLivePlane(context, `compact_top_bar_${Date.now()}`, {
    gitRunner: gitRunnerFor(root),
    principals: [{ id: 'owner', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-owner' }],
  });
  return { url, close: async () => { await close(); restoreRoot(); } };
}

const noSidewaysScroll = async (page: Page, where: string) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${where} scrolls sideways`).toBeLessThanOrEqual(0);

// Every item in the bar sits inside it on one row at each desktop width; the destinations sit in the sidebar, not the bar.
async function oneRow(page: Page, where: string) {
  const size = page.viewportSize()!;
  for (const width of [1024, 1080, 1200, 1280]) {
    await page.setViewportSize({ width, height: size.height });
    const { bar, items, links } = await page.evaluate(() => {
      const header = document.querySelector('header.main-top-bar')!;
      const box = (el: Element) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, name: (el.className || el.tagName).toString() }; };
      return { bar: box(header), items: [...header.children].filter(el => (el as HTMLElement).offsetParent !== null).map(box), links: [...header.querySelectorAll('nav.main-nav a')].map(box) };
    });
    expect(bar.bottom - bar.top, `${where} at ${width}px: the bar is one compact row`).toBeLessThanOrEqual(56);
    for (const item of items) {
      expect(item.top, `${where} at ${width}px: ${item.name} starts inside the bar`).toBeGreaterThanOrEqual(bar.top);
      expect(item.bottom, `${where} at ${width}px: ${item.name} ends inside the bar`).toBeLessThanOrEqual(bar.bottom);
      expect(item.right, `${where} at ${width}px: ${item.name} fits the width`).toBeLessThanOrEqual(width);
    }
    expect(links, `${where} at ${width}px: no destination link sits in the bar`).toHaveLength(0);
    await noSidewaysScroll(page, `${where} at ${width}px`);
  }
  await page.setViewportSize(size);
}

// GY-5362: on a phone Delivery and Map open from the account menu.
const place = (page: Page, label: string) => page.getByRole('navigation', { name: 'Main' }).locator(`[data-nav="${label.toLowerCase()}"]`);

for (const width of [1024, 1280, 390]) {
  test(`e2e:single-compact-top-bar — one compact bar with brand, repository and live commit, places, status and Pause team; every page within two clicks at ${width}px`, async ({ page, context }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 900 });
    const { root, live } = await repository();
    const { url, close } = await plane(context, root);
    try {
      const signIn = await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-owner' } });
      expect(signIn.status).toBe(200);
      await page.goto(`/#sign-in=${(await signIn.json() as { code: string }).code}&work`);
      await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

      // One global bar: no second header row of repository, activity or week prose.
      const bar = page.locator('header.main-top-bar');
      await expect(bar).toHaveCount(1);
      await expect(page.locator('.top-bar')).toHaveCount(1);
      await expect(bar.locator('.brand-mark')).toBeVisible();
      await expect(bar.locator('.brand-name')).toHaveText(/mainworks/i);
      await expect(bar.locator('.repo-pill .project-name')).toHaveText('fixture/shop');
      await expect(bar.locator('.repo-pill .repo-sha')).toHaveText(live.slice(0, 8), { timeout: 15_000 });
      // GY-5362: a phone's bottom bar holds five; Delivery and Map sit in the account menu there.
      await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link')).toHaveCount(width <= 575 ? 5 : 7);
      await expect(bar.locator('.caretaker-pill')).toContainText(/Caretaker/);
      await expect(bar.locator('.caretaker-pill .activity-strip')).toHaveAttribute('data-on-shift', '0');
      await expect(bar.getByRole('button', { name: /Pause team|Resume team/ })).toBeVisible();
      await expect(bar.locator('.week-line, .release-line, .shipped-strip')).toHaveCount(0);
      if (width >= 1280) await expect(bar.locator('.brand-name')).toBeVisible();
      if (width >= 1024) {
        await expect(bar.getByRole('button', { name: 'Command palette (Ctrl K)' })).toBeVisible();
        for (const part of [bar.locator('.repo-pill'), bar.locator('.caretaker-pill'), bar.locator('.pause-team-btn'), page.getByRole('navigation', { name: 'Main' })]) await expect(part).toBeInViewport({ ratio: 1 });
        expect((await bar.boundingBox())!.height, 'the bar is one compact row').toBeLessThanOrEqual(56);
      }

      // This week's revert and the release line sit in Work's own page header, below the bar.
      const header = page.locator('.page-header');
      await expect(header.locator('.week-line')).toHaveAttribute('data-reverts', '1', { timeout: 15_000 });
      await expect(header.locator('[data-release-line="serving"]')).toHaveText(`Live: ${live.slice(0, 8)} · 1 change not live yet`);
      expect((await header.boundingBox())!.y).toBeGreaterThanOrEqual((await bar.boundingBox())!.y + (await bar.boundingBox())!.height - 1);
      await noSidewaysScroll(page, 'Work');

      // Every page: a destination, then its tab — two clicks; Advanced pages are one click in the menu.
      const tabs = page.getByRole('navigation', { name: 'Pages in this section' });
      for (const label of ['Overview', 'Work', 'Milestones', 'Delivery', 'Map', 'Lead', 'Settings']) {
        await openPlace(page, label);
        await expect(place(page, label)).toHaveAttribute('aria-current', 'page');
        await expect(page.locator('.week-line')).toHaveCount(label === 'Work' ? 1 : 0);
        await noSidewaysScroll(page, label);
        if (width >= 1024) await oneRow(page, label);
        const names = (await tabs.count()) ? await tabs.locator(':scope > button.tab').allTextContents() : [];
        for (const name of names) {
          await openPlace(page, label);
          await tabs.getByRole('button', { name, exact: true }).click();
          await expect(tabs.getByRole('button', { name, exact: true })).toHaveAttribute('aria-current', 'page');
          await noSidewaysScroll(page, `${label} → ${name}`);
        }
      }
      const menu = bar.locator('details.account-menu');
      await menu.locator('summary').click();
      await expect(menu.locator('.signed-in')).toHaveText('Avery · Owner');
      await expect(menu.getByRole('button', { name: 'Sign out' })).toBeVisible();
      const more = await menu.locator('[data-menu-view]').allTextContents();
      for (const name of more) {
        if ((await menu.getAttribute('open')) === null) await menu.locator('summary').click();
        await menu.getByRole('button', { name, exact: true }).click();
        await expect(tabs.getByRole('button', { name, exact: true })).toHaveAttribute('aria-current', 'page');
        await noSidewaysScroll(page, name);
      }

      // Old hash routes still land in their place.
      for (const [hash, label] of [['#master', 'Lead'], ['#settings', 'Settings'], ['#start', 'Overview'], ['#shipped', 'Work'], ['#now', 'Work'], ['#costs', 'Settings'], ['#delivery', 'Delivery'], ['#environments', 'Settings']] as const) {
        await page.evaluate(h => { location.hash = h; }, hash);
        await expect(place(page, label), `${hash} lands on ${label}`).toHaveAttribute('aria-current', 'page');
        await noSidewaysScroll(page, hash);
      }
    } finally { await page.close(); await close(); }
  });
}

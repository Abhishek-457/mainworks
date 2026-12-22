import { test, expect, type Locator, type Page } from '@playwright/test';
import { NOW, boardWork, featureMapSeed, realDeliveredWork } from '../ui-board';
import { dashboardCounts } from '../../src/model/dashboard-snapshot';
import { installApiFixture, openSignedIn, signIn } from '../signed-in';
import { checkBuilderList } from '../builder-ui-preflight';

// GY-5393 AC-2: the Feature Map at #features over the realistic seed (browser-tests/ui-board.ts featureMapSeed: the board
// and delivered items under named goals, a long-titled goal, 75 more long-named goals and two declared application features).
// At 1280 and 390 px it opens on the Story Map, each pillar a column of one-line cards that starts at five and opens to
// every served feature and no more, never scrolling sideways, clipping or overlapping a card; the status chip and search filter it, a card opens the inspector and its capabilities open their items, the Directory lists
// the same features, a live update lands in the open inspector, and only an admin sees '+ File work here'.
const featureSeed = featureMapSeed();
const featureCount = featureSeed.pillars.reduce((sum, pillar) => sum + pillar.features.length, 0);
const firstCards = featureSeed.pillars.reduce((sum, pillar) => sum + Math.min(5, pillar.features.length), 0);
const liveItem = { ...realDeliveredWork()[0], id: '00000000-0000-4000-8000-000000009999', key: 'GY-9999', title: 'Feature Map 2/3: Show live changes in the inspector', goal: 'Ship checkout', slice: 'product',
  updatedAt: new Date(NOW).toISOString(), delivery: { ...realDeliveredWork()[0].delivery, mergedAt: new Date(NOW).toISOString() } };

async function expectCardsFit(page: Page, width: number, when: string) {
  const report = await page.evaluate(() => {
    const cards = [...document.querySelectorAll<HTMLElement>('[data-feature-card]')].filter(card => card.offsetParent);
    const boxes = cards.map(card => ({ name: card.dataset.featureCard!, box: card.getBoundingClientRect(), title: card.querySelector<HTMLElement>('.fm-card-name')! }));
    const problems: string[] = [];
    for (const { name, box, title } of boxes) {
      if (box.left < 0 || box.right > document.documentElement.clientWidth + 0.5) problems.push(`${name} leaves the screen`);
      if (box.height > 48) problems.push(`${name} is ${Math.round(box.height)} px tall, not one line`);
      if (title.getBoundingClientRect().right > box.right + 0.5) problems.push(`${name} title clipped by its card`);
    }
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!.box, b = boxes[j]!.box;
      if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) problems.push(`${boxes[i]!.name} overlaps ${boxes[j]!.name}`);
    }
    return { problems, cards: cards.length, sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
  expect(report.sideways, `#features never scrolls sideways ${when} at ${width} px`).toBeLessThanOrEqual(0);
  expect(report.problems, `#features cards fit ${when} at ${width} px`).toEqual([]);
  return report.cards;
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — the Feature Map's Story Map, filters and inspector fit at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    let moved = false;
    const work = () => moved ? [...boardWork(), liveItem] : boardWork();
    await openSignedIn(page, { board: true, hash: '#features', routes: {
      'feature-map': () => moved ? featureMapSeed([liveItem]) : featureSeed,
      'work-snapshot': () => ({ work: work(), jobs: [], now: new Date(NOW).toISOString(), counts: dashboardCounts(work(), NOW, NOW) }), work,
    } });
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Features', level: 1 })).toBeVisible({ timeout: 15_000 });
    await expect(main.locator('.page-fact')).toHaveText(`${featureCount} features · ${featureSeed.omittedFeatures} more not shown`, { timeout: 15_000 });
    expect(featureSeed.omittedFeatures, 'the seed is larger than the feature budget').toBeGreaterThan(0);
    await expect(main.getByRole('button', { name: 'Story Map' })).toHaveAttribute('aria-pressed', 'true');
    for (const pillar of featureSeed.pillars) await expect(main.getByRole('region', { name: pillar.name })).toBeVisible();
    // Each column starts at five cards; Show N more reveals the rest of the column and Show fewer folds it back.
    await expect(main.locator('[data-feature-card]')).toHaveCount(firstCards);
    expect(await expectCardsFit(page, viewport.width, 'on load')).toBe(firstCards);
    for (const pillar of featureSeed.pillars) await checkBuilderList(main.getByRole('region', { name: pillar.name }), '[data-feature-card]', pillar.features.length);
    for (const pillar of featureSeed.pillars) if (pillar.features.length > 5) await main.getByRole('region', { name: pillar.name }).getByRole('button', { name: `Show ${pillar.features.length - 5} more` }).click();
    await expect(main.locator('[data-feature-card]')).toHaveCount(featureCount);
    expect(featureCount, 'the map renders no more than its budget').toBeLessThanOrEqual(60);
    expect(await expectCardsFit(page, viewport.width, 'with every column open')).toBe(featureCount);
    if (viewport.width >= 1280) {
      const columns = await main.locator('.fm-pillar').evaluateAll(list => list.map(column => column.getBoundingClientRect().top));
      expect(new Set(columns.map(Math.round)).size, 'pillar columns sit side by side at 1280 px').toBe(1);
    }

    // A card's capabilities expand under it.
    const checkout = main.locator('[data-feature-card="Ship checkout"]');
    const first = featureSeed.pillars.flatMap(pillar => pillar.features).find(feature => feature.name === 'Ship checkout')!;
    await main.getByRole('button', { name: 'Show capabilities of Ship checkout' }).click();
    await expect(main.locator('[data-capabilities="Ship checkout"] li')).toHaveCount(first.capabilities.length);
    await expectCardsFit(page, viewport.width, 'with capabilities open');

    // Status chips and search filter the cards; a status names its count, and one with no feature offers no chip.
    const ofStatus = (status: string) => featureSeed.pillars.flatMap(pillar => pillar.features).filter(feature => feature.status === status).length;
    for (const [label, status] of [['Live', 'live'], ['Building', 'building'], ['Planned', 'planned']] as const) {
      await expect(main.getByRole('button', { name: new RegExp(`^${label} ${ofStatus(status)}$`) }), `${label} shows its count, or no chip when it holds none`).toHaveCount(ofStatus(status) ? 1 : 0);
    }
    const building = ofStatus('building');
    await main.getByRole('button', { name: /^Building/ }).click();
    await expect(main.locator('[data-feature-card]')).toHaveCount(building);
    await main.getByRole('button', { name: /^All/ }).click();
    await main.getByLabel('Search features').fill('checkout');
    await expect(main.locator('[data-feature-card]')).toHaveCount(1);
    await expectCardsFit(page, viewport.width, 'filtered');

    // A card opens the inspector; an admin can file work there.
    await checkout.click();
    const inspector = page.getByRole('complementary', { name: 'Feature details' });
    await expect(inspector.getByRole('heading', { name: 'Ship checkout' })).toBeVisible();
    await expect(inspector).toContainText(first.summary);
    await expect(inspector.getByRole('button', { name: '+ File work here' })).toBeVisible();
    const drawer = (await inspector.boundingBox())!;
    expect(drawer.x, 'inspector starts on screen').toBeGreaterThanOrEqual(0);
    expect(drawer.x + drawer.width, 'inspector ends on screen').toBeLessThanOrEqual(viewport.width + 0.5);
    if (viewport.width >= 1280) expect(drawer.x, 'inspector sits on the right').toBeGreaterThan(viewport.width / 2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'inspector never scrolls sideways').toBeLessThanOrEqual(0);

    // A live update mid-view lands in the open inspector.
    moved = true;
    await expect(inspector, 'the live change reaches the inspector').toContainText('Show live changes in the inspector', { timeout: 20_000 });
    await expect(inspector.getByRole('heading', { name: 'Ship checkout' })).toBeVisible();
    await inspector.getByRole('button', { name: 'Close' }).click();
    await expect(inspector).toHaveCount(0);

    // A capability in the inspector opens its item, and Back returns to the map.
    await checkout.click();
    await inspector.getByRole('link', { name: 'Show live changes in the inspector' }).click();
    await expect(main.getByRole('heading', { name: liveItem.title })).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText('Loading…')).toHaveCount(0);
    await main.getByRole('button', { name: '← Back' }).click();
    await expect(main.getByRole('heading', { name: 'Features', level: 1 })).toBeVisible();

    // The Directory lists the same features, starting at five rows with an expanding disclosure.
    await main.getByLabel('Search features').fill('');
    await main.getByRole('button', { name: 'Directory' }).click();
    await expect(main.getByRole('button', { name: 'Directory' })).toHaveAttribute('aria-pressed', 'true');
    const directory = main.getByRole('region', { name: 'Feature directory' });
    await checkBuilderList(directory, '[data-feature-card]', featureCount);
    await expectCardsFit(page, viewport.width, 'in the Directory');
    await directory.getByRole('button', { name: `Show ${featureCount - 5} more`, exact: true }).click();
    await expectCardsFit(page, viewport.width, 'with the full Directory open');
  });
}

// GY-5393 AC-1: a reader sees the Feature Map without '+ File work here'; an empty map and a failed read each say so in one line.
test('e2e:pages-seeded-review — the Feature Map hides filing from a reader and shows its empty and error states', async ({ page }) => {
  test.setTimeout(90_000);
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await page.setViewportSize({ width: 1280, height: 800 });
  let reply: 'seed' | 'empty' | 'fail' = 'seed';
  await installApiFixture(page, { board: 'reader', onRoute: (route, path, _url, fallback) => {
    if (path !== 'feature-map') return fallback();
    if (reply === 'fail') return route.fulfill({ status: 500, json: { error: 'database unavailable' } });
    return route.fulfill({ json: reply === 'empty' ? { ...featureSeed, pillars: [], omittedFeatures: 0 } : featureSeed });
  } });
  await signIn(page, '#features');
  const main = page.getByRole('main');
  await main.locator('[data-feature-card]').first().click({ timeout: 15_000 });
  const inspector = page.getByRole('complementary', { name: 'Feature details' });
  await expect(inspector).toBeVisible();
  await expect(inspector.getByRole('button', { name: '+ File work here' })).toHaveCount(0);
  for (const [state, text] of [['empty', 'No features yet'], ['fail', 'Could not read the feature map: database unavailable']] as const) {
    reply = state;
    await page.reload();
    await expect(main.locator('.page-fact')).toBeVisible({ timeout: 15_000 });
    await expect(main).toContainText(text, { timeout: 15_000 });
    await expect(main.locator('[data-feature-card]')).toHaveCount(0);
  }
  reply = 'seed';
  await main.getByRole('button', { name: 'Try again' }).click();
  await expect(main.locator('[data-feature-card]')).toHaveCount(firstCards);
});

// GY-5393 AC-3: the three defects earlier reviews found stay fixed, each at 1140 and 390 px (and at 1280 px, where the
// product review first opened the form). (a) A capability in the inspector opens that capability's item. (b) The Directory
// starts at five rows with its 'Show N more' / 'Show fewer' count. (c) '+ File work here' leaves the New work item dialog
// above the inspector, its close button and Create uncovered and working, and the item it files carries the feature's whole
// goal: a goal longer than its card's name files under the goal, not under the shortened name.
const longGoal = featureSeed.pillars.flatMap(pillar => pillar.features).find(feature => feature.name.endsWith('…'))!;
const filedItem = { ...liveItem, id: '00000000-0000-4000-8000-000000009998', key: 'GY-9998', title: 'Feature Map 2/3: File work under a feature from the inspector', goal: longGoal.goal };
/** Whether a control is the topmost element at its centre, so nothing covers it. */
const uncovered = (control: Locator) => control.evaluate(element => {
  const box = element.getBoundingClientRect(), top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  return !!top && element.contains(top);
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 1140, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5393 AC-3: a capability opens its item, the Directory counts its rows and '+ File work here' keeps the New work item dialog usable at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    let filed = false;
    const posted: Record<string, unknown>[] = [];
    const work = () => [...boardWork(), liveItem, ...(filed ? [filedItem] : [])];
    await openSignedIn(page, { board: true, hash: '#features', routes: {
      'feature-map': () => featureMapSeed([liveItem]),
      'work-snapshot': () => ({ work: work(), jobs: [], now: new Date(NOW).toISOString(), counts: dashboardCounts(work(), NOW, NOW) }), work,
    }, onRoute: (route, path, _url, fallback) => {
      if (path !== 'work' || route.request().method() !== 'POST') return fallback();
      posted.push(route.request().postDataJSON() as Record<string, unknown>); filed = true;
      return route.fulfill({ json: filedItem });
    } });
    const main = page.getByRole('main');
    await expect(main.locator('.page-fact')).toHaveText(`${featureCount} features · ${featureSeed.omittedFeatures} more not shown`, { timeout: 15_000 });
    const inspector = page.getByRole('complementary', { name: 'Feature details' });

    // (a) A capability in the inspector opens that capability's item, and Back returns to the map.
    await main.locator('[data-feature-card="Ship checkout"]').click();
    await inspector.getByRole('link', { name: 'Show live changes in the inspector' }).click();
    await expect(main.getByRole('heading', { name: liveItem.title })).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText('Loading…')).toHaveCount(0);
    await main.getByRole('button', { name: '← Back' }).click();
    await expect(main.getByRole('heading', { name: 'Features', level: 1 })).toBeVisible();

    // (b) The Directory starts at five rows and opens through its count.
    await main.getByRole('button', { name: 'Directory' }).click();
    await expect(main.getByRole('button', { name: 'Directory' })).toHaveAttribute('aria-pressed', 'true');
    await checkBuilderList(main.getByRole('region', { name: 'Feature directory' }), '[data-feature-card]', featureCount);
    await main.getByRole('button', { name: 'Story Map' }).click();

    // (c) '+ File work here' opens the New work item dialog above the inspector: the whole dialog is on screen, and its
    // close button and Create are the topmost elements where they sit and work when clicked.
    await main.getByLabel('Search features').fill(longGoal.name.slice(0, longGoal.name.indexOf(':') + 1));
    await expect(main.locator('[data-feature-card]')).toHaveCount(1);
    await main.locator('[data-feature-card]').click();
    await expect(inspector.getByRole('heading', { name: longGoal.name })).toBeVisible();
    await inspector.getByRole('button', { name: '+ File work here' }).click();
    const dialog = page.getByRole('dialog', { name: 'New work item' });
    await expect(dialog).toBeVisible();
    const close = dialog.getByRole('button', { name: 'Close form' }), create = dialog.getByRole('button', { name: 'Create work item', exact: true });
    expect(await uncovered(close), `the dialog's close button is uncovered at ${viewport.width} px`).toBe(true);
    expect(await uncovered(create), `Create is uncovered at ${viewport.width} px`).toBe(true);
    const box = (await dialog.boundingBox())!;
    expect(box.x, 'the dialog starts on screen').toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, 'the dialog ends on screen').toBeLessThanOrEqual(viewport.width + 0.5);
    expect(box.y, 'the dialog starts on screen').toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, 'the whole dialog is on screen').toBeLessThanOrEqual(viewport.height + 0.5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'the open dialog never scrolls sideways').toBeLessThanOrEqual(0);
    await close.click();
    await expect(dialog).toHaveCount(0);
    await expect(inspector.getByRole('heading', { name: longGoal.name }), 'the inspector stays on its feature').toBeVisible();

    // The dialog names where it files, and the item it files carries the feature's whole goal.
    await inspector.getByRole('button', { name: '+ File work here' }).click();
    await expect(dialog).toContainText(longGoal.goal);
    await dialog.getByLabel('Title', { exact: true }).fill(filedItem.title);
    await dialog.getByLabel('Why it helps users').fill('Owners file the next change of a feature where they read it.');
    await dialog.getByLabel('Why it is the simplest thing that works').fill('It opens the one New work item form with the goal set.');
    await create.click();
    await expect(dialog).toHaveCount(0);
    expect(posted, 'one item is filed').toHaveLength(1);
    expect(posted[0]!.goal, 'the item files under the whole goal, not the shortened name on its card').toBe(longGoal.goal);
    await expect(main.getByRole('heading', { name: filedItem.title })).toBeVisible({ timeout: 15_000 });
  });
}

import { test, expect } from '@playwright/test';
import { FIXTURE_TOKEN, installApiFixture } from '../signed-in';
import { qaViewports } from '../../src/model/qa-walk';
import { explorePage, readOnly, settle, type QaWalkDefect } from '../../scripts/qa-explore.mjs';
import { seededMap } from './seed';

// GY-5652: the QA walk (scripts/goal-review-pages.mjs --explore) is read-only, so it refuses every write; yet it clicks every
// toggle, the Map's look buttons among them, and the Map then rightly said the owner's choice 'could not be saved'. The walk
// filed its own refusal as the Map's error at 390 px. Here the walk's own code explores the seeded Map at each width it opens:
// a look it clicked and refused is not the page's error, while an error the page shows as loaded is still filed.
const walk = async (page: import('@playwright/test').Page, width: number, height: number, lookRead: 'answers' | 'fails') => {
  await page.setViewportSize({ width, height });
  const map = await seededMap();
  await installApiFixture(page, { board: true, onRoute: (route, path, _url, fallback) =>
    path === 'map-preferences' && lookRead === 'fails' ? route.fulfill({ status: 500, json: { error: 'database unavailable' } }) : fallback(),
  routes: { architecture: map.architecture, 'architecture/overlays': map.overlays, 'map-preferences': { theme: 'frontier', view: '2d' } } });
  const refused: string[] = [], defects: QaWalkDefect[] = [];
  await readOnly(page, refused);
  await page.addInitScript(token => localStorage.setItem('mainworks-token', token), FIXTURE_TOKEN);
  await page.goto('/#map');
  await expect(page.locator('[data-map-theme="highlands"]'), `the Map offers its looks at ${width} px`).toBeVisible({ timeout: 15_000 });
  await settle(page, 15_000, 1);
  await explorePage(page, { url: '', page: 'map', width, name: `goal-review-map-${width}.png`, defects, refused });
  return { refused, defects };
};

for (const { width, height } of qaViewports) {
  test(`e2e:pages-seeded-review — GY-5652: the QA walk at ${width} px clicks the Map's looks, refuses their save, and files no error of its own making`, async ({ page }) => {
    test.setTimeout(90_000);
    const { refused, defects } = await walk(page, width, height, 'answers');
    expect(refused, `the walk chose a look at ${width} px and refused its save`).toContain('POST /api/map-preferences');
    await expect(page.locator('[data-map-save-error]'), 'the Map says the refused choice was not kept').toHaveText('Your choice could not be saved, so it lasts this visit only. Choose it again to retry.');
    expect(defects.filter(defect => defect.symptom === 'error_text'), `the walk files no error on the Map at ${width} px`).toEqual([]);
  });
}

test('e2e:pages-seeded-review — GY-5652: an error the Map shows as it opens is still filed by the walk at 390 px', async ({ page }) => {
  test.setTimeout(90_000);
  const { defects } = await walk(page, 390, 844, 'fails');
  expect(defects.filter(defect => defect.symptom === 'error_text').map(defect => defect.detail)).toEqual(['The map page shows "could not be read, so the default is shown. Choose a look to save it." at 390 px']);
});

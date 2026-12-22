// The status pill's activity figures as e2e:project-name-header checks them (e2e/cases/project-name-header.json). Each of the
// case's two browser steps imports this, because a case step's command holds at most 1500 characters and both sit near that bound.
import { expect } from '@playwright/test';

/**
 * GY-5687: the figures stand in the pill until /api/flow has a report, then move into the fold its goal-velocity line opens
 * (GY-5426), closed until the owner opens it. On an install whose flow is measured, .activity-strip is therefore never visible on
 * its own, and both steps of the case failed waiting for it. The pill shows one of the two at every moment — the figures
 * themselves, or the line that keeps them — so that is waited for first. A fold being there, it is opened, the figures are seen
 * and it is closed again, so nothing stays over the page. Where the figures were read is printed for the step's output.
 */
export async function figures(bar) {
  await expect(bar.locator('.caretaker-pill>.activity-strip,.goal-pace>summary')).toBeVisible();
  const fold = bar.locator('details.goal-pace');
  if (!await fold.count()) return console.log('activity figures read from the pill');
  await fold.locator('summary').click();
  await expect(bar.locator('.activity-strip')).toBeVisible();
  await fold.locator('summary').click();
  await expect(bar.locator('.goal-pace-panel')).toBeHidden();
  console.log('activity figures read from the fold');
}

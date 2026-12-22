import { expect, type Locator } from '@playwright/test';

// GY-5030: call after opening the changed page's disclosure, with the workload's
// independently known total (not a number read back from the UI). Run the spec
// before complete. This checks one repeated defect, not the whole-page UX rules.
export async function checkBuilderList(list: Locator, rowSelector: string, total: number, timeout = 5000) {
  const rows = list.locator(rowSelector);
  await expect(rows, 'the list starts with five rows (or its smaller total)').toHaveCount(Math.min(5, total), { timeout });
  if (total <= 5) return;
  const more = list.getByRole('button', { name: `Show ${total - 5} more`, exact: true });
  await expect(more, 'the visible expansion count names every remaining row').toBeVisible({ timeout });
  await more.click();
  await expect(rows, 'the list expands to the full workload').toHaveCount(total, { timeout });
  await list.getByRole('button', { name: 'Show fewer', exact: true }).click();
  await expect(rows, 'the list collapses back to five rows').toHaveCount(5, { timeout });
  await expect(more).toBeVisible({ timeout });
}

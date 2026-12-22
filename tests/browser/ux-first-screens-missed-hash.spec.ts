import { test, expect } from '@playwright/test';
import { open } from '../../browser-tests/ux-rules';

// GY-4813: browser-tests/ux-first-screens.spec.ts sets #setup right after load. When that landed before
// the app attached its hashchange listener, the event was gone and the page stayed on Home. The seam moves
// the address to #setup, without an event, at the moment the app attaches its first hashchange listener.
test('an address change before the app listens still opens its page', async ({ page }) => {
  await page.addInitScript(() => {
    const add = window.addEventListener;
    let missed = false;
    window.addEventListener = function (this: Window, type: string, ...rest: any[]) {
      if (type === 'hashchange' && !missed) { missed = true; history.replaceState(null, '', '#setup'); }
      return (add as any).call(this, type, ...rest);
    } as typeof window.addEventListener;
  });
  await open(page, 'setup', 1280);
  await expect(page.getByRole('heading', { name: 'Set up Mainworks', level: 1 })).toBeVisible();
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { checkBuilderList } from '../browser-tests/builder-ui-preflight.js';

// GY-5030: GY-4954 opened 25/4,000/4,031 rows inside Details; GY-4956
// opened 20 goal items and every open goal. A disclosure does not exempt its list.
test('unit:builder-ui-preflight — rejects the refused pages and checks five rows, the remaining count, the full workload and collapse', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const total of [0, 5, 6, 25, 4000, 4031]) {
        // A real rendered disclosure, populated by the fixture's Add action. Both
        // variants have the same full workload; only the default cap differs.
        const fixture = async (cap: number, broken: 'none' | 'expand' | 'collapse' = 'none') => {
          await page.setContent(`<button id="add">Add workload</button><details><summary>Details</summary>
            <section aria-label="Items"><ul></ul><button id="toggle" hidden></button></section></details>
            <script>(() => {
              let items = [], expanded = false;
              const list = document.querySelector('ul'), toggle = document.querySelector('#toggle');
              function render() {
                list.replaceChildren(...items.slice(0, expanded ? items.length : ${cap}).map(title => {
                  const row = document.createElement('li'); row.textContent = title; return row;
                }));
                toggle.hidden = items.length <= 5;
                toggle.textContent = expanded ? 'Show fewer' : 'Show ' + (items.length - 5) + ' more';
              }
              document.querySelector('#add').onclick = () => { items = Array.from({length: ${total}}, (_, i) => 'Work ' + (i + 1)); render(); };
              toggle.onclick = () => {
                if (${JSON.stringify(broken)} === 'expand' && !expanded || ${JSON.stringify(broken)} === 'collapse' && expanded) return;
                expanded = !expanded; render();
              };
            })();</script>`);
          await page.getByRole('button', { name: 'Add workload' }).click();
          await page.getByText('Details', { exact: true }).click();
          return page.getByRole('region', { name: 'Items' });
        };
        const rejectCheck = (list: Awaited<ReturnType<typeof fixture>>) => checkBuilderList(list, 'li', total, 200);
        if (total > 5) {
          await assert.rejects(rejectCheck(await fixture(total)), /starts with five rows/);
          if (total === 25) {
            await assert.rejects(rejectCheck(await fixture(20)), /starts with five rows/);
            await assert.rejects(rejectCheck(await fixture(5, 'expand')), /expands to the full workload/);
            await assert.rejects(rejectCheck(await fixture(5, 'collapse')), /collapses back to five rows/);
          }
        }
        const list = await fixture(5);
        await checkBuilderList(list, 'li', total);
        assert.equal(await list.locator('li').count(), Math.min(5, total));
      }
    }
  } finally { await browser.close(); }
});

import { expect, type Page } from '@playwright/test';

/**
 * GY-5438: every list row on the page holds its text. A row is an li, a tr, an element carrying data-row or a
 * class `row` / `…-row`, other than a container (details, section, form, list or table), and a line of text
 * belongs to its nearest row. No line overflows its row's box, and each line's visible box clears every bordered
 * side of its row by the design system's smallest space (--space-1, 4 px): a line within that of the border sits
 * on it, as a goal item's wrapped second line did in its 40 px row. Text an ellipsis or a fold clips is
 * measured by what shows.
 */
export async function expectRowsHoldTheirText(page: Page, where: string) {
  const sitting = await page.evaluate(() => {
    const smallest = 4;
    const main = document.querySelector('main')!;
    const container = /^(DETAILS|SECTION|FORM|UL|OL|TABLE|THEAD|TBODY|NAV)$/;
    const isRow = (el: Element) => !container.test(el.tagName) && (el.matches('li, tr, [data-row]') || [...el.classList].some(c => c === 'row' || c.endsWith('-row')));
    const named = (row: Element) => row.tagName.toLowerCase() + (row.className ? `.${row.className.trim().split(/\s+/).join('.')}` : '');
    const found: string[] = [];
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const holder = node.parentElement;
      if (!node.data.trim() || !holder || !holder.getClientRects().length || getComputedStyle(holder).visibility !== 'visible') continue;
      let row: Element | null = holder;
      while (row && !isRow(row)) row = row.parentElement;
      if (!row) continue;
      const style = getComputedStyle(row), box = row.getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(node);
      let shown = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
      // What an ellipsis, a clamp or a fold leaves visible: the line cut back to each ancestor that clips it.
      for (let clip: Element | null = holder; clip && clip !== row && shown.length; clip = clip.parentElement) {
        const clipStyle = getComputedStyle(clip);
        if (clipStyle.overflowX === 'visible' && clipStyle.overflowY === 'visible') continue;
        const inner = clip.getBoundingClientRect();
        shown = shown.map(rect => new DOMRect(Math.max(rect.left, inner.left), Math.max(rect.top, inner.top), Math.min(rect.right, inner.right) - Math.max(rect.left, inner.left), Math.min(rect.bottom, inner.bottom) - Math.max(rect.top, inner.top)))
          .filter(rect => rect.width > 0 && rect.height > 0);
      }
      for (const rect of shown) {
        const sides: [string, string, number, number][] = [
          ['top', style.borderTopStyle, parseFloat(style.borderTopWidth), rect.top - box.top], ['bottom', style.borderBottomStyle, parseFloat(style.borderBottomWidth), box.bottom - rect.bottom],
          ['left', style.borderLeftStyle, parseFloat(style.borderLeftWidth), rect.left - box.left], ['right', style.borderRightStyle, parseFloat(style.borderRightWidth), box.right - rect.right],
        ];
        for (const [side, line, width, gap] of sides) {
          if (gap < -1) { found.push(`${named(row)}: "${node.data.trim().slice(0, 40)}" overflows its ${side} edge`); continue; }
          if (line !== 'none' && line !== 'hidden' && gap - width < smallest) found.push(`${named(row)}: "${node.data.trim().slice(0, 40)}" sits on its ${side} border, ${Math.round((gap - width) * 10) / 10} px inside it`);
        }
      }
    }
    return found;
  });
  expect(sitting, `${where}: every list row holds its text`).toEqual([]);
}

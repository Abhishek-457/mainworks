import { expect, type Page } from '@playwright/test';

// GY-5355: Overview's strip holds live speed (merges an hour over the last 6 hours) beside planned
// progress (milestone merges' change on the week and their chain lead time). From a laptop's width the two sit beside
// each other; on a phone they stack. Either way neither overlaps the other, each stays inside the
// strip and the strip stays on screen.
type Box = { left: number; right: number; top: number; bottom: number };
const stripBoxes = () => {
  const box = (selector: string): Box | null => { const found = document.querySelector(selector); if (!found) return null; const { left, right, top, bottom } = found.getBoundingClientRect(); return { left, right, top, bottom }; };
  return { strip: box('[data-velocity]'), speed: box('[data-velocity-speed]'), planned: box('[data-velocity-planned]') };
};

export async function expectStripFits(page: Page, width: number) {
  const boxes = await page.evaluate(stripBoxes), strip = boxes.strip!, speed = boxes.speed!, planned = boxes.planned;
  const label = `Overview's strip at ${width} px`;
  expect(strip.left >= 0 && strip.right <= width, `${label}: the strip is on screen`).toBe(true);
  // GY-5426: with no trend or chain lead time to show, the strip holds live speed alone; the day's milestone merges are the header pill's.
  if (!planned) return expect(speed.left >= strip.left && speed.right <= strip.right, `${label}: merges/hr sits inside the strip`).toBe(true);
  expect(speed.left < planned.right && planned.left < speed.right && speed.top < planned.bottom && planned.top < speed.bottom, `${label}: merges/hr and the trend do not overlap`).toBe(false);
  for (const [name, column] of [['merges/hr', speed], ['the trend', planned]] as const)
    expect(column.left >= strip.left && column.right <= strip.right && column.top >= strip.top && column.bottom <= strip.bottom, `${label}: ${name} sits inside the strip`).toBe(true);
  if (width >= 1000) expect(planned.left >= speed.right && planned.top < speed.bottom, `${label}: the trend sits beside merges/hr`).toBe(true);
  else expect(planned.top >= speed.bottom, `${label}: the trend stacks under merges/hr`).toBe(true);
}

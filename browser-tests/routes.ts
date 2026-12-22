import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';

// Every dashboard route, read from the app itself: the router's views and, since GY-4959 folded nine
// pages into Settings, each Settings row, whose id is its old page's route and opens that row's tab.
const ids = (file: URL, from: string) => {
  const source = readFileSync(file, 'utf8');
  return [...source.slice(source.indexOf(from)).matchAll(/\{ id: '([a-z-]+)'/g)].map(match => match[1]);
};
const views = ids(new URL('../web/pages/index.tsx', import.meta.url), 'export const views');
export const settingRoutes = ids(new URL('../web/pages/settings.tsx', import.meta.url), 'export const settingRows');
export const routes = [...views, ...settingRoutes];

/** The parse found the router's exact pages and every page GY-4959 folded into Settings, so no page goes unvisited. */
export function expectEveryRoute() {
  expect(views, 'the router lists its pages').toEqual(['home', 'work', 'needs-you', 'milestones', 'releases', 'tests', 'scenarios', 'map', 'features', 'lead', 'product', 'settings']);
  expect(settingRoutes, 'Settings keeps every folded page as a row').toEqual(expect.arrayContaining(['agents', 'workers', 'costs', 'slack', 'release', 'setup', 'environments', 'guide', 'automation']));
}

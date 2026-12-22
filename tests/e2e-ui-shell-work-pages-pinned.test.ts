import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// GY-5686: GY-5361's compact Work heading restyled its title — `.work-console .page-heading h1{font-size:22px…}`
// in web/pages/work.css — so e2e:ui-shell-work-pages failed on "same title style": Work's title read 22px while a
// work item page's read the shell's 28px (24px on phones). The case reads five properties of each title; the shell
// declares them once (web/style.css, .page-heading h1) and neither page's stylesheet restyles them.

/** What browser-tests/ui-shell-work-pages.spec.ts reads of a title: its computed font, weight, spacing, family and color. */
const titleType = /(^|;)\s*(font(-size|-weight|-family)?|letter-spacing|color)\s*:/;

/** Every rule of a stylesheet that targets an h1 and restyles its type, as `selector{declarations}`. */
function titleRestyles(css: string): string[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, selector, declarations]) => [selector.trim(), declarations] as const)
    .filter(([selector, declarations]) => selector.endsWith('h1') && titleType.test(declarations))
    .map(([selector, declarations]) => `${selector}{${declarations}}`);
}

test("unit:e2e-ui-shell-work-pages-pinned — the Work page and a work item page take the shell's page title type; neither page stylesheet restyles its h1", () => {
  assert.match(readFileSync('web/style.css', 'utf8'), /\.page-heading h1\{[^}]*font-size:/, "the page title's type is declared by the shared shell");
  for (const sheet of ['web/pages/work.css', 'web/pages/work-details.css']) {
    assert.deepEqual(titleRestyles(readFileSync(sheet, 'utf8')), [], `${sheet} leaves its page title's type to the shell`);
  }
  // The read catches the override that failed the case.
  const override = '.work-console .page-heading h1{font-size:22px;margin:0 0 2px;line-height:1.2}';
  assert.deepEqual(titleRestyles(`@media(max-width:650px){.work-row{padding:0}}\n${override}\n`), [override]);
});

test("unit:e2e-ui-shell-work-pages-pinned — Work's table card leads with a section heading, as a work item page's cards do", () => {
  // GY-5361 dropped <h2>Tasks</h2>, so the case read no section heading on Work (GY-5686).
  assert.match(readFileSync('web/pages/work.tsx', 'utf8'), /<section className="panel work-table-panel"><h2>/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// GY-5276: browser-tests/ui-overview.spec.ts failed on main from 94083481 on. Its workload test opened
// Manager guide and looked for the old claude.ai artifact link; GY-5190 had replaced that link with
// How Mainworks works served by the dashboard and updated the checklist's own specs, but not this one.
// The assertion now checks the link the checklist actually serves, read here from the checklist itself.

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const spec = read('browser-tests/ui-overview.spec.ts'), checklist = read('web/components/home-checklist.tsx');
const click = "await page.getByRole('button', { name: 'Manager guide', exact: true }).click();";

test('unit:test-browser-tests-ui-overview-spec-ts-pinned — opening Manager guide checks the guide link the first-time checklist serves', () => {
  const served = /export const MANAGER_GUIDE = '([^']+)'/.exec(checklist)?.[1];
  const text = /<a [^>]*href=\{MANAGER_GUIDE\}[^>]*>([^<]+)<\/a>/.exec(checklist)?.[1];
  assert.ok(served && text, 'the first-time checklist serves a guide link with a path and a text');
  // What the workload test checks between opening Manager guide and following the checklist's page links.
  const opened = spec.split(`${click}\n`)[1]?.split('for (const [href, heading] of')[0] ?? '';
  assert.ok(opened.trim(), 'the workload test opens Manager guide before it follows the checklist links');
  assert.equal(/getByRole\('link', \{ name: '([^']+)', exact: true \}\)/.exec(opened)?.[1], text, 'the assertion names the checklist link by its text');
  assert.ok(opened.includes(`toHaveAttribute('href', '${served}')`), 'and where it goes');
  assert.ok(opened.includes("toHaveAttribute('target', '_blank')"), 'and that it opens in a new tab');
});

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');

/**
 * Every page stylesheet split out of web/style.css (GY-5031), with the page file(s) that import it
 * and the page-specific selector prefixes that belong in that sheet rather than the shared sheet.
 */
const pageSheets: readonly { css: string; importers: readonly string[]; prefixes: readonly string[] }[] = [
  { css: 'web/pages/home.css', importers: ['web/pages/home.tsx'], prefixes: ['.overview-', '.home-summary-', '.home-kpis', '.home-columns', '.since-looked', '.tell-lead', '.first-time', '.kpi-tile', '.kpi-head', '.kpi-value', '.kpi-sub', '.incident'] },
  { css: 'web/pages/work.css', importers: ['web/pages/work.tsx'], prefixes: ['.work-console', '.work-filters', '.work-table', '.work-search', '.work-link', '.work-group', '.work-row', '.work-replay', '.replay-', '.taste-', '.goal-filters', '.goal-chip', '.goal-tag', '.flow-attention', '.flow-line', '.flow-details', '.flow-fold', '.flow-table', '.caretaker-lines'] },
  { css: 'web/pages/work-details.css', importers: ['web/pages/work-details.tsx'], prefixes: ['.item-page', '.item-meta', '.item-details-fold', '.item-description', '.item-title-full', '.task-header', '.task-cell', '.task-title-row', '.task-pipeline', '.task-tabs', '.task-panel', '.task-evidence', '.task-checks', '.task-diff', '.task-commands', '.trial-shots', '.trial-pair', '.trial-shot', '.criterion-full', '.criterion-mark', '.criterion-met', '.activity-list', '.full-history', '.what-changed', '.lead-decisions', '.where-now', '.pr-button', '.run-log', '.left-list', '.left-step', '.overlap-line'] },
  { css: 'web/pages/goals.css', importers: ['web/pages/goals.tsx', 'web/pages/delegate-goal.tsx'], prefixes: ['.goal-page', '.goal-head', '.goal-summary', '.goal-rows', '.goal-row', '.goal-name', '.goal-facts', '.goal-steps', '.goal-plan-actions', '.outcome-cards', '.play-plan', '.plan-flow', '.plan-arrow', '.plan-box'] },
  { css: 'web/pages/tests.css', importers: ['web/pages/tests.tsx'], prefixes: ['.case-filters', '.case-result', '.case-alarm', '.case-pending', '.test-matrix', '.test-case-list', '.matrix-summary', '.matrix-help', '.coverage-grid', '.coverage-overview', '.coverage-heading', '.outcomes-list', '.outcome-pill', '.freshness-track', '.freshness-seg', '.feature-tiles', '.feature-tile', '.feature-name', '.feature-depth', '.feature-status', '.where-tests-run', '.unbuilt-proofs', '.proof-item', '.proof-criterion', '.flaky-flag', '.run-history', '.run-evidence', '.run-screenshot', '.run-step', '.raw-steps', '.show-more'] },
  { css: 'web/pages/map.css', importers: ['web/pages/map.tsx'], prefixes: ['.map-'] },
  { css: 'web/pages/master.css', importers: ['web/pages/master.tsx'], prefixes: ['.master-tabs', '.master-tabpanel', '.master-messages', '.master-owes', '.master-thread', '.lead-conversation', '.lead-status', '.lead-dot', '.lead-mark', '.lead-heading', '.lead-decision-cards', '.lead-rows', '.lead-product', '.lead-feed', '.lead-entry', '.lead-message', '.lead-name', '.lead-card', '.lead-kind', '.lead-what', '.lead-why', '.lead-actions', '.lead-empty', '.lead-box', '.lead-summary', '.stall-alarm', '.repair-output', '.typed-input'] },
  { css: 'web/pages/settings.css', importers: ['web/pages/settings.tsx'], prefixes: ['.settings-'] },
  { css: 'web/pages/workers.css', importers: ['web/pages/workers.tsx'], prefixes: ['.sessions-table.workers', '.session-view', '.availability'] },
  { css: 'web/pages/fleet.css', importers: ['web/pages/fleet.tsx'], prefixes: ['.agents-table', '.connect-providers', '.available-logins', '.role-launches', '.role-chip', '.status-chip', '.account-diagnostics', '.plan-header', '.plan-name', '.plan-usage', '.usage-bar-', '.usage-window-', '.usage-not-reported', '.spent-summary', '.probe'] },
  { css: 'web/pages/login.css', importers: ['web/pages/login.tsx'], prefixes: ['.login'] },
  { css: 'web/pages/first-run.css', importers: ['web/pages/first-run.tsx'], prefixes: ['.first-run'] },
  { css: 'web/pages/guide.css', importers: ['web/pages/guide.tsx'], prefixes: ['.guide', '.guide-video', '.guide-contents', '.guide-journey', '.guide-figure', '.guide-card', '.guide-flow', '.guide-where', '.guide-panel', '.guide-faq'] },
  { css: 'web/pages/slack.css', importers: ['web/pages/slack.tsx'], prefixes: ['.slack-'] },
  { css: 'web/pages/release.css', importers: ['web/pages/release.tsx'], prefixes: ['.release-form', '.release-page', '.release-history'] },
  { css: 'web/pages/setup.css', importers: ['web/pages/setup.tsx'], prefixes: ['.infra-actions', '.setup-checklist'] },
  { css: 'web/pages/create-work.css', importers: ['web/pages/create-work.tsx'], prefixes: ['.criteria-fields', '.criterion-row'] },
  { css: 'web/pages/product.css', importers: ['web/pages/product.tsx'], prefixes: ['.product-brief'] },
  { css: 'web/pages/human-requests.css', importers: ['web/pages/human-requests.tsx'], prefixes: ['.human-request', '.human-steps', '.human-why', '.human-kind', '.agent-details'] },
  { css: 'web/pages/delivery.css', importers: ['web/pages/delivery.tsx'], prefixes: ['.delivery-page', '.delivery-facts', '.delivery-row', '.delivery-actions'] },
  { css: 'web/scenarios.css', importers: ['web/scenarios.tsx', 'web/releases.tsx'], prefixes: ['.scenario-'] },
];

/** Strip comments and declaration blocks so only CSS selectors remain. */
function extractSelectors(css: string): string {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let out = '';
  let depth = 0;
  let inMediaPrelude = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i]!;
    if (ch === '@' && noComments.slice(i, i + 6) === '@media') inMediaPrelude = true;
    if (ch === '{') {
      if (inMediaPrelude) {
        inMediaPrelude = false;
      } else {
        depth++;
      }
      out += '\n';
    } else if (ch === '}') {
      if (depth > 0) depth--;
      out += '\n';
    } else if (depth === 0 && !inMediaPrelude) {
      out += ch;
    }
  }
  return out;
}

/** Return any page-specific selector prefixes that appear in a shared stylesheet. */
function findPageSelectorsInShared(css: string): string[] {
  const selectors = extractSelectors(css);
  const hits: string[] = [];
  for (const sheet of pageSheets) {
    for (const prefix of sheet.prefixes) {
      const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = prefix.endsWith('-')
        ? new RegExp(`${escaped}[a-z0-9-]+`)
        : new RegExp(`${escaped}(?![a-z0-9_-])`);
      if (pattern.test(selectors)) hits.push(`${prefix} (belongs in ${sheet.css})`);
    }
  }
  return hits;
}

test('unit:page-styles-split — web/style.css keeps only shared tokens and shell, each page imports its own stylesheet, and adding a page-specific selector back to the shared sheet fails', () => {
  const shared = read('web/style.css');
  // Shared tokens and app shell remain in web/style.css (the top bar's rules left it for web/components/top-bar.css, GY-5352).
  assert.match(shared, /:root\{/, 'design tokens stay in web/style.css');
  assert.match(shared, /html\[data-theme='daylight'\]\{/, 'daylight theme tokens stay in web/style.css');
  assert.match(shared, /\.shell-body\{/, 'app shell body stays in web/style.css');

  // Every page stylesheet exists, is non-empty, and is imported by its page.
  for (const sheet of pageSheets) {
    assert.ok(existsSync(join(root, sheet.css)), `${sheet.css} exists`);
    const content = read(sheet.css);
    assert.ok(content.trim().length > 0, `${sheet.css} is non-empty`);
    const basename = sheet.css.split('/').pop()!;
    for (const importer of sheet.importers) {
      const source = read(importer);
      assert.match(source, new RegExp(`import\\s+['"]\\./${basename.replace('.', '\\.')}['"]`), `${importer} imports ./${basename}`);
    }
  }

  // No page-specific selector remains in web/style.css.
  assert.deepEqual(findPageSelectorsInShared(shared), [], 'web/style.css must not contain page-specific selectors');

  // Adding a page-specific selector back to the shared sheet is caught.
  const mutated = `${shared}\n.overview-console .extra{color:var(--text)}\n`;
  const caught = findPageSelectorsInShared(mutated);
  assert.ok(caught.some(entry => entry.startsWith('.overview-')), 'adding a page-specific selector back to web/style.css fails the check');
});

// GY-5352: the top bar (web/components/top-bar.tsx), its status pill, the command palette and the shortcut sheet
// (web/keyboard.tsx) and the version label — the rules parallel UI items changed most, so they left the shared sheet
// for their own. web/main.tsx imports it right after the shared sheet: the cascade position these rules held inside it.
const topBarRules: readonly (readonly [string, RegExp])[] = [
  ['top bar', /header\.main-top-bar\{/], ['status pill', /\.caretaker-pill\{/], ['command palette', /\.palette\{/],
  ['shortcut sheet', /\.shortcuts\{/], ['version label', /\.version-label\{/],
];

test('unit:top-bar-stylesheet — the top bar, status pill, command palette, shortcut sheet and version label rules live in web/components/top-bar.css, imported right after web/style.css, and the shared sheet holds none of them', () => {
  const sheet = read('web/components/top-bar.css'), shared = read('web/style.css');
  for (const [name, rule] of topBarRules) {
    assert.match(sheet, rule, `${name} rules live in web/components/top-bar.css`);
    assert.doesNotMatch(shared, rule, `${name} rules left web/style.css`);
  }
  const sheets = read('web/main.tsx').split('\n').filter(line => /^import '.+\.css';$/.test(line)).map(line => line.slice(8, -2));
  assert.deepEqual(sheets.slice(0, 2), ['./style.css', './components/top-bar.css'], 'the shell imports the top bar sheet right after the shared sheet, the cascade position its rules held');
});

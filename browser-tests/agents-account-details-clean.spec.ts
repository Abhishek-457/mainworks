import { test, expect, type Page } from '@playwright/test';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { emptyRegistry, fleetView, foldObservation, proposedRuntimes, type AgentRegistry } from '../src/model/registry';
import { NOW } from './ui-board';
import { openSignedIn } from './signed-in';
import { openSetting } from './settings-row';

// GY-4761: Settings -> Agents renders one structured 6-column table (Account, Model, Status, Quota,
// Roles, Actions) with compact 'Unpinned' pills, right-aligned actions, no mid-word hostname wraps
// at 1280px, no triple account-name duplication, and raw stderr / file paths / Observed timestamps
// tucked behind a click-to-expand Details row per account.

const hour = 3_600_000, minute = 60_000;
const at = (offset: number) => new Date(NOW + offset).toISOString();
const rawStderr = 'Error: spawn opencode ENOENT at ChildProcess._handle.onexit (node:internal/child_process:285:19)';
const rawSmokeErr = 'stderr: fatal: token rejected 401';

function buildRegistry(): AgentRegistry {
  const doc = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(r => ['claude', 'codex', 'opencode'].includes(r.name)),
    models: [
      { name: 'claude-default', id: null },
      { name: 'codex-default', id: null },
      { name: 'opus', id: 'claude-opus-5' },
      { name: 'glm', id: 'zai/glm-5.3' },
    ],
    accounts: [
      { name: 'claude', runtime: 'claude', model: 'claude-default', credential: { host: 'build-host', home: '/home/operator/.coding_agents/claude' } },
      { name: 'claude-work', runtime: 'claude', model: 'opus', credential: { host: 'build-host', home: '/home/operator/.coding_agents/claude-work' } },
      { name: 'opencode-a', runtime: 'opencode', model: 'glm', credential: { host: 'build-host-1', home: '/home/agent/.coding_agents/opencode-a' } },
      { name: 'codex-out', runtime: 'codex', model: 'codex-default', credential: { host: 'build-host', home: '/home/operator/.coding_agents/codex-out' } },
      { name: 'claude-spent', runtime: 'claude', model: 'opus', credential: { host: 'build-host', home: '/home/operator/.coding_agents/claude-spent' } },
    ],
    roles: [
      { name: 'worker', accounts: ['claude-work', 'claude', 'opencode-a', 'codex-out', 'claude-spent'], concurrency: 4 },
      { name: 'reviewer', accounts: ['claude-work', 'claude'], concurrency: 2 },
      { name: 'master', accounts: ['claude-work'], concurrency: 1 },
    ],
    reason: 'GY-4761 e2e fixture',
  }, { actor: 'coordinator', at: at(-2 * hour) }).registry;

  const byName = (name: string) => doc.accounts.find(a => a.name === name)!;

  foldObservation(byName('claude'), {
    loggedIn: true, state: 'available',
    usage: [{ window: '5h', percent: 18, resetsAt: at(3 * hour) }],
    resetsAt: null, reason: null,
  }, { actor: 'coordinator', at: at(-5 * minute) });

  foldObservation(byName('claude-work'), {
    loggedIn: true, state: 'available',
    usage: [{ window: '5h', percent: 42, resetsAt: at(2 * hour) }, { window: '7d', percent: 68, resetsAt: at(4 * 24 * hour) }],
    resetsAt: null, reason: null,
  }, { actor: 'coordinator', at: at(-3 * minute) });

  foldObservation(byName('opencode-a'), {
    loggedIn: true, state: 'broken',
    usage: [],
    resetsAt: null, reason: rawStderr,
  }, { actor: 'coordinator', at: at(-4 * minute) });
  byName('opencode-a').smoke = { result: 'fail', reason: rawSmokeErr, at: at(-4 * minute), by: 'coordinator' };

  foldObservation(byName('codex-out'), {
    loggedIn: false, state: 'broken',
    usage: [],
    resetsAt: null, reason: 'Not logged in · Please run /login',
  }, { actor: 'coordinator', at: at(-6 * minute) });

  const spentReset = at(2 * 24 * hour + 5 * hour);
  foldObservation(byName('claude-spent'), {
    loggedIn: true, state: 'exhausted',
    usage: [{ window: '7d', percent: 100, resetsAt: spentReset }],
    resetsAt: spentReset, reason: 'weekly window spent', since: at(-2 * minute),
  }, { actor: 'coordinator', at: at(-2 * minute) });

  return doc;
}

async function openAgents(page: Page) {
  await page.clock.setFixedTime(new Date(NOW));
  const view = fleetView(buildRegistry(), NOW);
  await openSignedIn(page, {
    board: true,
    onRoute: (route, path, _url, fallback) => {
      if (path === 'agent-registry') return route.fulfill({ json: view });
      if (path === 'agent-registry/connect/providers') return route.fulfill({
        json: {
          providers: [
            { id: 'claude', label: 'Claude', kind: 'subscription', tier: 'frontier', help: 'Claude subscription' },
            { id: 'chatgpt', label: 'Codex / ChatGPT', kind: 'subscription', tier: 'strong', help: 'ChatGPT subscription' },
          ],
        },
      });
      if (path === 'agent-registry/connect/host-key') return route.fulfill({
        json: { hosts: [{ host: 'build-host', registeredAt: at(-hour) }, { host: 'build-host-1', registeredAt: at(-hour) }] },
      });
      if (path.startsWith('agent-registry/connect')) return route.fulfill({ json: { connects: [], providers: [], hosts: [] } });
      return fallback();
    },
  });
  await expect(page.getByRole('heading', { name: 'Work', level: 1 })).toBeVisible();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true }).click();
  await openSetting(page, 'agents');
  await expect(page.getByRole('main').getByRole('table', { name: 'Accounts at a glance' })).toBeVisible();
}

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }] as const) {
  test(`e2e:agents-account-details-clean — scannable 6-column table, compact Unpinned badge, and expandable diagnostics at ${viewport.width}px`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize(viewport);
    await openAgents(page);

    const main = page.getByRole('main');
    const table = main.getByRole('table', { name: 'Accounts at a glance' });

    // No horizontal overflow at 1280 or 390 px.
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    expect(fits, `no horizontal scroll at ${viewport.width}px`).toBe(true);

    // AC-1: Fixed 6-column table: Account, Model, Status, Quota, Roles, Actions.
    const headers = await table.locator('thead th').allInnerTexts();
    expect(headers).toEqual(['Account', 'Model', 'Status', 'Quota', 'Roles', 'Actions']);

    // No separate 'Account details' prose dump below the table.
    await expect(main.locator('details.more-details > summary', { hasText: 'Account details' })).toHaveCount(0);

    if (viewport.width === 1280) {
      // Action buttons are right-aligned in the Actions column with a consistent right edge across rows.
      const alignment = await table.locator('tbody tr[data-account-row]').evaluateAll(rows =>
        rows.map(row => {
          const td = row.querySelector('td.account-actions') as HTMLElement | null;
          const buttons = td ? [...td.querySelectorAll('button')] : [];
          const tdRect = td?.getBoundingClientRect();
          const lastBtnRect = buttons.at(-1)?.getBoundingClientRect();
          return {
            account: row.getAttribute('data-account-row'),
            hasTd: Boolean(td),
            buttonCount: buttons.length,
            tdRight: tdRect ? Math.round(tdRect.right) : 0,
            btnRight: lastBtnRect ? Math.round(lastBtnRect.right) : 0,
          };
        }),
      );
      for (const entry of alignment) {
        expect(entry.hasTd, `${entry.account} has Actions cell`).toBe(true);
        expect(entry.buttonCount, `${entry.account} has action button(s)`).toBeGreaterThan(0);
        expect(entry.tdRight - entry.btnRight, `${entry.account} actions right-aligned inside Actions cell`).toBeLessThanOrEqual(24);
      }
      const rightEdges = alignment.map(e => e.btnRight);
      expect(Math.max(...rightEdges) - Math.min(...rightEdges), 'action buttons align along the same right edge').toBeLessThanOrEqual(2);

      // Hostnames and account names never wrap mid-word at 1280px.
      const singleLineChecks = await table.locator('[data-account-row] .account-name, [data-account-row] .account-host').evaluateAll(els =>
        els.map(el => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return { text: el.textContent?.trim() ?? '', rects: range.getClientRects().length };
        }),
      );
      expect(singleLineChecks.length).toBeGreaterThan(0);
      for (const item of singleLineChecks) {
        expect(item.rects, `"${item.text}" should stay on one line without mid-word wrap`).toBe(1);
      }
    }

    // AC-2: Unpinned default models show compact 'Unpinned' badge with tooltip, NOT the 28-word boilerplate paragraph.
    const claudeRow = table.locator('[data-account-row="claude"]');
    const unpinnedBadge = claudeRow.locator('[data-default-model]');
    await expect(unpinnedBadge).toBeVisible();
    await expect(unpinnedBadge).toHaveText('Unpinned');
    await expect(unpinnedBadge).toHaveAttribute('title', /default model/i);

    const pinnedRow = table.locator('[data-account-row="claude-work"]');
    await expect(pinnedRow.locator('[data-default-model]')).toHaveCount(0);

    const defaultPageText = await main.innerText();
    expect(defaultPageText).not.toContain('picks its own default model, which may be a free model');
    // Account name is not duplicated three times in a row (e.g. 'claude · claude · claude-default').
    const claudeRowText = (await claudeRow.innerText()).toLowerCase();
    expect(claudeRowText).not.toContain('claude · claude');
    expect(claudeRowText.match(/\bclaude\b/g)?.length ?? 0).toBeLessThan(3);

    // AC-3: Raw stderr, credential file paths, and Observed / 'checked again within 30 minutes' are hidden by default.
    expect(defaultPageText).not.toContain('spawn opencode ENOENT');
    expect(defaultPageText).not.toContain(rawSmokeErr);
    expect(defaultPageText).not.toContain('/home/operator/.coding_agents/claude');
    expect(defaultPageText).not.toContain('/home/agent/.coding_agents/opencode-a');
    expect(defaultPageText).not.toContain('checked again within 30 minutes');
    expect(defaultPageText).not.toMatch(/\bObserved\b/);

    // Clicking the Details toggle on opencode-a expands its diagnostics row with raw stderr, path, and Observed timestamp.
    const opencodeToggle = table.locator('[data-account-details-toggle="opencode-a"]');
    await expect(opencodeToggle).toHaveAttribute('aria-expanded', 'false');
    await opencodeToggle.click();
    await expect(opencodeToggle).toHaveAttribute('aria-expanded', 'true');

    const detailsRow = table.locator('[data-account-details="opencode-a"]');
    await expect(detailsRow).toBeVisible();
    const detailsText = await detailsRow.innerText();
    expect(detailsText).toContain('spawn opencode ENOENT');
    expect(detailsText).toContain('/home/agent/.coding_agents/opencode-a');
    expect(detailsText).toContain('Observed');

    // No horizontal scroll even with details expanded.
    const fitsExpanded = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    expect(fitsExpanded, `no horizontal scroll with details expanded at ${viewport.width}px`).toBe(true);

    // Inverse action: clicking the toggle again collapses the details row.
    await opencodeToggle.click();
    await expect(opencodeToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(detailsRow).toBeHidden();

    // Spent row renders as Spent and shows its reset time once (in status-until, not duplicated in status-note).
    const spentRow = table.locator('[data-account-row="claude-spent"]');
    await expect(spentRow).toHaveAttribute('data-status', 'spent');
    await expect(spentRow.locator('.status-note')).toHaveText('weekly window spent');
    await expect(spentRow.locator('.status-until')).toBeVisible();
    await expect(spentRow.locator('.status-until')).toContainText('back ');

    // Real action buttons: Edit opens Advanced and populates the role editor; no mislabelled Re-login button.
    await expect(table.locator('[data-relogin-account]')).toHaveCount(0);
    await table.locator('[data-change-roles="claude-work"]').click();
    await expect(main.locator('details.advanced')).toHaveAttribute('open', '');
    await expect(main.locator('#role-editor input[name="accounts"]')).toHaveValue(/claude-work/);
  });
}

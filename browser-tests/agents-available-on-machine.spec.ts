import { test, expect, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverHostLogins, fleetRoleHealth, proposeFleet } from '../src/fleet';
import { hostAccountsVariable } from '../src/host-accounts';
import { openLivePlane, signInWithLink } from './signed-in';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { openSetting } from './settings-row';

// e2e:agents-available-on-machine — GY-4785: two installs share a machine four Claude accounts are
// logged in on. The first holds all four; the second holds one. The second install's executor
// reports the machine, and its Agents page lists the other three under Available on this machine
// with their runtime and login state. Add registers one with its login home in one click; nothing
// is added before it.

const MACHINE = 'build-host';
// The executor's coordinator credential: a real token file holds at least 32 characters.
const LOOP = `loop-${'t'.repeat(40)}`;
const others = ['claude-b', 'claude-c', 'claude-d'];

/** A machine four Claude accounts are logged in on, each home as the agent CLI leaves it. */
async function machine(root: string) {
  const directory = join(root, 'coding_agents'), home = join(root, 'home');
  await mkdir(home, { recursive: true });
  for (const name of ['claude-a', ...others]) {
    await mkdir(join(directory, name), { recursive: true });
    await writeFile(join(directory, name, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `${name}-oauth-token`, refreshToken: `${name}-refresh`, expiresAt: Date.now() + 3_600_000 } }), { mode: 0o600 });
  }
  return { directory, home };
}

/** One install's own control plane: the operator signs in, the loop's coordinator credential reports the machine. */
const plane = (context: Parameters<typeof openLivePlane>[0], label: string, repository: string) => openLivePlane(context, label, {
  repository, principals: [{ id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' }, { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: LOOP }],
});

async function post(url: string, token: string, path: string, body: unknown) {
  const response = await fetch(`${url}/api/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify(body),
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

async function openAgents(page: Page, url: string) {
  await signInWithLink(page, url);
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Settings(\s+\d+)?$/ }).click();
  await openSetting(page, 'agents');
  await expect(page.getByRole('heading', { name: 'Accounts', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
}

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`e2e:agents-available-on-machine — the second install's Agents page lists the three Claude accounts logged in on the shared machine that it lacks, and Add registers one at ${viewport.width} px`, async ({ page, context, browser }) => {
    test.setTimeout(150_000);
    await page.setViewportSize(viewport);
    process.env[hostAccountsVariable] = await temporaryDirectory('e2e-agents-available-host');
    const root = await temporaryDirectory('e2e-agents-available');
    const { directory, home } = await machine(root);
    // OpenCode keeps its default login under XDG_DATA_HOME; pin it to the machine's home so discovery sees only the four logins above.
    const previous = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = join(home, '.local', 'share');
    const logins = () => discoverHostLogins({ directory, home, executables: () => false });
    const found = await logins();
    expect(found.map(entry => [entry.name, entry.loggedIn])).toEqual([['claude-a', true], ...others.map(name => [name, true])]);
    const setup = { reason: `Setup proposal from the agent CLIs logged in on ${MACHINE}` };

    // Install alpha holds the whole machine, as master registry propose --apply stores it.
    const neighbour = await browser.newContext();
    const alpha = await plane(neighbour, `agents_available_alpha_${viewport.width}`, 'fixture/alpha');
    try { await post(alpha.url, LOOP, 'agent-registry/apply', { ...proposeFleet(found, MACHINE), ...setup }); }
    finally { await alpha.close(); await neighbour.close(); }

    // Install cortex holds claude-a alone, the one account a fresh install starts with.
    const cortex = await plane(context, `agents_available_cortex_${viewport.width}`, 'fixture/cortex');
    const registry = async () => {
      const document = await fetch(`${cortex.url}/api/agent-registry/document`, { headers: { Authorization: `Bearer ${LOOP}` } }).then(response => response.json());
      return document as { accounts: { name: string; credential: { host: string; home: string | null } }[] };
    };
    try {
      await post(cortex.url, LOOP, 'agent-registry/apply', { ...proposeFleet(found.filter(entry => entry.name === 'claude-a'), MACHINE), ...setup });
      // Its executor reports the machine it shares with alpha, the way its master loop does every few minutes.
      const credentialFile = join(root, 'loop.token');
      await writeFile(credentialFile, `${LOOP}\n`, { mode: 0o600 });
      const health = await fleetRoleHealth({ url: cortex.url, credentialFile, hostId: MACHINE, repository: 'fixture/cortex' }, 'worker', { logins, cacheMs: 0 });
      expect(health?.available).toBe(true);
      expect((await registry()).accounts.map(account => account.name)).toEqual(['claude-a']);

      await openAgents(page, cortex.url);
      const available = page.locator('[data-available-on-machine]');
      await expect(available).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('heading', { name: /^Available on this machine/ })).toBeVisible();
      const listed = available.locator('[data-available-login]');
      await expect(listed).toHaveCount(3);
      for (const [index, name] of others.entries()) {
        await expect(listed.nth(index)).toHaveAttribute('data-available-login', name);
        await expect(listed.nth(index)).toContainText('claude');
        await expect(listed.nth(index)).toContainText('Logged in');
        await expect(listed.nth(index).getByRole('button', { name: 'Add', exact: true })).toBeEnabled();
      }
      const table = page.getByRole('table', { name: 'Accounts at a glance' });
      await expect(table.locator('[data-account-row]')).toHaveCount(1);
      // Nothing was added before the click.
      expect((await registry()).accounts.map(account => account.name)).toEqual(['claude-a']);

      // One click registers claude-b on the real plane with the login home the machine reported; it joins the accounts and leaves the list.
      await listed.nth(0).getByRole('button', { name: 'Add', exact: true }).click();
      await expect(table.locator('[data-account-row="claude-b"]')).toBeVisible({ timeout: 15_000 });
      await expect(table.locator('[data-account-row]')).toHaveCount(2);
      await expect(listed).toHaveCount(2);
      expect((await registry()).accounts.find(account => account.name === 'claude-b')?.credential).toEqual({ host: MACHINE, home: join(directory, 'claude-b') });
      expect((await registry()).accounts.map(account => account.name).sort()).toEqual(['claude-a', 'claude-b']);
      const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
      expect(fits, `no horizontal scroll at ${viewport.width} px`).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous;
      await page.close();
      await cortex.close();
    }
  });
}

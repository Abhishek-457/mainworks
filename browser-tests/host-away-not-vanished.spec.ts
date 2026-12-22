import { test, expect } from '@playwright/test';
import { rename } from 'node:fs/promises';
import { main } from '../src/cli/index';
import { readHostReadings } from '../src/hosts';
import { fakeHosts } from '../tests/helpers/fake-hosts';
import { patchEnv } from '../tests/helpers/env';
import { encodeLoopHosts, loopHostsHeader, loopPresenceHeader } from '../src/model/loop-presence';
import { coordinationViewHeader } from '../src/server/work-view';
import { openLivePlane, signInWithLink } from './signed-in';
import { openSetting } from './settings-row';

for (const width of [390, 1280]) {
  test(`e2e:host-away-not-vanished — missing and stale reports stay Away with their reason at ${width}px`, async ({ page, context }, testInfo) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    const fixture = await fakeHosts(`host-away-${width}`, [{ name: 'box' }]);
    const restore = patchEnv({ PATH: `${fixture.bin}:${process.env.PATH}`, MAINWORKS_CONFIG_HOME: `${fixture.root}/config`, MAINWORKS_PROBE_SAMPLE_SECONDS: '0' });
    const { url, close } = await openLivePlane(context, `host_away_${width}`);
    const report = async (hosts?: Awaited<ReturnType<typeof readHostReadings>>) => {
      const response = await fetch(`${url}/api/work-snapshot`, { headers: {
        Authorization: 'Bearer test-loop', [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '15',
        ...(hosts ? { [loopHostsHeader]: encodeLoopHosts(hosts) } : {}),
      } });
      expect(response.status).toBe(200);
    };
    const row = page.locator('[data-host="gy-compute@box"]');
    const open = async () => {
      await signInWithLink(page, url);
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true }).click();
      await openSetting(page, 'workers');
      await page.getByText('Machine details', { exact: true }).click();
    };
    const checkReason = async () => {
      const response = await fetch(`${url}/api/status`, { headers: { Authorization: 'Bearer test-loop' } });
      const body = await response.json();
      const host = body.hosts.find((h: { host: string }) => h.host === 'gy-compute@box');
      expect(host.away).toBe(true);
      await expect(row).toHaveCount(1);
      await expect(row).toHaveAttribute('data-away', 'true');
      await expect(row.locator('[data-label="State"]')).toHaveText(`Away: ${host.reason}`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      return host.reason as string;
    };
    try {
      await main(['host', 'add', 'gy-compute@box']);
      const ready = await readHostReadings([], { local: 'local' });
      await report(ready);
      await report();
      await open();
      expect(await checkReason()).toContain(ready[1]!.at);
      await rename(fixture.home('box'), `${fixture.home('box')}-away`);
      const failed = await readHostReadings(ready, { local: 'local' });
      expect(failed[1]!.away).toBe(true);
      const old = new Date(Date.now() - 11 * 60_000).toISOString();
      await report(failed.map(h => ({ ...h, at: old })));
      await page.reload();
      await openSetting(page, 'workers');
      await page.getByText('Machine details', { exact: true }).click();
      const reason = await checkReason();
      expect(reason).toContain(old);
      expect(reason).toContain(failed[1]!.reason);
      const closed = page.locator('main details:not([open]) > summary');
      while (await closed.count()) await closed.first().click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath('away.png'), fullPage: true });
      await rename(`${fixture.home('box')}-away`, fixture.home('box'));
      await report(await readHostReadings(failed, { local: 'local' }));
      await page.reload();
      await openSetting(page, 'workers');
      await page.getByText('Machine details', { exact: true }).click();
      await expect(row).not.toHaveAttribute('data-away');
    } finally { await page.close(); await close(); restore(); }
  });
}

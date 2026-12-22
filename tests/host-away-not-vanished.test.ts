import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../src/cli/index.js';
import { readHosts, readHostReadings } from '../src/hosts.js';
import * as hostReports from '../src/hosts.js';
import { fakeHosts } from './helpers/fake-hosts.js';
import { patchEnv } from './helpers/env.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { encodeLoopHosts, loopHostsHeader, loopPresenceHeader } from '../src/model/loop-presence.js';
import { coordinationViewHeader } from '../src/server/work-view.js';

const token = 'host-away-loop-token-xxxxxxxxxxxxxxxx';
let url = '';
useTestStore('host_away_not_vanished', { credentials: [{ id: 'loop', role: 'coordinator', sessionKind: 'ai', token }] }, ctx => { ctx.engine.gitRunner = null; url = ctx.url; });

test('integration:host-away-not-vanished — real probes remain visible when reports stop, become stale, and recover', async t => {
  const fixture = await fakeHosts('host-away-not-vanished', [{ name: 'box' }, { name: 'other' }, { name: 'new' }]);
  patchEnv({ PATH: `${fixture.bin}:${process.env.PATH}`, MAINWORKS_CONFIG_HOME: `${fixture.root}/config`, MAINWORKS_PROBE_SAMPLE_SECONDS: '0' }, t);
  await main(['host', 'add', 'gy-compute@box']);
  await main(['host', 'add', 'gy-compute@other']);
  const report = async (hosts?: Awaited<ReturnType<typeof readHostReadings>>) => apiOk(url, token, 'work-snapshot', { headers: {
    [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '15', ...(hosts ? { [loopHostsHeader]: encodeLoopHosts(hosts) } : {}),
  } });
  const status = async () => (await apiOk(url, token, 'status') as { hosts: Awaited<ReturnType<typeof readHostReadings>> }).hosts;
  const ready = await readHostReadings([], { local: 'local' });
  await report(ready);
  assert.equal((await status()).find(h => h.host === 'gy-compute@box')?.away, false);
  // No host header while the loop cannot finish its host read must not erase its last report.
  await report();
  const missing = (await status()).find(h => h.host === 'gy-compute@box');
  assert.ok(missing, 'configured host must not vanish when the report is missing');
  assert.equal(missing.away, true);
  assert.ok(missing.reason?.includes(ready[1]!.at!));
  assert.match(missing.reason!, /last probe error: none recorded/i);
  // A newly added machine is configured even before its first probe finishes.
  await main(['host', 'add', 'gy-compute@new']);
  await report(hostReports.configuredHostReadings(ready, await readHosts()));
  const never = (await status()).find(h => h.host === 'gy-compute@new');
  assert.equal(never?.away, true);
  assert.equal(never?.reason, 'Last reported never; last probe error: none recorded');
  await report();
  assert.equal((await status()).find(h => h.host === 'gy-compute@new')?.reason, never?.reason,
    'a machine that never reported must not acquire an invented probe time or error');
  // A failed real probe, then that report aging while the loop still polls.
  const { rename } = await import('node:fs/promises');
  await rename(fixture.home('box'), `${fixture.home('box')}-away`);
  const failed = await readHostReadings(ready, { local: 'local' });
  assert.equal(failed[1]!.away, true);
  const lastError = failed[1]!.reason!;
  await report(failed);
  await report(hostReports.configuredHostReadings(failed.filter(h => h.host !== 'gy-compute@box'), await readHosts()));
  const partial = await status();
  const omitted = partial.find(h => h.host === 'gy-compute@box')!;
  assert.equal(omitted.away, true);
  assert.ok(omitted.reason?.includes(failed[1]!.at!));
  assert.ok(omitted.reason?.includes(lastError), 'an omitted probe keeps its last real error');
  assert.equal(partial.find(h => h.host === 'gy-compute@other')?.away, false, 'the reporting machine stays ready');
  const old = new Date(Date.now() - 11 * 60_000).toISOString();
  await report(failed.map(h => ({ ...h, at: old })));
  const aged = await status();
  const stale = aged.find(h => h.host === 'gy-compute@box')!;
  const previouslyReady = aged.find(h => h.host === 'gy-compute@other')!;
  assert.equal(previouslyReady.away, true, 'a formerly ready host is away when its report becomes stale');
  assert.ok(previouslyReady.reason?.includes(old));
  assert.match(previouslyReady.reason!, /last probe error: none recorded/);
  assert.equal(stale.away, true);
  assert.ok(stale.reason?.includes(old));
  assert.ok(stale.reason?.includes(lastError));
  await rename(`${fixture.home('box')}-away`, fixture.home('box'));
  const recovered = await readHostReadings(failed, { local: 'local' });
  await report(recovered);
  assert.equal((await status()).find(h => h.host === 'gy-compute@box')?.away, false);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 121_000 });
  await report(recovered);
  t.mock.timers.reset();
  const expired = (await status()).find(h => h.host === 'gy-compute@box');
  assert.equal(expired?.away, true, 'an expired loop report stays visible');
  assert.match(expired?.reason ?? '', /Last reported .*last probe error: none recorded/);
  t.mock.timers.reset();
  await main(['host', 'remove', 'gy-compute@box']);
  await report(await readHostReadings([], { local: 'local' }));
  assert.equal((await status()).some(h => h.host === 'gy-compute@box'), false, 'explicit removal still removes the host');
});

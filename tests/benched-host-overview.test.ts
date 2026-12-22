import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rename } from 'node:fs/promises';
import { main } from '../src/cli/index.js';
import { benchHost, readHostReadings } from '../src/hosts.js';
import { incidentsFromStatus, type StatusSnapshot } from '../src/model/incidents.js';
import { overviewBottleneck } from '../src/model/overview-bottleneck.js';
import { encodeLoopHosts, loopHostsHeader, loopPresenceHeader } from '../src/model/loop-presence.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { fakeHosts } from './helpers/fake-hosts.js';
import { patchEnv } from './helpers/env.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';

const token = 'benched-host-loop-token-xxxxxxxxxxxxxxx';
let url = '';
useTestStore('benched_host_overview', { credentials: [{ id: 'loop', role: 'coordinator', sessionKind: 'ai', token }] }, ctx => { ctx.engine.gitRunner = null; url = ctx.url; });

test('integration:benched-host-overview — a benched machine reads benched until its return time with its reason; an unreachable one has not answered (GY-5237)', async t => {
  const fixture = await fakeHosts('benched-host-overview', [{ name: 'bench' }, { name: 'gone' }]);
  patchEnv({ PATH: `${fixture.bin}:${process.env.PATH}`, MAINWORKS_CONFIG_HOME: `${fixture.root}/config`, MAINWORKS_PROBE_SAMPLE_SECONDS: '0' }, t);
  await main(['host', 'add', 'gy-compute@bench']);
  await main(['host', 'add', 'gy-compute@gone']);
  const report = async (hosts: Awaited<ReturnType<typeof readHostReadings>>) => apiOk(url, token, 'work-snapshot', { headers: {
    [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '15', [loopHostsHeader]: encodeLoopHosts(hosts),
  } });
  const status = async () => await apiOk(url, token, 'status') as StatusSnapshot;

  // The merge writer benches one machine for a silent shard; the other stops answering SSH.
  const bench = await benchHost('gy-compute@bench', 'shard 3 silent for 5 min with no CPU use or output');
  await rename(fixture.home('gone'), `${fixture.home('gone')}-away`);
  await report(await readHostReadings([], { local: 'local' }));

  const later = Date.now() + 6 * 60_000, until = bench.until.slice(11, 16);
  const served = await status();
  const cards = incidentsFromStatus(served, [], later);
  const benched = cards.find(card => card.broke.includes('gy-compute@bench'));
  const gone = cards.find(card => card.broke.includes('gy-compute@gone'));
  assert.ok(benched, 'the benched machine shows on the Overview');
  assert.equal(benched.kind, 'machine-benched');
  assert.equal(benched.broke, `Test machine gy-compute@bench is benched until ${until}Z: shard 3 silent for 5 min with no CPU use or output.`);
  assert.match(benched.doing, /returns on its own/);
  assert.equal(benched.action, null, 'nothing for the owner to do while it is benched');
  assert.doesNotMatch(benched.broke, /has not answered/);
  assert.ok(gone, 'the unreachable machine shows on the Overview');
  assert.equal(gone.kind, 'machine-away');
  assert.match(gone.broke, /^Test machine gy-compute@gone has not answered for /);

  // The banner names the benched machine as benched, not offline.
  const banner = overviewBottleneck({ hosts: served.hosts?.filter(host => host.host === 'gy-compute@bench') }, [], later);
  assert.equal(banner?.title, 'Test machine benched');
  assert.equal(banner?.next, benched.broke);

  // Past its return time a bench no longer explains it.
  const expired = incidentsFromStatus(served, [], Date.parse(bench.until) + 60_000).find(card => card.broke.includes('gy-compute@bench'));
  assert.equal(expired?.kind, 'machine-away');
});

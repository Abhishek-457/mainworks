import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hostShimDigest, hostShimScript, hostShimVerbs } from '../src/host-shim.js';
import { hostsFile, probeHost } from '../src/hosts.js';
import { patchEnv } from './helpers/env.js';
import { fixtureShim } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { trialE2eHosts } from './helpers/trial-e2e-hosts.js';

// GY-4812 AC-1, AC-2: before a merge trial's first shard on a build machine, the machine runs the serving
// commit's mainworks-host-shim. Its probe names another digest, so the trial sends this release's helper
// over the key it already reaches the machine with, as it sends the image the machine lacks; no sudo, no
// Lead action. On 12-04 worker-east still ran the helper `host add` installed, from before GY-4685's short
// e2e root: its e2e shards sat under the long ~/.mainworks/runs/trial-X/e2e-shard-Y path and their sockets
// failed EINVAL. A machine already on this release's helper is sent nothing, and one that refuses the
// helper keeps its shard: an older helper is capacity, never a fault.

const proof = 'integration:trial-host-shim-refreshed';
/** The verbs a helper spoke before GY-4685 added run-e2e:2, the short e2e root (and GY-4929 run-e2e:3, the e2e CPU weight). */
const beforeGy4685 = hostShimVerbs.filter(verb => !/^run-e2e:[23]$/.test(verb));
const olderDigest = '4812'.repeat(16);
const older = 'gy-compute@older', current = 'gy-compute@current', refusing = 'gy-compute@refusing';
const shortRoot = /^\/mnt\/s-[A-Za-z0-9_]{6}\/c$/;

/** The helper `host add` left on worker-east: this release's script without GY-4685's short e2e root, printing another digest. */
function olderHelper(root: string, signers = join(root, 'mainworks-helper-signers')): string {
  let script = fixtureShim(hostShimScript, root).replaceAll(join(root, 'mainworks-helper-signers'), signers);
  script = script.replace(/^    echo "shim [0-9a-f]{64}"$/m, `    echo "shim ${olderDigest}"`).replace(/^    echo "verbs .*"$/m, `    echo "verbs ${beforeGy4685.join(' ')}"`);
  const endTag = '        release_shares(held_share)\n', start = script.indexOf('        held_share, shard_root = acquire_shares('), end = script.indexOf(endTag, start) + endTag.length;
  assert.ok(start > 0 && end > start, "this release's helper gives an e2e shard a short root");
  return `${script.slice(0, start)}        held_share = acquire_shares(('shards', 'containers'))
        code = launch('bridge' if verb == 'run-e2e' else 'none', [{'{list}': listed, '{records}': records}.get(word, word) for word in argv], held_share=held_share, hot_override=hot_celsius)
        release_shares(held_share)
${script.slice(end)}`;
}

interface ShardRecord { checkout: string }
let fixture: Awaited<ReturnType<typeof trialE2eHosts>>, restoreConfig: () => void, recordFile: string;
before(async () => {
  // The machine's own directory (hosts.json and the helper signing key) is this test's alone.
  restoreConfig = patchEnv({ MAINWORKS_CONFIG_HOME: await temporaryDirectory('gy-4812-config') });
  recordFile = join(await temporaryDirectory('gy-4812-shards'), 'shards.jsonl');
  fixture = await trialE2eHosts('gy-4812-shim', { older: beforeGy4685.join(' '), current: null, refusing: beforeGy4685.join(' ') }, () => ({
    // The shard records its checkout: GY-4685's helper puts it under a short root, an older one under the long run directory.
    'scripts/record-shard.mjs': `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2], JSON.stringify({ checkout: process.cwd() }) + '\\n');
`,
    'e2e/cases/alpha.json': JSON.stringify({ id: 'alpha', title: 'The shard records its root', tags: ['api'], target: 'any', required: false,
      steps: [{ kind: 'command', name: 'record the shard root', run: `node scripts/record-shard.mjs ${recordFile}`, timeoutSeconds: 60 }] }),
  }));
  for (const name of ['older', 'refusing']) {
    // `refusing` trusts no key this machine signs with, so it cannot take the helper.
    await writeFile(join(fixture.hosts.root, `shim-${name}`), olderHelper(fixture.hosts.root, name === 'refusing' ? join(fixture.hosts.root, 'no-signers') : undefined));
    await chmod(join(fixture.hosts.root, `shim-${name}`), 0o755);
  }
});
after(() => { fixture.restore(); restoreConfig(); });

/** Record `target` as the machine's one build machine, as `host add` does. */
const record = async (target: string) => {
  await mkdir(dirname(hostsFile()), { recursive: true });
  await writeFile(hostsFile(), JSON.stringify([{ target, addedAt: '2026-12-02T00:00:00.000Z' }]));
};
const shards = async (): Promise<ShardRecord[]> => existsSync(recordFile) ? (await readFile(recordFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as ShardRecord) : [];
const helperUpdates = async (target: string) => (await fixture.commands(target)).filter(command => command.startsWith('update-shim '));
/** The socket smoke step 84 listens on under its checkout (herdr-home-XXXXXX/.config/herdr/herdr.sock): 108 bytes at most, or listen fails EINVAL. */
const socketUnder = (checkout: string) => join(checkout, 'herdr-home-fo036q/.config/herdr/herdr.sock');

test(`${proof} — a recorded host on an older helper takes this release's helper before its first shard; a host already current is sent nothing; one that refuses keeps its shard`, { timeout: 600_000 }, async () => {
  // worker-east as it stands: recorded with the helper `host add` installed, which gives an e2e shard no short root.
  await record(older);
  const before = await probeHost(older);
  assert.ok(before.ok && before.shim === olderDigest, `the host starts on the older helper: ${JSON.stringify(before)}`);
  assert.ok(!before.verbs?.includes('run-e2e:2'));
  const refreshed = await fixture.trial(undefined, ['e2e:alpha']);
  const alpha = refreshed.result.e2e?.find(entry => entry.case === 'alpha');
  assert.deepEqual([alpha?.executed, alpha?.failed, alpha?.host], [1, 0, older], refreshed.result.logTail);
  const shard = (await shards()).at(-1)!;
  assert.match(shard.checkout, shortRoot, `the shard's checkout sits under the short root only this release's helper gives: ${JSON.stringify(shard)}`);
  assert.ok(Buffer.byteLength(socketUnder(shard.checkout)) <= 107, `a socket under the checkout fits: ${socketUnder(shard.checkout)}`);
  const sent = await fixture.commands(older), firstShard = sent.findIndex(command => /^run-(?:e2e|shard) /.test(command));
  assert.equal((await helperUpdates(older)).length, 1, `the trial sent this release's helper once, for its e2e shard and its test shards: ${JSON.stringify(sent)}`);
  assert.ok(sent.findIndex(command => command.startsWith('update-shim ')) < firstShard, `the helper went before the first shard: ${JSON.stringify(sent)}`);
  const after = await probeHost(older);
  assert.ok(after.ok && after.shim === hostShimDigest, `the host now runs this release's helper: ${JSON.stringify(after)}`);
  assert.ok(after.verbs?.includes('run-e2e:2'));

  // Inverse: a host already on this release's helper is left alone.
  await record(current);
  assert.ok(!existsSync(join(fixture.hosts.home(current), '.mainworks', 'shims', 'mainworks-host-shim-')), 'nothing sits beside the installed helper');
  const left = await fixture.trial(undefined, ['e2e:alpha']);
  const kept = left.result.e2e?.find(entry => entry.case === 'alpha');
  assert.deepEqual([kept?.executed, kept?.failed, kept?.host], [1, 0, current], left.result.logTail);
  assert.match((await shards()).at(-1)?.checkout ?? '', shortRoot, 'its shard runs from the short root as before');
  assert.deepEqual(await helperUpdates(current), [], `a host already current is sent no helper: ${JSON.stringify(await fixture.commands(current))}`);
  assert.equal(existsSync(join(fixture.hosts.home(current), '.mainworks', 'shims', 'mainworks-host-shim-')), false, 'nothing was written beside its installed helper');

  // A host whose helper cannot take the update keeps its shard under the older helper: never a trial fault.
  await record(refusing);
  const refused = await fixture.trial(undefined, ['e2e:alpha']);
  const keptOlder = refused.result.e2e?.find(entry => entry.case === 'alpha');
  assert.deepEqual([keptOlder?.executed, keptOlder?.failed, keptOlder?.host], [1, 0, refusing], refused.result.logTail);
  const offers = await fixture.commands(refusing), offered = offers.filter(command => command.startsWith('update-shim ')).length, shardsRun = offers.filter(command => /^run-(?:e2e|shard) /.test(command)).length;
  assert.deepEqual([offered, shardsRun], [2, 2], `the helper was offered before its e2e shard and again before its test shard: ${JSON.stringify(offers)}`);
  const olderShard = (await shards()).at(-1)!;
  assert.match(olderShard.checkout, /\/hosts\/refusing\/home\/\.mainworks\/runs\/trial-[A-Za-z0-9_]{6,40}\/s-[A-Za-z0-9_]{6}\/c$/, `the shard ran under the older helper, from the long run directory: ${JSON.stringify(olderShard)}`);
  assert.ok(Buffer.byteLength(socketUnder(olderShard.checkout)) > 107, `its sockets no longer fit: ${socketUnder(olderShard.checkout)}`);
  const stillOlder = await probeHost(refusing);
  assert.ok(stillOlder.ok && stillOlder.shim === olderDigest, `the refusing host keeps its helper: ${JSON.stringify(stillOlder)}`);
});

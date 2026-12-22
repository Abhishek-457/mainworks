import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hostsFile } from '../src/hosts.js';
import { localOnlyTrialCaseReason } from '../src/merge-writer/remote-shards.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { recordingCase, trialE2eHosts } from './helpers/trial-e2e-hosts.js';

// GY-5449, GY-5749: a trial's local e2e lane (GY-4880: no build machine named), with a ready build machine,
// runs its cases with no local-only reason on the build machines whatever this machine's load, the least loaded
// first, smoke among them; a case with a local-only reason (a compose, fixture or sandbox tag, another environment
// or a declared secret) always stays here. With no build machine ready every case runs here.

const proof = 'unit:busy-lead-sends-local-lane-to-idle-host';
const repoRoot = join(import.meta.dirname, '..');
const roaming = ['e2e:alpha', 'e2e:beta', 'e2e:smoke'], staying = ['e2e:compose-tag', 'e2e:fixture-tag', 'e2e:sandbox-tag', 'e2e:delta', 'e2e:epsilon'];
const proofs = [...roaming, ...staying];
let fixture: Awaited<ReturnType<typeof trialE2eHosts>>, restoreEnv: () => void;

before(async () => {
  // The lane names no build machine (hosts: []), so the trial finds them in the machine's recorded hosts, as the merge writer's local lane does.
  const home = await temporaryDirectory('gy-5449-config');
  await mkdir(dirname(hostsFile(home)), { recursive: true });
  await writeFile(hostsFile(home), JSON.stringify([{ target: 'gy-compute@a' }, { target: 'gy-compute@b' }]));
  // No heavy-job slots directory: the lane's placement alone, with no build machine's budget (GY-5712 pins that).
  restoreEnv = patchEnv({ MAINWORKS_CONFIG_HOME: home, MAINWORKS_VERIFICATION_SLOTS_DIR: undefined });
  fixture = await trialE2eHosts('gy-5449-busy-lead', { a: null, b: null }, (_port, ranLog) => ({
    'e2e/cases/compose-tag.json': recordingCase('compose-tag', ranLog, { tags: ['api', 'compose'] }),
    'e2e/cases/fixture-tag.json': recordingCase('fixture-tag', ranLog, { tags: ['api', 'fixture'] }),
    'e2e/cases/sandbox-tag.json': recordingCase('sandbox-tag', ranLog, { tags: ['api', 'sandbox'] }),
    'e2e/cases/smoke.json': recordingCase('smoke', ranLog),
  }));
});
after(() => { fixture.restore(); restoreEnv(); });

type Ran = Awaited<ReturnType<typeof fixture.trial>>;
/** Where each of the trial's cases ran: a fake build machine's name, or here. delta and epsilon fail before their step, so they record nothing. */
const places = (ran: Ran) => Object.fromEntries([...roaming, ...staying].map(id => [id, ran.where(id.slice(4))]));
const entry = (ran: Ran, id: string) => ran.result.e2e?.find(item => item.case === id.slice(4));
/** The case runs and step lanes (run-e2e, run-shard) the build machines were asked for since `marks`. */
const e2eAsks = async (marks: Record<string, number>) => (await Promise.all(['a', 'b'].map(async host => (await fixture.commands(host)).slice(marks[host]!).filter(verb => /^(?:run-e2e|run-shard) /.test(verb)).map(verb => `${host}: ${verb.split(' ')[0]}`)))).flat();
const marks = async () => ({ a: (await fixture.commands('a')).length, b: (await fixture.commands('b')).length });

test(`${proof} — whatever this machine's load, a local lane's cases with no local-only reason (smoke too) run on the ready build machines, least loaded first, and every local-only case stays here`, { timeout: 240_000 }, async () => {
  const since = await marks();
  // This machine idle (GY-5749: its load no longer matters). Build machine a: 8 of 8 cores free; b: 2 free.
  const busy = await fixture.trial([], proofs, reading => ({ busy: reading.name.endsWith('@a') ? 0 : 6 }), { e2eOnly: true, thisMachine: { busy: 0 } });
  const where = places(busy);
  assert.deepEqual([where['e2e:alpha'], where['e2e:beta'], where['e2e:smoke']], [['a'], ['b'], ['a']], `each case ran once on a build machine, the first on the least loaded: ${JSON.stringify(where)}\n${busy.result.logTail}`);
  for (const id of roaming) assert.deepEqual([entry(busy, id)?.executed, entry(busy, id)?.failed, entry(busy, id)?.host], [1, 0, `gy-compute@${where[id]![0]}`], `${id}'s record names the machine it ran on: ${JSON.stringify(entry(busy, id))}`);
  for (const id of staying) {
    assert.ok(!where[id].some(place => place !== 'here'), `${id} never ran on a build machine: ${JSON.stringify(where)}\n${busy.result.logTail}`);
    assert.equal(entry(busy, id)?.host, undefined, `${id}'s record names no build machine: ${JSON.stringify(entry(busy, id))}`);
    assert.ok((entry(busy, id)?.executed ?? 0) >= 1 || (entry(busy, id)?.failed ?? 0) >= 1, `${id} ran: ${JSON.stringify(entry(busy, id))}`);
  }
  assert.deepEqual(['compose-tag', 'fixture-tag', 'sandbox-tag'].map(id => where[`e2e:${id}`]), [['here'], ['here'], ['here']], 'the tagged cases ran here');
  assert.match(entry(busy, 'e2e:delta')?.failingStep ?? '', /declared secret FIXTURE_TOKEN is withheld/, 'the secret case fails here as it does on a local lane');
  assert.match(entry(busy, 'e2e:epsilon')?.failingStep ?? '', /environment "staging"/, 'the staging case fails here as it does on a local lane');
  assert.deepEqual(await e2eAsks(since), ['a: run-e2e', 'b: run-e2e'], 'each ready build machine ran its cases in one shard; smoke took no step lane here');
});

test(`${proof} — with no build machine ready, every case runs here and no build machine runs one`, { timeout: 240_000 }, async () => {
  for (const [options, adjust] of [
    [{ e2eOnly: true, thisMachine: { busy: 3 } }, () => ({ away: true })],
    [{ e2eOnly: true, thisMachine: { busy: 3 } }, () => ({ busy: 9 })],
  ] as const) {
    const since = await marks();
    const quiet = await fixture.trial([], proofs, adjust, options);
    const where = places(quiet);
    assert.ok(Object.values(where).every(place => place.length <= 1 && place.every(at => at === 'here')), `every case ran here at most once: ${JSON.stringify(where)}\n${quiet.result.logTail}`);
    assert.deepEqual(await e2eAsks(since), [], `no build machine was asked to run a case: ${JSON.stringify(await e2eAsks(since))} (${JSON.stringify(options)})\n${quiet.result.logTail}`);
    assert.ok(quiet.result.e2e?.length === proofs.length && quiet.result.e2e.every(item => item.host === undefined && ((item.executed ?? 0) >= 1 || (item.failed ?? 0) >= 1)), JSON.stringify(quiet.result.e2e));
  }
});

test(`${proof} — the local-only reasons are compose, fixture, sandbox, another environment and declared secrets; the repository's own cases with one stay here and every other case is hostable`, async () => {
  for (const id of ['fixture-compose-app', 'headless-pinned-binary', 'previews-for-declared-apps']) assert.ok(await localOnlyTrialCaseReason(repoRoot, id), `${id} has a local-only reason`);
  for (const id of ['smoke', 'work-item-intake']) assert.equal(await localOnlyTrialCaseReason(repoRoot, id), null, `${id} has no local-only reason`);
});

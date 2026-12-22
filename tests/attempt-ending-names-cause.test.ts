import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';
import { untilMeasured } from './helpers/api.js';
import { defaultLoginHomeDirs, ensureLoginHomeTokenFile } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import type { Work } from '../src/model.js';

// GY-5232: 173 of 455 Builder attempts in the 24 h to 12:00Z on 2026-12-07 ended "the agent process exited (code 1)
// while its lease was live". Grouped by runtime, account and the run log's last lines:
//  - 112 agy runs printed "login home build-host answered 403: home /home/operator/.gemini/antigravity-cli is outside allowed
//    login homes": the login-home unit was written before agy's folder joined the standard list, so it refused it;
//  - 28 OpenCode runs printed their provider's quota notice (named "ran out of quota" since GY-5124 deployed);
//  - 9 Claude runs reported "Failed to authenticate: OAuth session expired and could not be refreshed" mid-run;
//  - the rest: cursor sign-outs, OpenCode's database mismatch (GY-5154), a Node readline crash.
// Every ending read the same, so none of this showed in the flow. The replays below run each fixed cause through
// the real dispatch, `watch` supervisor and control plane on a real temporary Postgres.
const proof = 'e2e:attempt-ending-names-cause';
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const expired = 'Failed to authenticate: OAuth session expired and could not be refreshed';
const admin = { id: 'fixture-admin', role: 'admin' as const };

async function createItem(workers: HeadlessWorkers, title: string) {
  const created = await workers.api(admin, 'POST', 'work', {
    title, why: 'An ending names its cause.', simplest: 'Read the run log.',
    type: 'chore', priority: 1, criteria: [{ id: 'AC-1', text: 'The worker submits its change.', proofs: ['e2e:create-work-item'] }],
    policy: { checks: ['test'], review: false },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'Replay a code-1 ending' })).status, 200);
  return workers.stored(created.body.id);
}

/** Dispatch the item on ACCOUNT, let its run go on past startup, and wait until it submits or its attempt ends. */
async function run(workers: HeadlessWorkers, work: Work, account: string) {
  const launched = await workers.dispatch(work, startupOn(name => name === account ? join(workers.homes.get(account)!, 'started.json') : null), { accounts: [account], agentName: `ending-cause-${account}` });
  assert.equal(launched.account?.environment, account);
  await writeFile(join(workers.homes.get(account)!, 'release'), '');
  let stored = await workers.stored(work.id);
  for (let n = 0; n < 4000 && stored.lease && stored.submission?.epoch !== 1; n++) { await new Promise(resolve => setTimeout(resolve, 15)); stored = await workers.stored(work.id); }
  return stored;
}
const ending = (work: Work) => work.pipeline?.attempts.find(entry => entry.epoch === 1)?.cause ?? null;
const starts = async (workers: HeadlessWorkers, account: string) => (await readFile(join(workers.homes.get(account)!, 'starts'), 'utf8')).length;

test(`${proof} — the two top code-1 causes no longer end an attempt, a run that still fails on either names it, and lead status groups the endings by cause`, { timeout: 280_000 }, async () => {
  const workers = await headlessWorkers('attempt-ending-cause', 120, 'ending-cause', false);
  // The login home as 12-06's unit served it: every standard folder but agy's ~/.gemini/antigravity-cli.
  const loginUser = join(workers.root, 'login-user'), agyHome = join(loginUser, '.gemini', 'antigravity-cli'), outside = join(workers.root, 'elsewhere');
  for (const dir of [agyHome, outside]) { await mkdir(dir, { recursive: true }); await writeFile(join(dir, 'settings.json'), '{"signedIn":true}'); }
  const tokenFile = join(workers.root, 'login-home.token');
  const { token } = ensureLoginHomeTokenFile(tokenFile);
  const loginHome = await startLoginHomeServer({ host: 'lead', token, home: loginUser, registryHomes: async () => [],
    allowedHomes: defaultLoginHomeDirs(loginUser).filter(dir => !dir.endsWith('antigravity-cli')) });
  // The runtime starts through the real `host login-home run` wrapper, as a Builder under the login home does: it prints the refusal and exits 1 when the home is refused.
  const borrow = (home: string) => `try { execFileSync(process.execPath, [${JSON.stringify(launcher)}, 'host', 'login-home', 'run', '--url', ${JSON.stringify(loginHome.url)}, '--host', 'lead', '--account', 'agy', '--home', ${JSON.stringify(home)}, '--token-file', ${JSON.stringify(tokenFile)}, '--', 'true'], { stdio: ['ignore', 'inherit', 'inherit'] }); } catch { process.exit(1); }`;
  // Claude reports an expired sign-in as an error result and exits 1, its first start after working 11 s (mid-run, as on 12-06); ONCE fails only that start.
  const signIn = (once: boolean) => `const first = fs.readFileSync(home + '/starts', 'utf8').length === 1;
  if (first) await new Promise(resolve => setTimeout(resolve, 11_000));
  if (${once ? 'first' : 'true'}) { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: ${JSON.stringify(expired)}, session_id: 'fixture' })); process.exit(1); }`;
  try {
    await workers.configure([
      { name: 'agy-standard', kind: 'agy', wait: true, afterWait: borrow(agyHome) },
      { name: 'agy-outside', kind: 'agy', wait: true, afterWait: borrow(outside) },
      { name: 'claude-expired-once', kind: 'claude', wait: true, afterWait: signIn(true) },
      { name: 'claude-signed-out', kind: 'claude', wait: true, afterWait: signIn(false) },
    ]);

    // Cause 1 fixed: agy's standard folder is lent though the unit's --home list predates it, and the run submits.
    const agy = await run(workers, await createItem(workers, 'agy borrows its standard login folder'), 'agy-standard');
    assert.equal(agy.submission?.epoch, 1, `the agy run submitted instead of ending: ${ending(agy)}`);
    assert.equal(ending(agy), null);

    // Cause 2 fixed: a sign-in that expired mid-run starts once more, borrows afresh, and the run submits under the same lease.
    const claude = await run(workers, await createItem(workers, 'claude survives an expired sign-in'), 'claude-expired-once');
    assert.equal(claude.submission?.epoch, 1, `the claude run submitted instead of ending: ${ending(claude)}`);
    assert.equal(ending(claude), null);
    assert.equal(await starts(workers, 'claude-expired-once'), 2, 'the runtime started once more');

    // A run that still fails on either cause ends naming it.
    const refused = await run(workers, await createItem(workers, 'agy refused a home outside every root'), 'agy-outside');
    const refusedCause = `Watch supervisor ended attempt 1: the agent process exited (code 1) while its lease was live: login home lead answered 403: home ${outside} is outside allowed login homes`;
    assert.equal(ending(refused), refusedCause);
    const signedOut = await run(workers, await createItem(workers, 'claude stays signed out'), 'claude-signed-out');
    const signedOutCause = `Watch supervisor ended attempt 1: the agent process exited (code 1) while its lease was live: ${expired}`;
    assert.equal(ending(signedOut), signedOutCause);
    assert.equal(await starts(workers, 'claude-signed-out'), 2, 'one fresh start, then the attempt ends');

    // lead status reads the flow route: its endings group by cause.
    const flow = { status: 200, body: await untilMeasured(() => workers.api(admin, 'GET', 'flow')) };
    const endings = flow.body['6h'].endings as { reason: string; count: number; keys: string[] }[];
    assert.deepEqual(endings.filter(entry => /exited \(code 1\)/.test(entry.reason)).sort((a, b) => a.reason.localeCompare(b.reason)), [
      { reason: signedOutCause.replace(/^Watch supervisor ended attempt 1: /, ''), count: 1, keys: [signedOut.key] },
      { reason: refusedCause.replace(/^Watch supervisor ended attempt 1: /, ''), count: 1, keys: [refused.key] },
    ]);
  } finally { await loginHome.close(); await workers.stop(); }
});

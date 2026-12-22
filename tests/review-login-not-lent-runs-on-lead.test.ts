// GY-5447: when the login home will not lend the reviewer account to a build machine, the review
// runs on the Lead and posts its verdict instead of being sent remote and exiting with none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LoginUnavailableError } from '../src/login-home.js';
import { loadMasterConfig } from '../src/master/config.js';
import { launchReview, readReviewLedger } from '../src/reviewer.js';
import { spawnHeadless, type HeadlessExec } from '../src/headless-session.js';
import { liveRun } from '../src/runner/registry.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { now, runGit, useProductReviewFixture } from './helpers/product-review-fixture.js';

const proof = 'unit:review-login-not-lent-runs-on-lead';
const buildHost = 'gy-compute@worker-west';

const fx = useProductReviewFixture('review-login-not-lent', {
  files: { 'README.md': 'Spec.\n' },
  headFiles: { 'feature.ts': 'export const ok = true;\n' },
  browserTool: false,
  worktreeRoot: 'mainworks',
  proof,
  criterionText: 'Review runs when the login is not lent',
  file: 'feature.ts',
  fileStatus: 'added',
  profile: { name: 'reviewer-claude', agentName: 'review-claude-1', kind: 'claude', agentArgs: [] },
});

async function enableLoginHomeHandover() {
  const tokenFile = join(await temporaryDirectory('review-login-not-lent-token'), 'login-home.token');
  await writeFile(tokenFile, `${'t'.repeat(64)}\n`, { mode: 0o600 });
  const path = join(fx.root, '.mainworks', 'master.json');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.loginHome = { url: 'http://127.0.0.1:9', tokenFile };
  await writeFile(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  return tokenFile;
}

function reviewItem(key: string) {
  return fx.item(key, fx.head, {
    autoDispatch: {
      review: { id: `req-${key}`, kind: 'review', provider: 'github', sha: fx.head, baseSha: fx.base, policyRevision: 1, pr: 7, state: 'requested', requestedAt: now(), reason: 'review needed' },
      producers: [], history: [],
    },
  });
}

/** Stand-in reviewer: APPROVE locally; on a build-machine hand-over, exit as the login-home 409 does. */
function reviewerExec(options: { refuseRemote: boolean; places: Array<string | null> }): HeadlessExec {
  return async (_command, args, spawnOptions) => {
    const hostAt = args.findIndex((word, index) => word === 'host' && args[index + 1] === 'session');
    const remote = hostAt >= 0;
    options.places.push(remote ? String(args[hostAt + 2] ?? buildHost) : null);
    if (remote && options.refuseRemote) {
      const error = Object.assign(new Error(`Preparing ${buildHost} ... login home build-host answered 409: claude-b has a live session outside the lease on build-host (pid 1); its login is not lent to another host until that session ends`), { exitCode: 1 });
      throw error;
    }
    const scratch = await temporaryDirectory('review-login-not-lent-standin');
    const script = join(scratch, 'claude.mjs');
    const verdict = JSON.stringify({ verdict: 'APPROVE', body: `Reviewed head ${fx.head} against base ${fx.base}. AC-1 met.`, findings: [] });
    await writeFile(script, `console.log(${JSON.stringify(verdict)});\n`);
    return spawnHeadless(process.execPath, [script], spawnOptions);
  };
}

test(`${proof} — AC-1: with a build machine free and the login home refusing to lend, the review runs on the Lead and posts its verdict`, { timeout: 60_000 }, async () => {
  await enableLoginHomeHandover();
  const work = await fx.insert(reviewItem('GY-5447'));
  const places: Array<string | null> = [];
  const checks: { remote?: boolean; account?: string; home: string }[] = [];
  const launched = await launchReview(fx.root, work, 'reviewer-claude', [], now(), {
    run: runGit,
    headless: reviewerExec({ refuseRemote: true, places }),
    headlessStartupMs: 50,
    requestId: `req-${work.key}`,
    sessionHost: async () => buildHost,
    loginHomeCheck: async (loginHome, ask) => {
      checks.push({ home: loginHome.home, remote: ask?.remote, account: ask?.account ?? loginHome.account });
      if (ask?.remote) throw new LoginUnavailableError(`login home ${loginHome.host} answered 409: ${loginHome.account} has a live session outside the lease on ${loginHome.host}; its login is not lent to another host until that session ends`);
    },
  });
  await until(async () => {
    const record = (await readReviewLedger(fx.root)).reviews.find(entry => entry.id === launched.review);
    return !!record && !liveRun(record.agentName) && (!!record.verdict || record.state !== 'pending');
  }, 'the Lead review to post a verdict', 30_000, 25);
  const record = (await readReviewLedger(fx.root)).reviews.find(entry => entry.id === launched.review)!;
  assert.equal(record.verdict?.state, 'APPROVED', record.resolution ?? 'no verdict');
  assert.deepEqual(places, [null], 'the run stayed on the Lead; it was not sent to the build machine');
  assert.ok(checks.some(entry => entry.remote === true), 'reviewer-launch asked the login-home seam whether the account may be lent');
  assert.equal((await loadMasterConfig(fx.root)).loginHome?.url, 'http://127.0.0.1:9');
});

test(`${proof} — AC-2: with the login lendable, the review still runs on the build machine`, { timeout: 60_000 }, async () => {
  await enableLoginHomeHandover();
  const work = await fx.insert(reviewItem('GY-5448'));
  const places: Array<string | null> = [];
  const checks: boolean[] = [];
  const launched = await launchReview(fx.root, work, 'reviewer-claude', [], now(), {
    run: runGit,
    headless: reviewerExec({ refuseRemote: false, places }),
    headlessStartupMs: 50,
    requestId: `req-${work.key}`,
    sessionHost: async () => buildHost,
    loginHomeCheck: async (_loginHome, ask) => {
      checks.push(ask?.remote === true);
    },
  });
  await until(async () => {
    const record = (await readReviewLedger(fx.root)).reviews.find(entry => entry.id === launched.review);
    return !!record && !liveRun(record.agentName) && (!!record.verdict || record.state !== 'pending');
  }, 'the build-machine review to post a verdict', 30_000, 25);
  const record = (await readReviewLedger(fx.root)).reviews.find(entry => entry.id === launched.review)!;
  assert.equal(record.verdict?.state, 'APPROVED', record.resolution ?? 'no verdict');
  assert.deepEqual(places, [buildHost], 'the run went to the build machine when the login was lendable');
  assert.ok(checks.includes(true), 'reviewer-launch still asked the login-home seam before choosing the build machine');
});

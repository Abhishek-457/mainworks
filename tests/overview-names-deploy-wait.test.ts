// GY-5148: on 12-06 the Overview's release line said 'Fix the release check on main' while the release
// check was green and the verified commit 9d6a7a7 waited half an hour in the deploy watch, and the Lead
// was woken with the same line. While a verified deploy waits, the release line now names that wait and
// its holder. A red release check, held on a failed batch, stays the thing to fix.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Principal } from '../src/model.js';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { restartWouldKill } from '../src/cli/upgrade.js';
import { controlPlaneRecordPath, deployOnce, deployRecordPath, readControlPlaneRecord, writeControlPlaneRecord } from '../src/deploy-watch.js';
import { bottleneckWake } from '../src/model/overview-bottleneck.js';
import { takeIdleSlot } from '../src/master/verification-slots.js';
import { updateReviewLedger, type ReviewRecord } from '../src/reviewer.js';
import HomePage from '../web/pages/home.js';
import { apiOk } from './helpers/api.js';
import { dashboard } from './helpers/dashboard-fixture.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { gitRepo } from './helpers/git-repo.js';
import { test } from './helpers/loop-state.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40), minute = 60_000, repository = 'owner/project';
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const token = `overview-deploy-wait-${'x'.repeat(32)}`;
let url = '';
useTestStore('overview-names-deploy-wait', { credentials: [{ ...operator, token }] }, ctx => { url = ctx.url; });

const visibleText = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const banner = (html: string) => /data-overview-alert[^>]*>(.*?)<\/button>/s.exec(html)?.[1] ?? null;
// GY-5388: with no deploy wait, the line names what the release check is doing: here still running the next batch.
const stillRunning = 'The release check is still running; finished work goes live once it passes';
const launchingReview = (root: string): ReviewRecord => ({
  id: randomUUID(), key: 'GY-1', pr: 1, sha: a, baseSha: a, policyRevision: 1, profile: 'reviewer', agentName: 'reviewer-1', pane: null, sessionDirectory: root,
  requestedAt: new Date().toISOString(), tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), state: 'pending', launching: true, product: true,
});

test('integration:overview-names-deploy-wait — while a verified deploy waits, the Overview\'s release line names the wait and its holder and the Lead is woken with it; a held release check or a stopped watch names the release check\'s own cause again', async () => {
  // The install's checkout: the release check verified b 31 minutes ago and has the next batch in flight, so a release stands delayed.
  const base = await temporaryDirectory('overview-names-deploy-wait');
  const { root } = await gitRepo({ root: await temporaryDirectory('checkout', base) });
  const slots = await temporaryDirectory('slots', base);
  const since = new Date(Date.now() - 31 * minute).toISOString();
  const gate = { ...bootstrapGate(repository, a), verified: b, verifiedAt: since, inFlight: { tip: c, startedAt: since } };
  await writeGateRecord(gateRecordPath(root), gate);
  const restore = pointRepositoryRoot(root);
  // A Builder trial check's local part runs on this machine, so the deploy watch holds the verified tip for it: its real pass writes the wait.
  const check = await takeIdleSlot(slots, 'builder trial check GY-5104', repository, undefined, 10);
  const restarts: string[] = [];
  const ports = deployPorts(b, a, { settling: () => restartWouldKill(root, repository, slots), restart: async commit => { restarts.push(commit); } });
  const pass = () => deployOnce(deployRecordPath(root), ports, () => {}, repository);
  const controlFile = controlPlaneRecordPath(root);
  const overview = async () => {
    const status = await apiOk(url, token, 'status');
    return { status, html: renderToStaticMarkup(createElement(HomePage, dashboard({ work: [], status, observedAt: Date.now(), board: null }))) };
  };
  const next = async () => (await overview()).status.bottleneck.next;
  const waitsFor = `Deploy of ${b.slice(0, 12)} waits for builder trial check GY-5104, up to 30 min`;
  const waitsForReview = `Deploy of ${b.slice(0, 12)} waits for a review being launched, up to 30 min`;
  try {
    assert.equal(await next(), stillRunning, 'no deploy waits yet');

    assert.equal(await pass(), 'unchanged', 'the deploy waits for the check on this machine');
    assert.deepEqual(restarts, []);
    const waited = await overview();
    assert.equal(waited.status.bottleneck.title, 'Release delayed');
    assert.equal(waited.status.bottleneck.next, waitsFor);
    assert.match(visibleText(banner(waited.html) ?? ''), /^Release delayed · 3[12]m Lead · 0 affected ›$/);
    assert.doesNotMatch(waited.html, /Fix the release check/, 'the Overview does not blame the release check for a deploy wait');
    // The Lead is woken with the same line.
    const wake = bottleneckWake(waited.status.bottleneck, Date.now());
    assert.ok(wake?.includes(`Next action: ${waitsFor}.`), wake ?? 'no wake');

    // The line names whichever holder the pass waits for: here a product review's launch.
    check.release();
    await updateReviewLedger(root, ledger => { ledger.reviews.push(launchingReview(root)); });
    assert.equal(await pass(), 'unchanged', 'the deploy waits for the review being launched');
    assert.equal(await next(), waitsForReview);

    // The next batch fails and the release check is held: that is the thing to fix, whatever the deploy waits for.
    await writeGateRecord(gateRecordPath(root), { ...gate, held: { tip: c, reason: 'the batch failed its test check', at: since } });
    assert.equal(await next(), 'the batch failed its test check');
    await writeGateRecord(gateRecordPath(root), gate);
    assert.equal(await next(), waitsForReview);

    // The deploy watch stopped passing 11 minutes ago: its wait may be long over, so the Overview no longer names it.
    await writeControlPlaneRecord(controlFile, { ...readControlPlaneRecord(controlFile)!, lastPassAt: new Date(Date.now() - 11 * minute).toISOString() });
    assert.equal(await next(), stillRunning);

    // The next pass writes the wait again and it still stands, then the launch settles: the tip deploys and the wait is gone.
    assert.equal(await pass(), 'unchanged');
    assert.equal(await next(), waitsForReview);
    await updateReviewLedger(root, ledger => { delete ledger.reviews[0]!.launching; });
    assert.equal(await pass(), 'deployed');
    assert.deepEqual(restarts, [b]);
    assert.equal(readControlPlaneRecord(controlFile)?.waiting ?? null, null);
    assert.equal(await next(), stillRunning);
  } finally { check.release(); restore(); }
});

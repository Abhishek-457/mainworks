// GY-5148: while a verified deploy waits for work the restart would kill, the Overview's release line names that
// wait and its holder. The line comes from the wait a deploy pass records; another wait (an install following
// Mainworks's verified builds, a restart waiting for the image lock) or a watch that stopped passing names nothing.
import assert from 'node:assert/strict';
import { deployWaitLine, settleWait, updateNowPath, updateWait, type ControlPlaneRecord } from '../src/deploy-watch.js';
import { test } from './helpers/loop-state.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const a = 'a'.repeat(40), b = 'b'.repeat(40), minute = 60_000;

test('unit:deploy-wait-line — the wait a deploy pass records for work the restart would kill becomes the release line; other waits, no wait and a watch that stopped passing name nothing', async () => {
  const root = await temporaryDirectory('deploy-wait-line'), nowFile = updateNowPath(root);
  const now = Date.now();
  const watch = async (waiting: ControlPlaneRecord['waiting'], lastPassAt = new Date(now - minute).toISOString()): Promise<ControlPlaneRecord> =>
    ({ commit: b, checkedAt: null, updatedAt: null, verified: b, verifiedSeenAt: null, failedStep: null, failedReason: null, failedAt: null, waiting, lastPassAt, at: lastPassAt });
  const line = `Deploy of ${b.slice(0, 12)} waits for`;
  assert.equal(deployWaitLine(await watch(await settleWait(b, { settling: async () => 'builder trial check GY-5104 is running' }, null, nowFile)), now), `${line} builder trial check GY-5104, up to 30 min`);
  assert.equal(deployWaitLine(await watch(await settleWait(b, { settling: async () => 'a review is being launched' }, null, nowFile)), now), `${line} a review being launched, up to 30 min`);
  // A pass that takes the tip records no wait.
  assert.equal(await settleWait(b, { settling: async () => null }, null, nowFile), null);
  assert.equal(deployWaitLine(await watch(null), now), null, 'no wait stands');
  // An install following Mainworks's verified builds waits by another rule; a restart waiting for the image lock is no settling wait.
  assert.equal(deployWaitLine(await watch(await updateWait(b, a, { busy: async () => 'a review is running' }, { ...await watch(null), updatedAt: new Date(now - 20 * minute).toISOString() }, nowFile)), now), null);
  assert.equal(deployWaitLine(await watch({ tip: b, since: new Date(now).toISOString(), reason: "Waits for another install's image build to finish" }), now), null);
  // A watch that stopped passing 10 minutes ago: its wait may be long over.
  assert.equal(deployWaitLine(await watch(await settleWait(b, { settling: async () => 'a review is being launched' }, null, nowFile), new Date(now - 10 * minute).toISOString()), now), null);
  assert.equal(deployWaitLine(null, now), null, 'no record');
});

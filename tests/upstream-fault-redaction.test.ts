import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listen } from './helpers/http-server.js';
import { controlPlaneStep, controlPlaneUpgradeItem, upstreamFiler, redactUpstreamFault } from '../src/daemon/control-plane.js';
import { controlPlaneRecordPath, writeControlPlaneRecord } from '../src/deploy-watch.js';
import { loopFixture } from './helpers/loop-fixture.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { mainworksRepository } from '../src/release.js';

// Existing restart-failure diagnostic, extended with synthetic second-install identities.
const reason = 'restart failed: demo-team/api-backend GY-42: Fix customer invoices; account billing-codex on billing-host: EACCES /home/billing/code/api-backend/.mainworks/worktrees/GY-42-1; /srv/worktrees/GY-42-1: the server did not come back';

test('unit:upstream-fault-redaction — upstream filing removes second-install identities and retries a refused write; own-install reports stay unchanged', async t => {
  for (const repository of ['demo-team/api-backend', mainworksRepository]) {
    const root = await temporaryDirectory('upstream-fault-redaction');
    const record = { commit: 'b'.repeat(40), verified: 'c'.repeat(40), failedStep: 'restart', failedReason: reason, checkedAt: null, updatedAt: null, verifiedSeenAt: null, failedAt: null, at: new Date().toISOString() };
    await writeControlPlaneRecord(controlPlaneRecordPath(root), record);
    const sent: ReturnType<typeof controlPlaneUpgradeItem>[] = [];
    const { port } = await listen((request, response) => {
      assert.equal(request.url, '/api/work');
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        sent.push(JSON.parse(body));
        response.writeHead(sent.length === 1 ? 503 : 201).end(JSON.stringify({ key: 'GY-999' }));
      });
    }, t);
    const credentialFile = join(root, 'upstream.token');
    await writeFile(credentialFile, 'u'.repeat(40), { mode: 0o600 });
    const { config, state, effects } = loopFixture({
      config: { repository, hostId: 'billing-host', environments: [{ name: 'billing-codex', kind: 'codex', home: '/home/billing' }] },
      effects: {
        mergeWriter: mergeWriterReadsFixture({ gate: { root, repository } }),
        fileUpstream: upstreamFiler({ url: `http://127.0.0.1:${port}`, credentialFile }),
      },
    });
    const cycle = { config, state, effects, clock: Date.now(), log: () => {}, snapshot: { work: [workFixture({ key: 'GY-42', title: 'Fix customer invoices' })], now: new Date().toISOString() } };
    const realFaultLine = "The master loop's dispatch step on the install for owner/game ran past its cycle timeout.";
    assert.equal(redactUpstreamFault(realFaultLine, { ...config, repository: 'owner/game' }), "The master loop's dispatch step on the install for [repository] ran past its cycle timeout.");
    await controlPlaneStep(cycle, ['dispatch']);
    assert.equal(state.actions['loop-step-stall:dispatch']?.state, 'failed');
    await controlPlaneStep({ ...cycle, clock: cycle.clock + 3_600_001 }, ['dispatch']);
    assert.equal(state.actions['loop-step-stall:dispatch']?.state, 'done');
    const upgrade = sent.find(item => item.faultKey === 'control-plane-upgrade:restart')!;
    if (repository === mainworksRepository) {
      assert.deepEqual(upgrade, controlPlaneUpgradeItem(record));
    } else {
      const payload = JSON.stringify(sent);
      for (const identifier of ['demo-team', 'api-backend', 'GY-42', 'Fix customer invoices', 'billing-codex', 'billing-host', '/home/billing', '/srv/worktrees']) assert.ok(!payload.includes(identifier), `leaked ${identifier}: ${payload}`);
      assert.match(upgrade.description, /restart failed:.*EACCES.*the server did not come back/);
      assert.equal(upgrade.faultKey, 'control-plane-upgrade:restart');
      assert.match(sent[0]!.description, /dispatch step/);
    }
  }
});

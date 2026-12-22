import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fleetCommand } from '../src/cli/master/fleet.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { loadStoredMasterConfig } from '../src/master/config.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { plannerE2eWorld } from './helpers/planner-fixture.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-3890: on a running test install with planner=off and an empty board for an hour,
// no planner draft is filed and master status shows the planner as off with who set it.
test('e2e:planner-switch — running test install with planner=off and an empty board for an hour files no planner draft', { timeout: 120_000 }, async () => {
  const plannerOutput = JSON.stringify([
    { title: 'Unwanted draft', why: 'Should never be filed when planner=off.', simplest: 'Not filed.' },
  ]);
  const p = await plannerE2eWorld('planner-switch', {
    lockAgoMinutes: 60,
    stallAgoMinutes: 60,
    plannerOutput,
  });
  try {
    const { root: installRoot } = await gitRepo({ label: 'planner-switch-install' });
    mkdirSync(join(installRoot, '.mainworks'), { recursive: true });
    const baseConfig = loopConfig({
      ...p.world.config,
      credentialFile: p.credentialFile,
      cliPath: resolve('bin/mainworks.mjs'),
      workers: p.workers,
      operatorAgent: { id: 'master-operator-agent', credentialFile: p.operatorCredentialFile },
    });
    const masterConfigPath = join(installRoot, '.mainworks', 'master.json');
    writeFileSync(masterConfigPath, JSON.stringify(baseConfig, null, 2));
    chmodSync(masterConfigPath, 0o600);

    // Turn planner off through master config with the operator-agent identity.
    await fleetCommand({
      id: 'config',
      args: ['planner=off'],
      root: installRoot,
      master: baseConfig,
      print: (value: unknown) => value,
      coordinator: { actor: { id: 'mainworks-master-app' } },
    } as never);
    const config = await loadStoredMasterConfig(installRoot);

    // Run cycles across a full hour with an empty board.
    for (let elapsedMinutes = 0; elapsedMinutes <= 60; elapsedMinutes += 15) {
      await p.cycle(p.now + elapsedMinutes * 60_000, config);
    }

    const snapshot = await p.masterApi('work-snapshot');
    const plannerInvocations = p.invocations();
    assert.equal(plannerInvocations, 0, 'planner never launched while planner=off');
    assert.equal(snapshot.work.length, 0, 'no planner draft was filed during an hour on an empty board');

    const report = await masterStatusReport(
      installRoot,
      config,
      path => p.masterApi(path),
      async (command, args) =>
        isHerdrCommand(command)
          ? herdrSubcommand(args)[1] === 'list'
            ? JSON.stringify({ agents: [] })
            : ''
          : `${p.world.base}\n`,
    );
    assert.equal((report as any).planner?.on, false, 'master status shows planner as off');
    assert.equal((report as any).planner?.by, 'master-operator-agent', 'master status names who set planner=off');
  } finally {
    await p.close();
  }
});

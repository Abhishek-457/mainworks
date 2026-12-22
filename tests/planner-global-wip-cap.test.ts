import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Work } from '../src/model.js';
import { plannerPrompt } from '../src/daemon/planner.js';
import { loadMasterConfig, masterSettingsFromArgs } from '../src/master/config.js';
import { makeWork as sharedMakeWork, plannerCycleFixture, plannerMasterConfig, plannerMasterStatus } from './helpers/planner-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'integration:planner-global-wip-cap';
const start = Date.parse('2026-12-04T10:00:00Z');

const makeWork = (key: string, overrides: Partial<Work> = {}) => sharedMakeWork(key, overrides, start);

const makeOpenBacklog = (count: number, readyCount = 2): Work[] =>
  Array.from({ length: count }, (_, i) => {
    const num = 5000 + i;
    const isReady = i < readyCount;
    return makeWork(`GY-${num}`, {
      title: `Open backlog item ${i + 1}`,
      stage: 'backlog',
      ready: isReady,
      criteria: isReady ? [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] : [],
    });
  });

const makeDoneItems = (count: number): Work[] =>
  Array.from({ length: count }, (_, i) =>
    makeWork(`GY-${4000 + i}`, {
      title: `Done item ${i + 1}`,
      stage: 'done',
      ready: false,
    }),
  );

const singleDraftOutput = JSON.stringify([
  { title: 'High-leverage item', why: 'Improves merge flow.', simplest: 'Smallest targeted change.' },
]);

test(`${proof} — the planner runs with any number of open items and passes every open item to its prompt`, async () => {
  const f = await plannerCycleFixture({
    label: 'planner-no-wip-cap',
    repository: 'owner/planner-no-wip-cap',
    start,
    work: [...makeOpenBacklog(30, 0), ...makeDoneItems(5)],
    workers: 4,
    plannerOutput: singleDraftOutput,
  });
  await f.cycle();
  assert.equal(f.prompts.length, 1, 'launches planner with 30 open items and a free builder');
  assert.equal(f.createdPayloads.length, 1, 'files its draft');
  for (let i = 0; i < 30; i++) assert.ok(f.prompts[0]!.includes(`GY-${5000 + i}: Open backlog item ${i + 1}`), `prompt includes open item ${i + 1} of 30`);
  const status = await plannerMasterStatus(f.config, f.state, f.work(), f.now());
  assert.doesNotMatch(JSON.stringify(status), /exceeds cap/, 'status never shows a cap');
});

test(`${proof} — an older master.json carrying the retired plannerWipCap loads and drops it`, async () => {
  const scratch = await temporaryDirectory('planner-wip-cap-retired');
  const repo = join(scratch, 'repo');
  await mkdir(join(repo, '.mainworks'), { recursive: true });
  await gitRepo({ root: repo });
  const credentialFile = join(scratch, 'coordinator.token');
  await writeFile(credentialFile, 'coordinator-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const config = plannerMasterConfig(repo, { repository: 'owner/planner-wip-cap-retired', workers: 4, credentialFile, cliPath: resolve('bin/mainworks.mjs') });
  await writeFile(join(repo, '.mainworks', 'master.json'), JSON.stringify({ ...config, run: { ...config.run, plannerWipCap: 5 } }, null, 2));
  const loaded = await loadMasterConfig(repo);
  assert.equal((loaded.run as Record<string, unknown>).plannerWipCap, undefined, 'the retired cap is dropped on load');
  assert.throws(() => masterSettingsFromArgs(['plannerWipCap=5']), /never plannerWipCap/, 'the cap can no longer be set');
});

test(`${proof} — plannerPrompt passes all open item keys/titles (121 items) rather than truncating at 20, and compactly bounds long titles and extreme backlogs`, () => {
  const open121 = Array.from({ length: 121 }, (_, i) => `GY-${6000 + i}: Open backlog task number ${i + 1}`);
  const prompt121 = plannerPrompt({ brief: 'Keep flow steady.', flow6h: null, openTitles: open121, now: start });
  for (const entry of open121) {
    assert.ok(prompt121.includes(`- ${entry}`), `prompt includes ${entry}`);
  }

  // Multiline and overly long titles are compacted onto a single bounded line.
  const longTitle = `GY-7001: ${'very long title '.repeat(20)}\nsecond line`;
  const promptLong = plannerPrompt({ brief: 'Keep flow steady.', flow6h: null, openTitles: [longTitle], now: start });
  const openLine = promptLong.split('\n').find(line => line.startsWith('- GY-7001:'));
  assert.ok(openLine, 'long open item is present');
  assert.ok(openLine!.length <= 122, `long open item is compactly bounded (got ${openLine!.length} chars)`);
  assert.ok(openLine!.endsWith('…'), 'truncated long open title ends with ellipsis');

  // Extreme backlog (400 long items) stays compactly bounded with a summary tail.
  const open400 = Array.from({ length: 400 }, (_, i) => `GY-${8000 + i}: ${'x'.repeat(100)}`);
  const prompt400 = plannerPrompt({ brief: 'Keep flow steady.', flow6h: null, openTitles: open400, now: start });
  const sectionStart = prompt400.indexOf('Currently open items (do not duplicate):');
  assert.ok(sectionStart >= 0, 'open items heading is present');
  const openSection = prompt400.slice(sectionStart);
  assert.ok(openSection.length <= 26_000, `extreme open section stays compactly bounded (got ${openSection.length} chars)`);
  assert.match(openSection, /more open items/, 'extreme backlog notes remaining open items count');
});

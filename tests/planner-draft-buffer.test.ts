import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Work } from '../src/model.js';
import { duplicateTitleCode, RefusedResponse } from '../src/model/refusal.js';
import { loadMasterConfig, masterSettingsFromArgs, saveMasterSettings } from '../src/master/config.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import {
  makeWork as sharedMakeWork,
  plannerCycleFixture,
  plannerMasterConfig,
  plannerMasterStatus,
  runningSession as sharedRunningSession,
} from './helpers/planner-fixture.js';

const proof = 'unit:planner-draft-buffer';
const start = Date.parse('2026-12-06T08:00:00Z');
const minute = 60_000;

const makeWork = (key: string, overrides: Partial<Work> = {}) => sharedMakeWork(key, overrides, start - 180 * minute);
const runningSession = (id: string) => sharedRunningSession(id, start);

const waitingDraft = (key: string, minutesAgo = 180): Work =>
  makeWork(key, {
    title: `Waiting planner draft ${key}`,
    origin: 'planner',
    stage: 'backlog',
    ready: false,
    criteria: [],
    createdAt: new Date(start - minutesAgo * minute).toISOString(),
  });

const readyItem = (key: string): Work =>
  makeWork(key, {
    title: `Ready item ${key}`,
    stage: 'ready',
    ready: true,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:x'] }],
  });

const draftOutput = JSON.stringify([
  { title: 'Keep buffer topped up', why: 'Prevents builder starvation.', simplest: 'Add one targeted improvement.' },
]);

async function createRepoConfig() {
  const scratch = await temporaryDirectory('planner-draft-buffer-config');
  const repo = join(scratch, 'repo');
  await mkdir(join(repo, '.mainworks'), { recursive: true });
  await gitRepo({ root: repo });
  const credentialFile = join(scratch, 'coordinator.token');
  await writeFile(credentialFile, 'coordinator-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const initialConfig = plannerMasterConfig(repo, {
    repository: 'owner/planner-draft-buffer',
    workers: 4,
    credentialFile,
    cliPath: resolve('bin/mainworks.mjs'),
  });
  await writeFile(join(repo, '.mainworks', 'master.json'), JSON.stringify(initialConfig, null, 2));
  return { repo, initialConfig };
}

test(`${proof} — plannerDraftBuffer configures the waiting-drafts-plus-ready minimum and triggers runs below it`, async () => {
  const { repo } = await createRepoConfig();

  // Configure minimum = 6 through master config.
  await saveMasterSettings(repo, masterSettingsFromArgs(['plannerDraftBuffer=6']));
  const minSixConfig = await loadMasterConfig(repo);
  assert.equal((minSixConfig.run as any).plannerDraftBuffer, 6, 'persists plannerDraftBuffer=6');

  // 4 ready + 1 waiting draft = 5 (< 6): planner launches even though 4 items are ready.
  const belowSix = await plannerCycleFixture({
    label: 'planner-buffer-below-6',
    directory: repo,
    config: minSixConfig,
    start,
    work: [readyItem('GY-6001'), readyItem('GY-6002'), readyItem('GY-6003'), readyItem('GY-6004'), waitingDraft('GY-6010')],
    plannerOutput: draftOutput,
  });
  await belowSix.cycle();
  assert.equal(belowSix.prompts.length, 1, 'starts planner when 4 ready + 1 waiting draft (5) is below minimum 6');
  assert.equal(belowSix.createdPayloads.length, 1, 'files draft when buffer is below minimum');

  // 4 ready + 2 waiting drafts = 6 (>= 6): planner does not launch.
  const atSix = await plannerCycleFixture({
    label: 'planner-buffer-at-6',
    directory: repo,
    config: minSixConfig,
    start,
    work: [
      readyItem('GY-6001'), readyItem('GY-6002'), readyItem('GY-6003'), readyItem('GY-6004'),
      waitingDraft('GY-6010'), waitingDraft('GY-6011'),
    ],
    plannerOutput: draftOutput,
  });
  await atSix.cycle();
  assert.equal(atSix.prompts.length, 0, 'does not start planner when 4 ready + 2 waiting drafts (6) meets minimum 6');

  // 5 ready + 0 waiting drafts = 5 (< 6): planner launches.
  const fiveReady = await plannerCycleFixture({
    label: 'planner-buffer-5-ready',
    directory: repo,
    config: minSixConfig,
    start,
    work: [readyItem('GY-6001'), readyItem('GY-6002'), readyItem('GY-6003'), readyItem('GY-6004'), readyItem('GY-6005')],
    plannerOutput: draftOutput,
  });
  await fiveReady.cycle();
  assert.equal(fiveReady.prompts.length, 1, 'starts planner when 5 ready items are below minimum 6');

  // Lower minimum to 2: 1 ready + 1 waiting draft = 2 (>= 2) skips; 1 ready + 0 drafts = 1 (< 2) starts.
  await saveMasterSettings(repo, masterSettingsFromArgs(['plannerDraftBuffer=2']));
  const minTwoConfig = await loadMasterConfig(repo);
  assert.equal((minTwoConfig.run as any).plannerDraftBuffer, 2, 'persists plannerDraftBuffer=2');

  const atTwo = await plannerCycleFixture({
    label: 'planner-buffer-at-2',
    directory: repo,
    config: minTwoConfig,
    start,
    work: [readyItem('GY-6001'), waitingDraft('GY-6010')],
    plannerOutput: draftOutput,
  });
  await atTwo.cycle();
  assert.equal(atTwo.prompts.length, 0, 'does not start planner when 1 ready + 1 waiting draft (2) meets minimum 2');

  const belowTwo = await plannerCycleFixture({
    label: 'planner-buffer-below-2',
    directory: repo,
    config: minTwoConfig,
    start,
    work: [readyItem('GY-6001')],
    plannerOutput: draftOutput,
  });
  await belowTwo.cycle();
  assert.equal(belowTwo.prompts.length, 1, 'starts planner when 1 ready item is below minimum 2');

  // Clearing plannerDraftBuffer reverts to the default minimum (4): 2 ready + 2 waiting drafts = 4 skips, 2 ready + 1 waiting = 3 starts.
  await saveMasterSettings(repo, masterSettingsFromArgs(['plannerDraftBuffer=']));
  const clearedConfig = await loadMasterConfig(repo);
  assert.equal((clearedConfig.run as any).plannerDraftBuffer, undefined, 'clearing plannerDraftBuffer removes override');

  const defaultAtFour = await plannerCycleFixture({
    label: 'planner-buffer-default-4',
    directory: repo,
    config: clearedConfig,
    start,
    work: [readyItem('GY-6001'), readyItem('GY-6002'), waitingDraft('GY-6010'), waitingDraft('GY-6011')],
    plannerOutput: draftOutput,
  });
  await defaultAtFour.cycle();
  assert.equal(defaultAtFour.prompts.length, 0, 'default minimum 4 skips when 2 ready + 2 waiting drafts wait');

  const defaultBelowFour = await plannerCycleFixture({
    label: 'planner-buffer-default-3',
    directory: repo,
    config: clearedConfig,
    start,
    work: [readyItem('GY-6001'), readyItem('GY-6002'), waitingDraft('GY-6010')],
    plannerOutput: draftOutput,
  });
  await defaultBelowFour.cycle();
  assert.equal(defaultBelowFour.prompts.length, 1, 'default minimum 4 starts when 2 ready + 1 waiting draft (3) wait');

  // Invalid values are rejected by schema validation.
  await assert.rejects(() => saveMasterSettings(repo, masterSettingsFromArgs(['plannerDraftBuffer=0'])), 'rejects plannerDraftBuffer=0');
});

test(`${proof} — deduplication and planner backoff remain unchanged with the buffer trigger`, async () => {
  const { repo } = await createRepoConfig();
  await saveMasterSettings(repo, masterSettingsFromArgs(['plannerDraftBuffer=6']));
  const cfg = await loadMasterConfig(repo);

  // 2. Deduplication still drops proposals matching an open item.
  const dedup = await plannerCycleFixture({
    label: 'planner-buffer-dedup',
    directory: repo,
    config: cfg,
    start,
    work: [
      makeWork('GY-6201', { title: 'Keep buffer topped up', stage: 'ready', ready: true, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:x'] }] }),
      readyItem('GY-6202'), readyItem('GY-6203'), readyItem('GY-6204'),
    ],
    plannerOutput: JSON.stringify([
      { title: 'Keep buffer topped up', why: 'Duplicate of GY-6201.', simplest: 'Already open.' },
      { title: 'Unique new buffer item', why: 'Fresh work for the buffer.', simplest: 'Smallest change.' },
    ]),
    createWork: async payload => {
      if (payload.title === 'Keep buffer topped up') {
        throw new RefusedResponse('duplicate title', 409, { code: duplicateTitleCode, error: 'duplicate title' });
      }
      return { key: 'GY-6299' };
    },
  });
  await dedup.cycle();
  assert.equal(dedup.prompts.length, 1, 'launches planner with 4 ready < 6');
  assert.match(dedup.state.planner?.result ?? '', /^Filed 1 draft\(s\): GY-6299 \(1 more proposal dropped as duplicates/, 'drops duplicate proposal and files only the unique draft');

  // 3. Planner backoff still prevents launches while nextAt is in the future.
  const backedOff = await plannerCycleFixture({
    label: 'planner-buffer-backoff',
    directory: repo,
    config: cfg,
    start,
    work: [readyItem('GY-6301')],
    plannerOutput: draftOutput,
  });
  backedOff.state.planner = {
    at: new Date(start - 40 * minute).toISOString(),
    filedAt: null,
    result: 'Failed: planner launch failed',
    failures: 1,
    nextAt: new Date(start + 20 * minute).toISOString(),
  };
  await backedOff.cycle();
  assert.equal(backedOff.prompts.length, 0, 'backoff nextAt in the future blocks launch even when buffer is below minimum');

  backedOff.advance(20);
  await backedOff.cycle();
  assert.equal(backedOff.prompts.length, 1, 'launches once backoff nextAt elapses');
});

test(`${proof} — lead status shows the buffer minimum and current count beside the planner last run`, async () => {
  const { repo } = await createRepoConfig();
  await saveMasterSettings(repo, masterSettingsFromArgs(['plannerDraftBuffer=6']));
  const cfg = await loadMasterConfig(repo);

  const claimed = makeWork('GY-6404', {
    stage: 'build',
    ready: true,
    lease: { owner: 'worker-1', epoch: 1, expiresAt: new Date(start + 30 * minute).toISOString() },
    sessions: [runningSession('w1:1')],
  });
  const work: Work[] = [
    readyItem('GY-6401'),
    readyItem('GY-6402'),
    waitingDraft('GY-6410'),
    claimed,
    waitingDraft('GY-6411'),
    // Non-counted items: done draft, draft with criteria, non-planner backlog without criteria.
    makeWork('GY-6412', { origin: 'planner', stage: 'done', ready: false, criteria: [] }),
    makeWork('GY-6413', { origin: 'planner', stage: 'backlog', ready: false, criteria: [{ id: 'AC-1', text: 'Has criteria', proofs: ['unit:x'] }] }),
    makeWork('GY-6414', { origin: undefined, stage: 'backlog', ready: false, criteria: [] }),
  ];

  const f = await plannerCycleFixture({
    label: 'planner-buffer-status',
    directory: repo,
    config: cfg,
    start,
    work,
    plannerOutput: draftOutput,
  });

  // Before run: 2 unclaimed ready + 2 waiting drafts = 4, minimum = 6.
  const before = await plannerMasterStatus(cfg, f.state, f.work(), f.now());
  assert.deepEqual((before.planner as any).buffer, { count: 4, min: 6 }, 'lead status shows current buffer count and configured minimum before run');

  // After run: 1 new draft filed -> 2 ready + 3 waiting drafts = 5, shown beside lastRun.
  await f.cycle();
  const after = await plannerMasterStatus(cfg, f.state, f.work(), f.now());
  assert.deepEqual((after.planner as any).buffer, { count: 5, min: 6 }, 'lead status updates buffer count after planner files a draft');
  assert.ok((after.planner as any).lastRun, 'lead status includes planner.lastRun beside buffer');
  assert.match((after.planner as any).lastRun.result, /^Filed 1 draft\(s\)/, 'planner.lastRun records the filed draft');

  // After clearing plannerDraftBuffer, lead status reflects default minimum (4).
  await saveMasterSettings(repo, masterSettingsFromArgs(['plannerDraftBuffer=']));
  const defaultCfg = await loadMasterConfig(repo);
  const afterClear = await plannerMasterStatus(defaultCfg, f.state, f.work(), f.now());
  assert.deepEqual((afterClear.planner as any).buffer, { count: 5, min: 4 }, 'lead status shows default minimum 4 once override is cleared');
});

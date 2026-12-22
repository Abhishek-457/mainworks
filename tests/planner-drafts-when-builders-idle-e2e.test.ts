import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { masterStatusReport } from '../src/cli/master-status.js';
import { daemonStatePath } from '../src/daemon/state.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import type { Principal, Work } from '../src/model.js';
import { gitRepo } from './helpers/git-repo.js';
import { plannerE2eWorld } from './helpers/planner-fixture.js';

const operator: Principal = { id: 'operator', role: 'admin' };
const criteria = [{ id: 'AC-1', text: 'Works', proofs: ['unit:declared', 'e2e:fixture'] }];
type World = Awaited<ReturnType<typeof plannerE2eWorld>>;

const create = (p: World, title: string, extra: Record<string, unknown> = {}): Promise<Work> =>
  p.world.engine.execute(operator, 'create', null, { type: 'chore', title, criteria, ...extra }, randomUUID());
const release = (p: World, item: Work): Promise<Work> => p.world.engine.execute(operator, 'ready', item.id, {}, randomUUID());

/** Claims `count` released items under separate workers; `running` of them record a running build session. */
async function inBuild(p: World, count: number, running: number) {
  const built: Work[] = [];
  for (let i = 1; i <= count; i++) {
    const worker: Principal = { id: `builder-${i}`, role: 'worker', runtime: 'claude' } as Principal;
    let item = await p.world.engine.execute(worker, 'claim', (await release(p, await create(p, `In build ${i}`))).id, {}, randomUUID());
    if (i <= running) {
      item = await p.world.engine.execute(worker, 'session', item.id, {
        id: `${worker.id}:${item.epoch}`, kind: 'implementation', epoch: item.epoch, runtime: 'claude', host: 'builder-host', subject: item.key, state: 'running',
      }, randomUUID());
    }
    built.push(item);
  }
  return built;
}

async function held(p: World, count: number) {
  for (let i = 1; i <= count; i++) await p.world.engine.execute(operator, 'hold', (await release(p, await create(p, `Held ${i}`))).id, { reason: 'Owner paused it' }, randomUUID());
}

async function waiting(p: World, count: number, on: Work) {
  for (let i = 1; i <= count; i++) await create(p, `Waiting ${i}`, { dependencies: [on.key] });
}

async function leadStatus(p: World) {
  await writeFile(daemonStatePath(p.config), JSON.stringify(p.state));
  const { root } = await gitRepo({ label: 'planner-idle-status' });
  return masterStatusReport(root, p.config, path => p.masterApi(path), async (command, args) =>
    isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${p.world.base}\n`);
}

const plannerOutput = JSON.stringify([
  { title: 'Cache trial fixtures', why: 'Cuts merge trial wait time.', simplest: 'Build the fixture once per file.' },
  { title: 'Show idle builder count', why: 'Shows the owner when capacity sits idle.', simplest: 'Add the count to the header.' },
]);

test('e2e:planner-drafts-when-builders-idle — 30 open items with none ready and a free builder start a planner run that files drafts; 5 ready with no free builder start none; status never shows a cap', { timeout: 150_000 }, async () => {
  // 1. 30 open items: 10 in build, 10 held, 10 waiting on dependencies; nothing ready; 4 builders, none running.
  const idle = await plannerE2eWorld('planner-idle-builders', { workers: 4, stallAgoMinutes: null, plannerOutput });
  try {
    const [first] = await inBuild(idle, 10, 0);
    await held(idle, 10);
    await waiting(idle, 10, first!);
    const before = (await idle.masterApi('work-snapshot')).work as Work[];
    assert.equal(before.filter(item => item.stage !== 'done').length, 30, 'seeded 30 open items');

    await idle.cycle();
    assert.equal(idle.invocations(), 1, `the next cycle starts a planner run (planner=${JSON.stringify(idle.state.planner)})`);
    assert.match(idle.state.planner?.result ?? '', /^Filed 2 draft/, `the run files drafts (got: ${idle.state.planner?.result})`);
    const drafts = ((await idle.masterApi('work-snapshot')).work as Work[]).filter(item => item.origin === 'planner');
    assert.deepEqual(drafts.map(item => item.title).sort(), ['Cache trial fixtures', 'Show idle builder count'], 'drafts are filed on the real control plane');

    const status = JSON.stringify(await leadStatus(idle));
    assert.doesNotMatch(status, /exceeds cap/, 'lead status never shows a cap');
  } finally {
    await idle.close();
  }

  // 2. 30 open items: 5 ready, 4 in build each running a session (every builder busy), 11 held, 10 waiting.
  const busy = await plannerE2eWorld('planner-busy-builders', { workers: 4, stallAgoMinutes: null, plannerOutput });
  try {
    const [first] = await inBuild(busy, 4, 4);
    for (let i = 1; i <= 5; i++) await release(busy, await create(busy, `Ready ${i}`));
    await held(busy, 11);
    await waiting(busy, 10, first!);
    const before = ((await busy.masterApi('work-snapshot')).work as Work[]).filter(item => item.stage !== 'done');
    assert.equal(before.length, 30, 'seeded 30 open items');

    await busy.cycle();
    assert.equal(busy.invocations(), 0, `no planner run starts (planner=${JSON.stringify(busy.state.planner)})`);
    const drafts = ((await busy.masterApi('work-snapshot')).work as Work[]).filter(item => item.origin === 'planner');
    assert.equal(drafts.length, 0, 'no drafts are filed');

    const status = JSON.stringify(await leadStatus(busy));
    assert.doesNotMatch(status, /exceeds cap/, 'lead status never shows a cap');
  } finally {
    await busy.close();
  }
});

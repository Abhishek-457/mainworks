import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { api, apiOk } from './helpers/api.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { deployEnvFile, deployProject, promoteApproved, type ReleaseStageCall } from '../src/deploy-commands.js';
import type { Principal } from '../src/model.js';

// GY-4901: Settings › Release's test stage, end to end over a real control plane, a real repository
// whose main the plane reads, the project's real deploy commands and a stand-in app answering
// /version per stage. With the stage off a verified commit deploys to UAT and production as before;
// on, it goes to test only, and live moves only to the commit on test once a named approver
// approved it — the same commit both times, each move appended with who, when and why. Only the
// control plane's coordinator moves a pointer, forward only, to commits on main; after each deploy
// what the stage runs is read back and a mismatch reads as one fault.
const principals: Principal[] = [
  { id: 'owner', role: 'admin', sessionKind: 'human', displayName: 'Alex' },
  { id: 'ada', role: 'admin', sessionKind: 'human', displayName: 'Ada' },
  { id: 'bob', role: 'admin', sessionKind: 'human', displayName: 'Bob' },
  { id: 'control-plane', role: 'coordinator', sessionKind: 'ai' },
  { id: 'builder', role: 'worker', sessionKind: 'ai', runtime: 'claude' },
  { id: 'reviewer', role: 'worker', sessionKind: 'ai', runtime: 'codex' },
];
const token = (id: string) => `release-stage-${id}-${'x'.repeat(32)}`;
let url = '', engine: any;
useTestStore('release_stage_pointers', { credentials: principals.map(principal => ({ ...principal, token: token(principal.id) })) }, context => { url = context.url; engine = context.engine; });

test('integration:release-stage-pointers — off it deploys as today; on, verified commits reach test only, live takes the approved test commit, moves are the control plane\'s alone, forward on main, and a mismatch is one fault', async () => {
  const stages = await temporaryDirectory('release-stage-app');
  // Each deploy command records what it deployed, and the stage's app then answers that commit at /version.
  const command = (stage: string) => `echo "${stage} $MAINWORKS_CANDIDATE_SHA" >> "$STAGES/log"; [ -f "$STAGES/freeze-${stage}" ] || echo "$MAINWORKS_CANDIDATE_SHA" > "$STAGES/${stage}"`;
  const repo = await gitRepo({ label: 'release-stage-repo', origin: true,
    files: { 'mainworks.json': JSON.stringify({ delivery: { deploy: { adapter: 'command', uat: command('uat'), production: command('production') } } }) } });
  const install = await temporaryDirectory('release-stage-install');
  await writeFile(deployEnvFile(install), `STAGES=${stages}\n`); await chmod(deployEnvFile(install), 0o600);
  engine.gitRunner = gitRunnerFor(repo.root);
  const app = createServer((req, res) => {
    const file = join(stages, req.url === '/test/version' ? 'uat' : req.url === '/live/version' ? 'production' : 'none');
    res.end(existsSync(file) ? readFileSync(file, 'utf8') : 'none');
  });
  const site = await listen(app);
  const log = async () => existsSync(join(stages, 'log')) ? (await readFile(join(stages, 'log'), 'utf8')).trim().split('\n') : [];
  const commit = (message: string) => { repo.git('commit', '-q', '--allow-empty', '-m', message); repo.git('push', '-q', 'origin', 'main'); repo.git('fetch', '-q', 'origin'); return repo.git('rev-parse', 'HEAD'); };
  const asLoop: ReleaseStageCall = (path, body) => apiOk(url, token('control-plane'), path, { body });
  const read = (who = 'owner') => apiOk(url, token(who), 'release-stage');
  const move = (who: string, stage: string, sha: string) => api(url, token(who), 'release-stage/move', { body: { stage, commit: sha, why: 'by hand' } });
  try {
    // Off: exactly as today — UAT then production for each verified commit, and no pointer moves.
    const c0 = commit('c0');
    assert.equal((await read()).settings.enabled, false);
    assert.equal((await deployProject(repo.root, install, c0, asLoop)).problem, null);
    assert.deepEqual(await log(), [`uat ${c0}`, `production ${c0}`]);
    assert.equal((await move('control-plane', 'test', c0)).body.error, 'Turn the test stage on in Settings › Release first');
    assert.equal((await read()).test, null);

    // The owner turns the test stage on; nobody else may.
    const settings = { enabled: true, testUrl: `${site.url}/test`, liveUrl: `${site.url}/live`, approvers: ['Ada'] };
    assert.equal((await api(url, token('builder'), 'release-stage/settings', { body: settings })).status, 403);
    assert.equal((await api(url, token('owner'), 'release-stage/settings', { body: { ...settings, approvers: [] } })).body.error, 'Name at least one person who may approve');
    await apiOk(url, token('owner'), 'release-stage/settings', { body: settings });

    // On: a verified commit is deployed to the test stage only.
    const c1 = commit('c1');
    assert.equal((await deployProject(repo.root, install, c1, asLoop)).problem, null);
    assert.deepEqual((await log()).slice(2), [`uat ${c1}`]);
    let view = await read('ada');
    assert.equal(view.test.commit, c1); assert.equal(view.test.by, 'control-plane'); assert.match(view.test.why, /release check/); assert.ok(Date.parse(view.test.at) > 0);
    assert.equal(view.live, null);
    assert.deepEqual(view.waiting, { commit: c1, approval: null });
    assert.equal(view.canApprove, true); assert.equal((await read('bob')).canApprove, false);
    assert.deepEqual(view.faults, []);
    // Nothing approved: the loop's pass deploys nothing to live, and the live pointer refuses the commit.
    assert.equal(await promoteApproved(repo.root, install, asLoop), null);
    assert.deepEqual((await log()).slice(2), [`uat ${c1}`]);
    assert.equal((await move('control-plane', 'live', c1)).body.error, `${c1.slice(0, 12)} has no approval yet`);

    // Only a named approver approves, and only the commit waiting on test.
    assert.equal((await api(url, token('bob'), 'release-stage/approve', { body: { commit: c1 } })).status, 403);
    assert.equal((await api(url, token('ada'), 'release-stage/approve', { body: { commit: c0 } })).body.error, `Nothing on the test stage waits at ${c0.slice(0, 12)}`);
    view = await apiOk(url, token('ada'), 'release-stage/approve', { body: { commit: c1 } });
    assert.equal(view.waiting.approval.by, 'Ada'); assert.equal(view.canApprove, false);

    // Only the control plane moves a pointer: a Builder, a reviewer, the Lead (its operator-agent identity) and the owner are refused.
    await apiOk(url, token('owner'), 'operator-agents', { body: { id: 'lead', displayName: 'Lead', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: token('lead'), reason: 'the Lead' } });
    for (const who of ['builder', 'reviewer', 'lead', 'owner', 'ada']) {
      const refused = await move(who, 'live', c1);
      assert.equal(refused.status, 403, `${who}: ${JSON.stringify(refused.body)}`);
      if (who !== 'lead') assert.equal(refused.body.error, 'Only the control plane moves the test and live stages');
    }
    assert.equal((await read()).live, null);
    // A commit not on main is refused.
    repo.git('checkout', '-q', '-b', 'side'); repo.git('commit', '-q', '--allow-empty', '-m', 'side'); const side = repo.git('rev-parse', 'HEAD'); repo.git('checkout', '-q', 'main');
    assert.equal((await move('control-plane', 'test', side)).body.error, `${side.slice(0, 12)} is not on main; the stages only run commits on main`);

    // Approved: the loop's pass deploys the same commit to live, moves the pointer and reads it back.
    const live = await promoteApproved(repo.root, install, asLoop);
    assert.deepEqual(live?.runs.map(run => [run.stage, run.commit, run.exitCode]), [['production', c1, 0]]);
    assert.deepEqual((await log()).slice(2), [`uat ${c1}`, `production ${c1}`], 'the same commit went to test, then live');
    view = await read();
    assert.equal(view.live.commit, c1); assert.equal(view.live.by, 'control-plane'); assert.match(view.live.why, /^Approved by Ada/);
    assert.equal(view.waiting, null); assert.deepEqual(view.faults, []);
    assert.deepEqual(view.history.map((entry: any) => [entry.kind, entry.commit, entry.by]), [['live', c1, 'control-plane'], ['approve', c1, 'Ada'], ['test', c1, 'control-plane']]);
    assert.equal(await promoteApproved(repo.root, install, asLoop), null, 'nothing more waits');

    // Forward only: test moves on to the next verified commit and never back; live only to the approved test commit.
    const c2 = commit('c2');
    await deployProject(repo.root, install, c2, asLoop);
    assert.equal((await read()).test.commit, c2);
    assert.equal((await move('control-plane', 'test', c1)).body.error, `The test stage moves forward only: ${c1.slice(0, 12)} does not come after ${c2.slice(0, 12)}`);
    assert.equal((await move('control-plane', 'live', c0)).body.error, `The live stage moves forward only: ${c0.slice(0, 12)} does not come after ${c1.slice(0, 12)}`);
    assert.equal((await move('control-plane', 'live', c2)).body.error, `${c2.slice(0, 12)} has no approval yet`);

    // After a deploy the stage still runs the older commit: one fault says so.
    await writeFile(join(stages, 'freeze-uat'), '');
    const c3 = commit('c3');
    await deployProject(repo.root, install, c3, asLoop);
    view = await read();
    assert.equal(view.test.commit, c3);
    assert.deepEqual(view.faults, [`The test stage runs ${c2.slice(0, 12)}, not ${c3.slice(0, 12)}.`]);

    // Off again: the next verified commit deploys to both as before.
    await apiOk(url, token('owner'), 'release-stage/settings', { body: { ...settings, enabled: false } });
    const c4 = commit('c4');
    await deployProject(repo.root, install, c4, asLoop);
    assert.deepEqual((await log()).slice(-2), [`uat ${c4}`, `production ${c4}`]);
    assert.deepEqual((await read()).faults, []);
  } finally { await site.close(); }
});

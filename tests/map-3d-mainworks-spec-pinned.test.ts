import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { liveRelease, servingReport } from '../src/deploy-serving.js';
import { serveRecordPath } from '../src/serve-app.js';

// GY-5708: the batch gate failed browser-tests/map-3d-mainworks.spec.ts on 57f083cb4ec1 at load 110.9 on 24 cores: sign-in
// stayed on "Verifying connection…" past its 30 s wait. The dashboard's first read (/api/work-snapshot) ran four git commands
// in a row to learn what serves; reproduced at load ~60, they took 18 ms, 6.9 s, 7.5 s and 16.6 s. With the served commit
// already main, three of them can only answer "nothing pending, nothing waiting": those are now answered without git.
// This fails on the base, where a checkout serving main still spawns rev-list, rev-parse and rev-list.
test('unit:test-browser-tests-map-3d-mainworks-spec-ts-pinned — a checkout serving main learns that with one git read, so sign-in on a loaded host opens in time', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gy-5708-'));
  try {
    const run = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    run('init', '-q', '-b', 'main');
    run('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'one');
    const main = run('rev-parse', 'HEAD');
    run('update-ref', 'refs/remotes/origin/main', main);
    const record = serveRecordPath(root);
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, JSON.stringify({ commit: main, url: null, failed: null, reason: null, at: new Date().toISOString() }));
    const calls: string[] = [];
    const git = async (args: readonly string[]) => { calls.push(args.join(' ')); return run(...args); };

    const serving = await servingReport(root, 'owner/project', 'main', git);
    assert.deepEqual([serving.commit, serving.main, serving.pending, serving.atMain], [main, main, 0, true]);
    const live = await liveRelease(root, serving.commit, serving.main, [{ key: 'GY-1', stage: 'done', delivery: { mergeSha: main } as never }], git);
    assert.deepEqual(live, { commit: main, waiting: [] });
    assert.deepEqual(calls.filter(call => !call.startsWith('show ')), ['rev-parse --verify refs/remotes/origin/main'], 'only main\'s tip is read from git');

    // A served commit behind main still counts what is pending and waiting from git.
    run('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'two');
    const next = run('rev-parse', 'HEAD');
    run('update-ref', 'refs/remotes/origin/main', next);
    const behind = await servingReport(root, 'owner/project', 'main', git);
    assert.deepEqual([behind.commit, behind.main, behind.pending, behind.atMain], [main, next, 1, false]);
    assert.deepEqual(await liveRelease(root, behind.commit, behind.main, [{ key: 'GY-2', stage: 'done', delivery: { mergeSha: next } as never }], git), { commit: main, waiting: ['GY-2'] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

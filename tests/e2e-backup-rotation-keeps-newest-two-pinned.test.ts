import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { containerTrialE2e } from '../src/merge-writer/trial-container.js';
import { defaultChildRun } from '../src/child-runner.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5192: the batch gate's e2e:backup-rotation-keeps-newest-two failed with "node … run.mjs did not
// finish within 2393946ms and was killed" after its container waited on the machine-wide cap of trial
// containers. The E2E runner's bound started at spawn, so the slot wait spent the cases' time. The
// runner's bound now starts when its container does, as a serve command's does (GY-3189).

test('unit:e2e-backup-rotation-keeps-newest-two-pinned — an E2E runner whose container waits on the machine-wide trial container cap past the group budget still gets its whole budget once the container starts', { timeout: 60_000 }, async () => {
  const base = await temporaryDirectory('e2e-runner-slot-wait');
  const root = join(base, 'repo');
  await gitRepo({ root });
  mkdirSync(join(root, 'e2e/cases'), { recursive: true });
  writeFileSync(join(root, 'mainworks.json'), JSON.stringify({ e2e: { serve: { command: 'node serve.js', url: 'http://127.0.0.1:1', readySeconds: 10 } } }));
  writeFileSync(join(root, 'e2e/cases/backup-rotation-keeps-newest-two.json'), JSON.stringify({ id: 'backup-rotation-keeps-newest-two', title: 'Backups', target: 'any', required: false,
    steps: [{ kind: 'command', name: 'back up', run: 'true', timeoutSeconds: 300 }] }));
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'case');
  const mergeSha = git(root, 'rev-parse', 'HEAD');

  // The seam: a stand-in for the trial container launcher, run through the real child runner. It says the
  // machine-wide cap holds its start, keeps it queued until the test releases it, then starts and answers
  // as the harness would for the passing case.
  const release = join(base, 'release'), queued = join(base, 'queued');
  const verdict = JSON.stringify([{ proof: 'e2e:backup-rotation-keeps-newest-two', case: 'backup-rotation-keeps-newest-two', executed: 1, failed: 0 }]);
  const launcher = ['sh', '-c', [
    `echo 'mainworks trial container: waiting: the machine-wide cap of 6 trial containers is reached' >&2`,
    `touch '${queued}'`,
    `while [ ! -e '${release}' ]; do sleep 0.02; done`,
    `echo 'mainworks trial container: starting' >&2`,
    `read nonce; printf '\\nmainworks-verdict:%s %s\\n' "$nonce" '${verdict}'`,
  ].join('\n'), 'launcher'];

  const budgetMs = 1_500;
  const running = containerTrialE2e({ worktree: root, mergeSha, proofs: ['e2e:backup-rotation-keeps-newest-two'], env: { PATH: process.env.PATH! },
    scratch: base, budgetMs, wrapper: launcher, networkWrapper: () => launcher, run: defaultChildRun, log: () => {} });
  let settled = false;
  void running.finally(() => { settled = true; });
  while (!existsSync(queued)) { assert.ok(!settled, 'the runner never reached its container launch'); await sleep(10); }
  // The one condition: the container is still queued for a slot when the group's budget has run out.
  await sleep(budgetMs + 500);
  writeFileSync(release, '');

  assert.deepEqual(await running, JSON.parse(verdict), 'the slot wait spent none of the cases\' time');
});

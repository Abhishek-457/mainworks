import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { runInvestigator } from '../src/investigator.js';
import { patchEnv } from './helpers/env.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5707: knowledge-brief-mainworks timed out waiting for the host pump to settle brief asks on a
// loaded host. Each ask exported the whole tree with synchronous git archive, tar, chmod -R and rm,
// so every export froze the host process, and the control plane it serves, for its full length, one
// ask after another. The export now runs beside the event loop.

test('unit:test-browser-tests-knowledge-brief-mainworks-spec-ts-pinned — an investigator ask exports and removes its tree without freezing the host process', async t => {
  const repo = await gitRepo({ label: 'knowledge-brief-pinned', files: { 'a.ts': 'export const a = 1;\n' } });
  const head = git(repo.root, 'rev-parse', 'HEAD');
  const scratch = await temporaryDirectory('knowledge-brief-pinned-bin');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  // A slow disk: git takes a second to write the archive.
  writeFileSync(join(scratch, 'git'), `#!/bin/sh\nsleep 1\nexec ${realGit} "$@"\n`);
  writeFileSync(join(scratch, 'claude'), '#!/bin/sh\ncat >/dev/null\nprintf \'%s\\n\' \'{"summary":"ok","evidence":["a.ts:1"]}\'\n');
  chmodSync(join(scratch, 'git'), 0o755);
  chmodSync(join(scratch, 'claude'), 0o755);
  patchEnv({ PATH: `${scratch}:${process.env.PATH}` }, t);
  const started = Date.now();
  const answer = runInvestigator({ work: null, repository: 'owner/briefs', head, question: 'What is a?',
    candidates: [{ account: null, runtime: 'claude', kind: 'claude', home: null, homeVariable: null, environment: {} }],
    repoDir: repo.root, baseEnv: { ...process.env } });
  await sleep(50);
  const lag = Date.now() - started;
  assert.ok(lag < 700, `a 50 ms timer fired ${lag} ms after the ask started: the export froze the host process`);
  assert.deepEqual(await answer, { summary: 'ok', evidence: ['a.ts:1'] });
});

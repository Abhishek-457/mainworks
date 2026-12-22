import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runTests } from './helpers/run-tests.js';
import { signInDatabase } from './helpers/sign-in-database.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5706: the post-verify sweep of 57f083cb4ec1 failed e2e:item-before-after-screenshots at host load 110.9:
// no section[aria-label="Screenshots"] in 5 s after the item was opened; the page still read "Item · Loading…".
// MainPage held every opened item at 'Loading…' until /api/status answered (GY-5423), and on a loaded plane that
// is the slow read (GY-5631). An open item's page needs none of it: it draws as soon as its document answers, and
// its request cards wait for the status to name who is signed in. The injected condition, through a seam in the
// spec: every read of /api/status waits at a gate until the screenshots are on the page. No wait bound changes.
test('unit:test-browser-tests-item-before-after-screenshots-spec-ts-pinned — an opened item shows its screenshots while the status read is still on its way', { timeout: 600_000 }, async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/item-before-after-screenshots.spec.ts', '--reporter=line'],
    environment: { ...process.env, ITEM_SHOTS_STATUS_HELD: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.equal(suite.code, 0, output);
  assert.match(output, /item-before-after-screenshots: the screenshots came with [1-9]\d* status read\(s\) held via ITEM_SHOTS_STATUS_HELD/, `seam must be active:\n${output}`);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

// GY-5706: why the opened item itself also waited. The plane names its release on its first /api/status (src/release.ts
// checkoutRelease: `git tag -l … --points-at HEAD`, 9-19 s on the loaded Lead host's 2002 tags) with spawnSync, which froze
// the plane's event loop: every read behind it, the opened item's own document included, waited out the git read. The
// status now reads the release off the event loop. The injected condition: a `git` on PATH that takes 3 s to list tags,
// under the fixture plane the spec runs; the item read sent while the status read is in flight must answer first.
test('unit:test-browser-tests-item-before-after-screenshots-spec-ts-pinned — the plane answers an item read while its status read names the release', { timeout: 120_000 }, async () => {
  const bin = await temporaryDirectory('gy-5706-slow-git');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" tag "*) sleep 3;; esac\nexec ${realGit} "$@"\n`);
  await chmod(join(bin, 'git'), 0o755);
  const database = await signInDatabase();
  const repo = await temporaryDirectory('gy-5706-repo');
  execFileSync(realGit, ['-C', repo, 'init', '-q', '-b', 'main']);
  execFileSync(realGit, ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base']);
  const child = fork(new URL('./helpers/trial-shot-server-main.ts', import.meta.url), [database.url, repo],
    { execArgv: ['--import', 'tsx'], env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  try {
    const [{ url }] = await once(child, 'message') as [{ url: string }];
    const read = async (path: string) => { const started = Date.now(); const response = await fetch(`${url}/api/${path}`, { headers: { Authorization: 'Bearer test-human-operator' } }); await response.text(); assert.equal(response.status, 200, path); return Date.now() - started; };
    const filed = await (await fetch(`${url}/api/work`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json', 'Idempotency-Key': 'gy-5706-item' },
      body: JSON.stringify({ title: 'An item to open', why: 'The owner opens it.', simplest: 'Read it.', type: 'feature', priority: 3, criteria: [{ id: 'AC-1', text: 'It opens', proofs: ['e2e:sign-in'] }] }) })).json() as { id: string };
    assert.ok(filed.id, JSON.stringify(filed));
    const status = read('status');
    await new Promise(resolve => setTimeout(resolve, 300));
    const item = await read(`work/${filed.id}`);
    const statusMs = await status;
    assert.ok(statusMs >= 2_500, `the slow git read was taken (status answered in ${statusMs} ms)`);
    assert.ok(item < 1_500, `the item answered in ${item} ms while the status read waited on git`);
  } finally {
    const ended = once(child, 'exit'); child.send('stop'); await ended;
    await database.close();
  }
});

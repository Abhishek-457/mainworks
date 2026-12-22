// GY-4770: image sends no longer take the shared build/removal lock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildRun } from '../src/child-runner.js';
import { deployOnce, deployRecordPath } from '../src/deploy-watch.js';
import { remoteShardSession, type ShardSshSession } from '../src/merge-writer/remote-shards.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';

const a = 'a'.repeat(40), b = 'b'.repeat(40), sha = 'c'.repeat(40);

function gate() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, hold: async () => { enter(); await released; } };
}

test('integration:deploy-build-and-image-send-take-turns — a deploy build and a warm image send each proceed while the other is running', { timeout: 60_000 }, async () => {
  await withEnv({ MAINWORKS_LOCK_ROOT: await temporaryDirectory('send-turns-locks') }, async () => {
    const root = await temporaryDirectory('send-turns-deploy');
    const buildGate = gate();
    let running = a;
    const deploy = deployOnce(deployRecordPath(root), deployPorts(b, a, {
      restart: async commit => { await buildGate.hold(); running = commit; },
      health: async commit => { if (running !== commit) throw new Error(`serves ${running.slice(0, 12)}`); },
      lockFile: `${root}/deploy.lock`, install: 'core',
    }), () => {}, null);
    await buildGate.entered;
    let sent = false;
    let holdSave: (() => Promise<void>) | undefined;
    const run: ChildRun = async (command, args) => {
      const line = args.join(' ');
      if (command === 'sh' && line.includes('docker save')) { const hold = holdSave; holdSave = undefined; await hold?.(); sent = true; return ''; }
      if (command === 'ssh' && line.includes('prepare-run')) return sent ? 'run /runs/1' : 'need-image';
      if (command === 'ssh' && line.includes('clean ')) return '';
      throw new Error(`unexpected ${command} ${line}`);
    };
    const transport = { session: async (_target: string, use: (words: string[]) => unknown) => use(['worker-west']), close: async () => {} } as unknown as ShardSshSession;
    const waits: string[] = [];
    const session = remoteShardSession({
      root, sha, image: 'trial', run, deadline: Date.now() + 60_000, transport,
      warm: async () => 'mainworks-warm:x',
      onWait: reason => { waits.push(String(reason)); },
    });
    const send = session.ready('worker-west');
    try {
      assert.equal(await send, '/runs/1', 'send finishes while the deploy is held');
      assert.deepEqual(waits, []);
    } finally { buildGate.release(); }
    assert.equal(await deploy, 'deployed');

    // The inverse order: a held send does not block a deploy build.
    const second = await temporaryDirectory('send-turns-deploy-2');
    const saveGate = gate();
    holdSave = saveGate.hold;
    sent = false;
    const again = remoteShardSession({ root, sha, image: 'trial', run, deadline: Date.now() + 60_000, transport, warm: async () => 'mainworks-warm:x' });
    const sending = again.ready('worker-west');
    await saveGate.entered;
    let serving = a;
    const later = deployOnce(deployRecordPath(second), deployPorts(b, a, {
      restart: async commit => { serving = commit; },
      health: async commit => { if (serving !== commit) throw new Error(`serves ${serving.slice(0, 12)}`); },
      lockFile: `${second}/deploy.lock`, install: 'core',
    }), () => {}, null);
    try { assert.equal(await later, 'deployed', 'deploy finishes while the send is held'); }
    finally { saveGate.release(); }
    assert.equal(await sending, '/runs/1');
    await session.close();
    await again.close();
  });
});

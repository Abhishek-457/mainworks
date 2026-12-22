import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { runChild, type ChildRun } from '../src/child-runner.js';
import { remoteShardSession, runShardsOnHosts, HostDroppedError, type ShardSshSession } from '../src/merge-writer/remote-shards.js';
import { hostBench, hostsFile } from '../src/hosts.js';
import { sendImagePipe } from '../src/merge-writer/image-send.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';

const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await delay(10);
  assert.ok(check(), 'other host finishes while the first send is still stalled');
};

test('integration:image-send-per-host — a stalled transport cannot block another host, is killed after two minutes, and its lock frees for the retry once the bench clears', async t => {
  const root = await temporaryDirectory('image-send-per-host');
  await writeFile(join(root, 'docker'), '#!/bin/sh\nprintf image-bytes\n', { mode: 0o755 });
  await writeFile(join(root, 'ssh'), `#!/bin/sh
if [ "$1" = stuck ]; then exec sleep 600; fi
cat > '${root}/received'
`, { mode: 0o755 });
  await withEnv({ MAINWORKS_LOCK_ROOT: root, HOME: root }, async () => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const abort = new AbortController(), sent = new Set<string>();
    let started = false, finished = false, stuckProgress = '';
    const run: ChildRun = async (command, args, options) => {
      if (command === 'ssh') return args.at(-1)!.startsWith('prepare-run') ? sent.has(args[0]!) ? 'run /runs/1' : 'need-image' : '';
      assert.equal(command, 'sh');
      assert.equal(options?.group, true, 'the whole pipe is terminated');
      const target = args[1]!.includes("'stuck'") ? 'stuck' : 'good';
      if (target === 'stuck') started = true;
      const result = await runChild(command, args.map(arg => arg.replace('docker save', `sh '${root}/docker' save`).replace("'ssh'", `sh '${root}/ssh'`)), { ...options, onStderr: chunk => { if (target === 'stuck') stuckProgress += chunk; options?.onStderr?.(chunk); }, env: { ...process.env, PATH: `${root}:${process.env.PATH}` }, signal: options?.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal });
      sent.add(target);
      return result;
    };
    const transport = { session: async <T>(target: string, use: (words: string[]) => T) => use([target]), close: async () => {} } as ShardSshSession;
    const session = remoteShardSession({ root, sha: 'a'.repeat(40), image: 'trial', run, deadline: Date.now() + 900_000, transport, warm: async () => 'mainworks-warm:test', signal: abort.signal });
    const stuck = session.ready('stuck').then(() => null, error => { finished = true; return error; });
    let good: Promise<string> | undefined;
    try {
      await waitFor(() => started);
      good = session.ready('good');
      let ready = false;
      void good.then(() => { ready = true; }, () => {});
      await waitFor(() => ready);
      assert.equal(gunzipSync(await readFile(join(root, 'received'))).toString('utf8'), 'image-bytes');
      assert.equal(finished, false);
      // Allow stuck's byte-forwarder progress notification to arrive before advancing the clock.
      await waitFor(() => stuckProgress.includes('mainworks-image-bytes\n'));
      t.mock.timers.tick(119_999);
      assert.equal(finished, false, 'two minutes, not a shorter total-send timeout');
      t.mock.timers.tick(1);
      await waitFor(() => finished);
      const error = await stuck;
      assert.ok(error instanceof HostDroppedError);
      assert.match(error.reason, /no.*progress.*2 min/i);
      assert.equal(error.host, 'stuck');
      const placement = await runShardsOnHosts({
        count: 4, breadth: 1,
        hosts: ['local', 'stuck', 'good'].map(name => ({ name, room: name === 'local' ? 0 : 1,
          reading: { name, cores: 4, busy: 0, steal: 0, celsius: null, limit: 85, away: false } })),
        run: async (host, index) => {
          await session.ready(host.name);
          await writeFile(join(root, `shard-${index}`), host.name);
        },
      });
      assert.deepEqual(placement.dropped, ['stuck']);
      assert.deepEqual(placement.ran, Array(4).fill('good'), 'the complete trial workload is requeued onto the healthy host');
      for (let index = 0; index < 4; index++) assert.equal(await readFile(join(root, `shard-${index}`), 'utf8'), 'good');
      // GY-4839: the stalled host is benched meanwhile; once the bench clears its next use sends again.
      const bench = (await hostBench('stuck'))!;
      assert.match(bench.reason, /no byte progress for 2 min/);
      await rm(join(dirname(hostsFile()), `host-bench-${createHash('sha256').update('stuck').digest('hex')}.json`));
      await writeFile(join(root, 'ssh'), `#!/bin/sh\ncat > '${root}/received'\n`, { mode: 0o755 });
      const retry = remoteShardSession({ root, sha: 'a'.repeat(40), image: 'trial', run, deadline: Date.now() + 900_000, transport, warm: async () => 'mainworks-warm:test' });
      try { assert.equal(await retry.ready('stuck'), '/runs/1'); } finally { await retry.close(); }
    } finally {
      abort.abort();
      t.mock.timers.reset();
      await stuck;
      await good?.catch(() => {});
      await session.close();
    }
  });
});

test('integration:image-send-per-host — only byte progress renews the two-minute idle window, not transport diagnostics', async t => {
  const root = await temporaryDirectory('image-progress-clock');
  await withEnv({ MAINWORKS_LOCK_ROOT: root, HOME: root }, async () => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let progress: ((chunk: string) => void) | undefined, aborted = false;
    const run: ChildRun = async (command, _args, options) => {
      if (command === 'ssh') return 'need-image';
      progress = options?.onStderr;
      return new Promise<string>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => { aborted = true; reject(new Error('transport ended')); }, { once: true });
      });
    };
    const transport = { session: async <T>(target: string, use: (words: string[]) => T) => use([target]), close: async () => {} } as ShardSshSession;
    const session = remoteShardSession({ root, sha: 'a'.repeat(40), image: 'trial', run, deadline: Date.now() + 900_000, transport, warm: async () => 'mainworks-warm:test' });
    const sending = session.ready('box');
    const rejected = assert.rejects(sending, /no byte progress for 2 min/);
    await waitFor(() => !!progress);
    t.mock.timers.tick(119_999);
    progress!('mainworks-image-'); progress!('bytes\n');
    t.mock.timers.tick(119_999);
    progress!('ssh diagnostic chatter\n');
    assert.equal(aborted, false, 'a progressing transfer may run longer than two minutes');
    t.mock.timers.tick(1);
    assert.equal(aborted, true, 'diagnostics are not byte progress');
    await rejected;
    await session.close();
    t.mock.timers.reset();
  });
});

test('integration:image-send-per-host — two sessions sending to the same host still take turns', async () => {
  const root = await temporaryDirectory('image-same-host');
  await withEnv({ MAINWORKS_LOCK_ROOT: root, HOME: root }, async () => {
    let release!: () => void, sending = 0, sends = 0, waiting = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    const transport = { session: async <T>(target: string, use: (words: string[]) => T) => use([target]), close: async () => {} } as ShardSshSession;
    const open = () => {
      let sent = false;
      const run: ChildRun = async (command, args) => {
        if (command === 'ssh') return args.at(-1)!.startsWith('prepare-run') ? sent ? 'run /runs/1' : 'need-image' : '';
        assert.equal(++sending, 1);
        sends++;
        await held;
        sending--; sent = true;
        return '';
      };
      return remoteShardSession({ root, sha: 'a'.repeat(40), image: 'trial', run, deadline: Date.now() + 900_000, transport, warm: async () => 'mainworks-warm:test', onWait: reason => { if (reason) waiting = true; } });
    };
    const first = open(), second = open();
    const one = first.ready('box');
    await waitFor(() => sending === 1);
    const two = second.ready('box');
    try {
      await waitFor(() => waiting);
      assert.equal(sends, 1);
    } finally { release(); }
    assert.deepEqual(await Promise.all([one, two]), ['/runs/1', '/runs/1']);
    assert.equal(sends, 2);
    await first.close(); await second.close();
  });
});

test('integration:image-send-per-host — a reader that exits before the first byte fails the send in one line, never as an unhandled error crash', async () => {
  // `true` exits at once, as an ssh that never reached its host does: the meter's first write meets a closed pipe.
  await assert.rejects(sendImagePipe(runChild, metered => `set -o pipefail 2>/dev/null; ${metered} | true`, 'printf image-bytes', 20_000), (error: unknown) => {
    const stderr = String((error as { stderr?: unknown }).stderr ?? '');
    assert.match(stderr, /write EPIPE/, stderr);
    assert.doesNotMatch(stderr, /Unhandled 'error' event/, stderr);
    return true;
  });
});

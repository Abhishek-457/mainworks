import { legacyPrefix } from "../bin/legacy-names.mjs";
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { runChild } from '../src/child-runner.js';
import { coordinatorConfinementRefusal, mountNamespaceProbeResult, sessionMountNamespaceWorks } from '../src/master/confinement.js';
import { sendImagePipe } from '../src/merge-writer/image-send.js';
import { hostShimScript } from '../src/host-shim.js';
import { shellQuote } from '../src/shell-quote.js';
import { withEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'unit:bwrap-probe-ttl-and-compressed-image-send';
const warmTag = `mainworks-warm:${'a'.repeat(12)}-${'b'.repeat(12)}-${'c'.repeat(12)}`;

async function makeFakeBwrap(root: string) {
  const bwrap = join(root, 'bwrap');
  const modeFile = join(root, 'mode');
  const countFile = join(root, 'count');
  await writeFile(modeFile, 'fail');
  await writeFile(countFile, '0');
  await writeFile(bwrap, `#!/bin/sh
n=$(cat '${countFile}')
printf '%s' "$((n + 1))" > '${countFile}'
[ "$(cat '${modeFile}')" = pass ]
`, { mode: 0o755 });
  const count = async () => Number(await readFile(countFile, 'utf8'));
  const setMode = (mode: 'fail' | 'pass') => writeFile(modeFile, mode);
  return { bwrap, count, setMode };
}

test(`${proof} — sessionMountNamespaceWorks retries failed bwrap probes after 5 minutes while caching successes`, async t => {
  const root = await temporaryDirectory('bwrap-probe-ttl');
  const { bwrap, count, setMode } = await makeFakeBwrap(root);

  await withEnv({ MAINWORKS_CONFINEMENT: undefined, [legacyPrefix + "_CONFINEMENT"]: undefined }, async () => {
    t.mock.timers.enable({ apis: ['Date'] });
    try {
      assert.equal(await sessionMountNamespaceWorks(bwrap), false);
      assert.equal(mountNamespaceProbeResult(bwrap), false);
      assert.equal(await count(), 1);

      // Flip bwrap to succeed, but stay inside the 5-minute negative TTL: cached false must hold.
      await setMode('pass');
      t.mock.timers.tick(5 * 60_000 - 1);
      assert.equal(await sessionMountNamespaceWorks(bwrap), false, 'negative cache holds before 5 minutes');
      assert.equal(mountNamespaceProbeResult(bwrap), false);
      assert.equal(await count(), 1, 'probe does not re-run before 5-minute TTL expires');

      // At 5 minutes the negative entry expires and the next probe recovers automatically.
      t.mock.timers.tick(1);
      assert.equal(mountNamespaceProbeResult(bwrap), undefined, 'expired negative result clears synchronous probe cache');
      assert.equal(await sessionMountNamespaceWorks(bwrap), true, 'probe retries after 5-minute TTL and recovers');
      assert.equal(mountNamespaceProbeResult(bwrap), true);
      assert.equal(await count(), 2);

      // Positive results stay cached beyond 5 minutes.
      await setMode('fail');
      t.mock.timers.tick(10 * 60_000);
      assert.equal(await sessionMountNamespaceWorks(bwrap), true, 'positive result remains cached');
      assert.equal(mountNamespaceProbeResult(bwrap), true);
      assert.equal(await count(), 2);
    } finally {
      t.mock.timers.reset();
    }
  });
});

test(`${proof} — repeated bwrap failure re-arms the 5-minute TTL and coordinatorConfinementRefusal recovers after TTL`, async t => {
  const root = await temporaryDirectory('bwrap-probe-ttl-refusal');
  const { bwrap, count, setMode } = await makeFakeBwrap(root);
  const repo = join(root, 'repo');
  const session = join(root, 'session');
  spawnSync('git', ['init', '-q', repo], { stdio: 'inherit' });
  spawnSync('mkdir', ['-p', session]);

  await withEnv({ MAINWORKS_CONFINEMENT: undefined, [legacyPrefix + "_CONFINEMENT"]: undefined }, async () => {
    t.mock.timers.enable({ apis: ['Date'] });
    try {
      const firstRefusal = await coordinatorConfinementRefusal({ kind: 'worker', args: [], coordinatorRoot: repo, sessionDirectory: session, platform: 'linux', bwrap });
      assert.match(firstRefusal ?? '', /unprivileged namespaces bubblewrap needs/);
      assert.equal(await count(), 1);

      // Still failing at 5 minutes: re-probes once and re-arms another 5-minute TTL.
      t.mock.timers.tick(5 * 60_000);
      const secondRefusal = await coordinatorConfinementRefusal({ kind: 'worker', args: [], coordinatorRoot: repo, sessionDirectory: session, platform: 'linux', bwrap });
      assert.match(secondRefusal ?? '', /unprivileged namespaces bubblewrap needs/);
      assert.equal(await count(), 2);

      await setMode('pass');
      t.mock.timers.tick(4 * 60_000);
      assert.ok(await coordinatorConfinementRefusal({ kind: 'worker', args: [], coordinatorRoot: repo, sessionDirectory: session, platform: 'linux', bwrap }), 'still cached during second 5-minute TTL');
      assert.equal(await count(), 2);

      t.mock.timers.tick(60_000);
      assert.equal(await coordinatorConfinementRefusal({ kind: 'worker', args: [], coordinatorRoot: repo, sessionDirectory: session, platform: 'linux', bwrap }), null, 'refusal clears after second TTL once bwrap works');
      assert.equal(await count(), 3);
    } finally {
      t.mock.timers.reset();
    }
  });
});

test(`${proof} — sendImagePipe compresses streams with gzip and host-shim receive-image handles compressed, uncompressed, and corrupt streams`, async () => {
  const root = await temporaryDirectory('compressed-image-send');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const shim = join(root, 'host-shim');
  const loadedFile = join(root, 'loaded-bytes');
  const wireFile = join(root, 'wire-bytes');
  const payloadFile = join(root, 'payload');
  spawnSync('mkdir', ['-p', bin, home]);

  // Realistic compressible image payload (~256 KiB).
  const payload = Buffer.from(JSON.stringify({ name: warmTag, layer: 'node_modules/package-content/'.repeat(9000) }));
  await writeFile(payloadFile, payload);
  await writeFile(shim, hostShimScript, { mode: 0o755 });
  await chmod(shim, 0o755);

  // Fake docker CLI: save emits payloadFile, load captures stdin to loadedFile, image inspect succeeds once loaded.
  const docker = join(bin, 'docker');
  await writeFile(docker, `#!/bin/sh
case "$1" in
  save) exec cat '${payloadFile}' ;;
  load) cat > '${loadedFile}' && exit 0 ;;
  image)
    if [ "$2" = inspect ]; then
      if [ -f '${loadedFile}' ]; then
        if [ "$3" = --format ]; then printf 'sha256:%s\\n' '${'1'.repeat(64)}'; fi
        exit 0
      fi
      exit 1
    fi
    exit 0 ;;
  images) exit 0 ;;
esac
exit 0
`, { mode: 0o755 });

  // 1. Verify sendImagePipe compresses over the wire with gzip (magic bytes + significant compression ratio).
  await sendImagePipe(
    runChild,
    meteredSource => `${meteredSource} > ${shellQuote(wireFile)}`,
    `${shellQuote(docker)} save ${shellQuote(warmTag)}`,
    30_000,
  );
  const wire = await readFile(wireFile);
  assert.equal(wire[0], 0x1f, 'compressed wire stream starts with gzip magic byte 0x1f');
  assert.equal(wire[1], 0x8b, 'compressed wire stream starts with gzip magic byte 0x8b');
  assert.ok(wire.length < payload.length / 4, `expected >4x compression on compressible payload, got ${wire.length} vs ${payload.length} bytes`);
  assert.deepEqual(gunzipSync(wire), payload, 'wire stream decompresses to exact original payload');

  // 2. End-to-end: sendImagePipe -> host-shim receive-image -> fake docker load receives exact uncompressed bytes.
  await sendImagePipe(
    (command, args, options) => runChild(command, args, { ...options, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, MAINWORKS_SHIM: shim, SSH_ORIGINAL_COMMAND: `receive-image ${warmTag}` } }),
    meteredSource => `${meteredSource} | sh ${shellQuote(shim)}`,
    `${shellQuote(docker)} save ${shellQuote(warmTag)}`,
    30_000,
  );
  assert.deepEqual(await readFile(loadedFile), payload, 'host-shim decompresses gzip stream before docker load');

  // 3. Backward compatibility: host-shim receive-image still accepts uncompressed streams directly.
  const rawPayload = Buffer.from(JSON.stringify({ name: warmTag, raw: true }));
  const rawResult = spawnSync('sh', [shim], {
    input: rawPayload,
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, MAINWORKS_SHIM: shim, SSH_ORIGINAL_COMMAND: `receive-image ${warmTag}` },
  });
  assert.equal(rawResult.status, 0, `uncompressed receive-image failed: ${rawResult.stderr.toString()}`);
  assert.deepEqual(await readFile(loadedFile), rawPayload, 'host-shim passes uncompressed stream straight through to docker load');

  // 4. Truncated/corrupt gzip stream is rejected cleanly instead of silently succeeding.
  const truncated = gzipSync(payload).subarray(0, 32);
  const corruptResult = spawnSync('sh', [shim], {
    input: truncated,
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, MAINWORKS_SHIM: shim, SSH_ORIGINAL_COMMAND: `receive-image ${warmTag}` },
  });
  assert.notEqual(corruptResult.status, 0, 'truncated gzip stream must fail receive-image');
});

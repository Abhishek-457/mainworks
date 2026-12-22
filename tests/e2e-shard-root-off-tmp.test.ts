import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { hostFilesystemWords } from '../src/master/confinement.js';
import { catalogHosts, readShardHosts } from '../src/merge-writer/remote-shards.js';
import { temporaryDirectories } from '../src/runtime-environment.js';
import { patchEnv } from './helpers/env.js';
import { dockerCreates, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-4880: Trace and pin the shared defects behind the 12-04 12:54Z 26-case daily diagnostics failure:
// 1. src/host-shim.ts mounted run-e2e's short root at /var/tmp/g-XXXXXX inside the container, so
//    bwrap's `--bind scratch /var/tmp` hid the checkout in 18 confinement/sandbox cases and
//    durableCheckout rejected it in e2e:clean-host-npx-up.
// 2. shardedCatalog's runHere did not mark its local-only shards localOnly, letting runMergeTrial
//    bounce local-only cases (e.g. e2e:private-root-trial-assets) back to a remote read-only host.
// 3. tests/post-merge-review-launch.test.ts hardcoded '/var/tmp' for worktreeRoot, failing EROFS.

const image = 'mainworks-trial:gy-4880-e2e-root';
const repository = join(import.meta.dirname, '..');

let hosts: ShardHostsFixture;
let repo: { root: string; sha: string };
let restoreEnv: (() => void) | undefined;

before(async () => {
  hosts = await shardHosts('gy-4880-hosts', ['box'], { [image]: `sha256:${'4880'.repeat(16)}` });
  repo = await shardRepository('gy-4880-repo', [], {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
    'mainworks.json': JSON.stringify({
      delivery: { mode: 'local', applications: [{ id: 'app', kind: 'static', directory: 'public', build: null }] },
    }),
    'public/index.html': 'ok\n',
    'e2e/cases/probe.json': JSON.stringify({
      id: 'probe',
      title: 'Minimal e2e probe',
      tags: ['api'],
      target: 'any',
      required: false,
      steps: [{ kind: 'command', name: 'noop', run: 'node -e "console.log(process.cwd())"', timeoutSeconds: 30 }],
    }),
  });
  restoreEnv = patchEnv({
    MAINWORKS_TRIAL_IMAGE: image,
    MAINWORKS_STANDIN_NODE_MODULES: join(repository, 'node_modules'),
    PATH: `${hosts.bin}:${process.env.PATH}`,
  });
});

after(() => restoreEnv?.());

test('integration:gy-4880-e2e-root-off-var-tmp — remote run-e2e mounts its short shard root outside /tmp and /var/tmp so bwrap and durableCheckout keep the checkout intact', { timeout: 120_000 }, async () => {
  const run: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  const remote = await catalogHosts({
    root: repo.root,
    commit: repo.sha,
    image,
    hosts: ['gy-compute@box'],
    run,
    deadline: Date.now() + 90_000,
    read: async (named, transport) => (await readShardHosts(named, run, 2, transport)).map((reading, index) => index === 0
      ? { ...reading, cores: 2, busy: 2, steal: 0, celsius: null }
      : { ...reading, cores: 4, busy: 0, steal: 0, celsius: 45, away: false }),
  });
  try {
    const results = await remote.run('gy-compute@box', 0, ['e2e:probe']);
    assert.deepEqual([results[0]?.proof, results[0]?.executed, results[0]?.failed], ['e2e:probe', 1, 0]);
  } finally {
    await remote.close();
  }

  const creates = await dockerCreates(hosts.state('box'));
  const argv = creates.at(-1)!;
  const envEntries = argv.filter((_, i) => argv[i - 1] === '--env');
  const rootEnv = envEntries.find(entry => entry.startsWith('MAINWORKS_E2E_ROOT='));
  assert.ok(rootEnv, `expected MAINWORKS_E2E_ROOT in container env: ${JSON.stringify(envEntries)}`);
  const containerRoot = rootEnv.slice('MAINWORKS_E2E_ROOT='.length);
  const mounts = argv.filter((_, i) => argv[i - 1] === '--mount');
  assert.ok(
    mounts.some(mount => mount.startsWith('type=bind,src=') && mount.endsWith(`,dst=${containerRoot}`)),
    `expected bind mount targeting ${containerRoot}: ${JSON.stringify(mounts)}`,
  );

  // Must not live under /tmp or /var/tmp (which durableCheckout rejects and bwrap replaces with scratch).
  const checkoutPath = join(containerRoot, 's-123456', 'c');
  for (const tempDir of temporaryDirectories()) {
    assert.ok(
      checkoutPath !== tempDir && !checkoutPath.startsWith(`${tempDir}/`),
      `container e2e checkout ${checkoutPath} must not sit under temporary directory ${tempDir}`,
    );
  }
  const bwrapWords = hostFilesystemWords('/tmp/scratch');
  const maskedTargets = bwrapWords.flatMap((word, i) => (word === '--bind' || word === '--tmpfs') ? [bwrapWords[i + (word === '--bind' ? 2 : 1)]!] : []);
  for (const target of maskedTargets) {
    assert.ok(
      checkoutPath !== target && !checkoutPath.startsWith(`${target}/`),
      `container e2e checkout ${checkoutPath} must not be masked by bwrap mount on ${target}`,
    );
  }
  assert.ok(Buffer.byteLength(checkoutPath) <= 28, `short container checkout path fits socket limit, got ${checkoutPath}`);
});

test('unit:gy-4880-catalog-local-stays-local — shardedCatalog runHere marks local-only diagnostic shards localOnly so runMergeTrial does not bounce them to a remote host', async () => {
  const trialCalls: { e2e: string[]; localOnly?: boolean }[] = [];
  const files: Record<string, string> = {
    'mainworks.json': JSON.stringify({ delivery: { mode: 'local', applications: [] } }),
    'tests/helpers/timing-baseline.json': JSON.stringify({ files: {} }),
    'e2e/cases/needs-docker.json': JSON.stringify({
      id: 'needs-docker', title: 'Uses docker and /var/tmp', tags: ['isolation', 'trial'], target: 'any', required: false,
      steps: [{ kind: 'command', name: 'run', run: 'node --import tsx tests/helpers/run-tests.ts tests/needs-docker.test.ts', timeoutSeconds: 30 }],
    }),
    'tests/needs-docker.test.ts': "import { temporaryDirectory } from './helpers/temp-dirs.js';\n// uses /var/tmp and docker\n",
  };
  const ports = batchGatePorts({
    baseBranch: 'main',
    now: () => Date.parse('2026-12-04T12:54:00Z'),
    fetch: async () => 'a'.repeat(40),
    merge: async () => ({ ok: true as const, mergeSha: 'a'.repeat(40) }),
    push: async () => 'pushed',
    holds: async () => true,
    record: async () => undefined,
    git: async (args: readonly string[]) => {
      if (args[0] === 'ls-tree') return args.includes('-r') ? 'e2e/cases/needs-docker.json\n' : 'needs-docker.json\n';
      if (args[0] === 'grep') return '';
      if (args[0] === 'show') {
        const path = args[1]!.slice(args[1]!.indexOf(':') + 1);
        if (path in files) return files[path]!;
        throw new Error(`missing ${path}`);
      }
      return '';
    },
    gate: {
      repository: 'owner/project',
      catalogHosts: async () => ({
        hosts: [{ name: 'gy-compute@box', cores: 8, busy: 0, steal: 0, celsius: 45, away: false, sandbox: true }],
        run: async () => [],
        close: async () => undefined,
      }),
    },
    trial: async (_sha: string, _files: readonly string[], item: { criteria: { proofs?: string[] }[]; localOnly?: boolean }) => {
      const proofs = item.criteria.flatMap((c: { proofs?: string[] }) => c.proofs ?? []).filter((p: string) => p.startsWith('e2e:'));
      trialCalls.push({ e2e: proofs, localOnly: item.localOnly });
      return {
        build: 'pass',
        tests: { passed: [], failed: [] },
        e2e: proofs.map((proof: string) => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })),
      } as never;
    },
  } as never, [], () => 'a'.repeat(40));

  await ports.diagnose!('a'.repeat(40));
  const localCatalogCall = trialCalls.find(call => call.e2e.includes('e2e:needs-docker'));
  assert.ok(localCatalogCall, `expected local catalog trial call for e2e:needs-docker: ${JSON.stringify(trialCalls)}`);
  assert.equal(localCatalogCall.localOnly, true, 'shardedCatalog runHere must mark its local-only shard localOnly');
});

test('unit:gy-4880-post-merge-no-hardcoded-var-tmp — tests/post-merge-review-launch.test.ts does not hardcode /var/tmp for worktreeRoot', async () => {
  const source = await readFile(join(repository, 'tests', 'post-merge-review-launch.test.ts'), 'utf8');
  assert.doesNotMatch(source, /temporaryDirectory\([^)]*['"]\/var\/tmp['"]/, 'post-merge-review-launch.test.ts must not hardcode /var/tmp');
});

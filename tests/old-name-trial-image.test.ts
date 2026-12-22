import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ensureTrialImage, provisionTrialImage, trialImageInputsDigest } from '../src/install/trial-image.js';
import { trialContainerImage } from '../src/merge-writer/trial-container.js';
import { migrateTrialImage } from '../src/install/old-name-migration.js';
import type { CommandResult } from '../src/install/transport.js';
import { legacyName } from '../bin/legacy-names.mjs';

// GY-5025: a host from before the rename holds the trial image under its former name, without the trial
// paths the renamed release reads (/etc/mainworks-trial, /opt/mainworks-*). Whether the install provisions
// its image or a trial looks for it, the move is the one GY-5239's module makes: the image takes the new
// name with the new paths beside the old ones, and nothing is pulled or built again.
const former = `${legacyName}-trial:local`;
const oldPaths = [`/etc/${legacyName}-trial`, `/opt/${legacyName}-browsers`, `/opt/${legacyName}-hard-math-oracle`];
const newPaths = ['/etc/mainworks-trial', '/opt/mainworks-browsers', '/opt/mainworks-hard-math-oracle'];

/** Docker as a stand-in: each image holds a list of paths; a probe container answers from them; a build from an image adds the new paths; a buildx build makes a new image. */
function dockerStandIn() {
  const images = new Map<string, string[]>([[former, [...oldPaths]]]);
  const log: string[] = [];
  const run = async (args: string[], input?: string): Promise<CommandResult> => {
    const words = args.join(' ');
    log.push(words);
    if (args[0] === 'buildx') {
      images.set(args[args.indexOf('--tag') + 1]!, [...newPaths]);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'build') {
      // The one build the move makes: FROM the former image, as root, a link for each old path under its new name; the user restored.
      const dockerfile = input!;
      assert.match(dockerfile, new RegExp(`^FROM ${former}\\nUSER root\\nRUN set -e; `));
      assert.match(dockerfile, /USER node\n$/);
      images.set(args[args.indexOf('--tag') + 1]!, [...oldPaths, ...newPaths]);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'image' && args[1] === 'ls') return { code: 0, stdout: `${[...images.keys()].join('\n')}\n`, stderr: '' };
    const image = args.find(arg => images.has(arg));
    if (!image) return { code: 125, stdout: '', stderr: `docker: Error response from daemon: No such image: ${args.at(-1)}` };
    if (args[0] === 'run') {
      const probe = /test -e (\S+) && test ! -e (\S+)/.exec(args.at(-1)!);
      const paths = images.get(image)!;
      return probe ? { code: paths.includes(probe[1]!) && !paths.includes(probe[2]!) ? 0 : 1, stdout: '', stderr: '' } : { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'image' && args[1] === 'inspect') return { code: 0, stdout: args.includes('{{.Config.User}}') ? 'node\n' : '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { images, log, run, transport: { description: 'docker stand-in', exec: async (program: string, args: string[], options?: { input?: string }) => program === 'docker' ? run(args, options?.input) : { code: 1, stdout: '', stderr: '' }, putFile: async () => {} } };
}

test('unit:old-name-install-migrates — the trial image a host holds under its former name takes the new name with the new trial paths when a trial looks for it, and nothing is built or pulled again', async () => {
  const docker = dockerStandIn();
  const root = fileURLToPath(new URL('..', import.meta.url));
  await ensureTrialImage(root, docker.transport);
  assert.ok(docker.images.has(trialContainerImage), 'the image is there under its new name');
  assert.deepEqual([...docker.images.get(trialContainerImage)!, ...docker.images.get(former)!].sort(), [...newPaths, ...oldPaths, ...oldPaths].sort(), 'the new tag holds the new trial paths beside the old ones, and the old tag stays as it was');
  assert.equal(docker.log.filter(words => /^(build|pull)/.test(words) || words.startsWith('buildx')).length, 1, 'one build: the links; no trial image is built or pulled');
  const builds = docker.log.length;
  await ensureTrialImage(root, docker.transport);
  assert.equal(docker.log.slice(builds).some(words => /^(build|pull|buildx)/.test(words)), false, 'found under its new name, it is left alone');
});

test('unit:old-name-install-migrates — the install\'s own image provisioning moves the former trial image the same way instead of building the trial image again', async () => {
  const docker = dockerStandIn();
  const root = fileURLToPath(new URL('..', import.meta.url));
  const digest = trialImageInputsDigest(root);
  const label = `{{index .Config.Labels "mainworks.trial.inputs"}}`;
  // The former image was built from these inputs: it carries their digest, which the derived image inherits.
  const answers = docker.run;
  const transport = { ...docker.transport, exec: async (program: string, args: string[], options?: { input?: string }) => args.includes(label) && docker.images.has(args.at(-1)!) ? { code: 0, stdout: `${digest}\n`, stderr: '' } : answers(args, options?.input) };
  await provisionTrialImage({ sourceRoot: root, transport }, null);
  assert.ok(docker.images.has(trialContainerImage), 'the image is there under its new name');
  assert.ok(docker.log.every(words => !words.startsWith('buildx')), 'the trial image is not built again');
  assert.equal(docker.log.filter(words => words.startsWith('build ')).length, 1, 'only the links are built');
  assert.deepEqual([...docker.images.get(trialContainerImage)!].filter(path => path.startsWith('/etc/') || path.startsWith('/opt/')).sort(), [...newPaths, ...oldPaths].sort());
});

test('unit:old-name-install-migrates — an image built from other inputs is built again, the former image beside it or not: adoption is for a host that lacks the new one', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const digest = trialImageInputsDigest(root);
  const label = `{{index .Config.Labels "mainworks.trial.inputs"}}`;
  for (const withFormer of [true, false]) {
    const docker = dockerStandIn();
    if (!withFormer) docker.images.delete(former);
    // The image is there under its new name, built from inputs that are not these.
    docker.images.set(trialContainerImage, [...newPaths]);
    const answers = docker.run;
    const transport = { ...docker.transport, exec: async (program: string, args: string[], options?: { input?: string }) => args.includes(label) ? { code: 0, stdout: `${digest}outdated\n`, stderr: '' } : answers(args, options?.input) };
    await provisionTrialImage({ sourceRoot: root, transport }, null);
    assert.ok(docker.log.some(words => words.startsWith('buildx build')), `built again (former image present: ${withFormer})`);
    assert.ok(!docker.log.some(words => words.startsWith('build ') || words.startsWith('tag ')), 'not adopted: the links are not built and nothing is tagged');
  }
});

test('unit:old-name-install-migrates — a host whose Docker does not answer, or that holds no former trial image, reports nothing moved and builds nothing', async () => {
  const silent = { description: 'docker down', exec: async () => ({ code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }), putFile: async () => {} };
  const changes: string[] = [];
  assert.equal(await migrateTrialImage(silent, changes), false, 'not settled: asked again on the next start');
  assert.deepEqual(changes, []);
  const empty = dockerStandIn();
  empty.images.clear();
  assert.equal(await migrateTrialImage(empty.transport, changes), true, 'nothing old: settled');
  assert.deepEqual([changes, [...empty.images.keys()], empty.log.filter(words => /^(build|tag)/.test(words))], [[], [], []], 'nothing is tagged or built');
});

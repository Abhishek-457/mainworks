// GY-5205: a build machine for a Builder session whose warm test image is built by the real warm-build
// script. Docker is a stand-in that runs each container's /bin/sh script for real, under a container root
// that stands for the image's /home/node; `ssh` is a stand-in host helper that answers prepare-run with a
// run and starts run-session's agent at once. Everything between them (the warm build, the host's
// preparation, the session's start and its cooldown on failure) is the real runRemoteSession.
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultChildRun, type ChildRun } from '../../src/child-runner.js';
import { sessionCooldown } from '../../src/hosts.js';
import { runRemoteSession } from '../../src/remote-session.js';
import { gitRepo } from './git-repo.js';
import { temporaryDirectory } from './temp-dirs.js';

const dockerStandIn = String.raw`#!/usr/bin/env node
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const state = process.env.WARM_DOCKER_STATE, args = process.argv.slice(2);
const tagsFile = path.join(state, 'tags.json'), tags = fs.existsSync(tagsFile) ? JSON.parse(fs.readFileSync(tagsFile, 'utf8')) : {};
const save = () => fs.writeFileSync(tagsFile, JSON.stringify(tags));
const container = name => path.join(state, 'containers', name);
if (args[0] === 'image' && args[1] === 'inspect') {
  const name = args.at(-1);
  if (name === process.env.WARM_DOCKER_BASE) { console.log('sha256:' + '5205'.repeat(16)); process.exit(0); }
  if (tags[name]) { console.log(tags[name]); process.exit(0); }
  console.error('Error: No such image: ' + name); process.exit(1);
}
if (args[0] === 'images') { for (const name of Object.keys(tags)) if (name.split(':')[0] === args[1]) console.log(name); process.exit(0); }
if (args[0] === 'commit') {
  const [name, tag] = args.slice(-2), id = 'sha256:' + require('crypto').randomBytes(32).toString('hex');
  fs.cpSync(container(name), path.join(state, 'images', id.slice(7)), { recursive: true, verbatimSymlinks: true });
  tags[tag] = id; save(); process.exit(0);
}
if (args[0] === 'tag') { tags[args[2]] = tags[args[1]]; save(); process.exit(0); }
if (args[0] === 'image' && args[1] === 'rm') { delete tags[args[2]]; save(); process.exit(0); }
if (args[0] === 'rm') { fs.rmSync(container(args.at(-1)), { recursive: true, force: true }); process.exit(0); }
if (args[0] === 'run') {
  const name = args[args.indexOf('--name') + 1], image = args[args.indexOf('--entrypoint') + 2], root = container(name);
  fs.rmSync(root, { recursive: true, force: true });
  if (tags[image]) fs.cpSync(path.join(state, 'images', tags[image].slice(7)), root, { recursive: true, verbatimSymlinks: true });
  else fs.mkdirSync(path.join(root, 'home', 'node'), { recursive: true });
  const script = args.at(-1).replace(/(^|[\s"'(=:])\/(home\/node|deps|warm)\b/g, (_, before, dir) => before + root + '/' + dir);
  const ran = spawnSync('/bin/sh', ['-c', script], { stdio: 'inherit' });
  if (args.includes('--rm')) fs.rmSync(root, { recursive: true, force: true });
  process.exit(ran.status ?? 1);
}
console.error('docker stand-in: unexpected ' + args.join(' ')); process.exit(2);
`;

const npmStandIn = String.raw`#!/usr/bin/env node
const fs = require('fs'), path = require('path');
fs.mkdirSync(path.join(process.cwd(), 'node_modules', 'fixture-pkg'), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), 'node_modules', 'fixture-pkg', 'index.js'), 'module.exports = 1;\n');
`;

/** The host helper's side: prepare-run answers a run, run-session reads its request and says its agent started. */
const sshStandIn = String.raw`#!/usr/bin/env node
const words = process.argv.slice(2), verb = words.at(-1) ?? '';
require('fs').appendFileSync(process.env.WARM_SSH_LOG, verb + '\n');
if (words.includes('-G')) { console.log('hostname 127.0.0.1\nuser gy-compute'); process.exit(0); }
if (words.includes('-fNM') || words.includes('-O')) process.exit(0);
if (verb.startsWith('prepare-run ')) { console.log('run trial-5205'); process.exit(0); }
if (verb.startsWith('run-session ')) {
  let read = '';
  process.stdin.on('data', chunk => { read += chunk; if (read.split('\n').length > 2) { process.stderr.write('\x1emainworks-started {}\n'); process.exit(0); } });
} else process.exit(0);
`;

/** The launcher every head ships today; a head may no longer carry one under the former name (bin/legacy-names.mjs spells it). */
const launcher = fileURLToPath(new URL('../../bin/mainworks.mjs', import.meta.url));

/** A built entry whose dist/cli.mjs is `cli`: the build machine's warm build bundles it and starts it once with --help. */
export const builtEntryWriting = (cli: string) =>
  `import { mkdirSync, writeFileSync } from 'node:fs'; mkdirSync('dist', { recursive: true }); writeFileSync('dist/cli.mjs', ${JSON.stringify(cli)}); writeFileSync('dist/server.mjs', '');\n`;

/** Start one Builder session on a build machine for a head carrying `files`; the session's agent leaves `ran` behind. */
export async function launchOnWarmBuildHost(label: string, files: Record<string, string>) {
  const base = await temporaryDirectory(label), bin = join(base, 'bin'), state = join(base, 'docker');
  await mkdir(bin, { recursive: true });
  await mkdir(join(state, 'containers'), { recursive: true });
  for (const [name, text] of Object.entries({ docker: dockerStandIn, npm: npmStandIn, ssh: sshStandIn })) { await writeFile(join(bin, name), text); await chmod(join(bin, name), 0o755); }
  // The stand-ins are CommonJS wherever the scratch directory sits, even under a module package.
  await writeFile(join(bin, 'package.json'), '{"type":"commonjs"}\n');
  const manifest = { name: 'fixture', version: '1.0.0', bin: { mainworks: 'bin/mainworks.mjs' } };
  const { root } = await gitRepo({ root: join(base, 'repo'), message: 'head', files: {
    'package.json': `${JSON.stringify(manifest)}\n`,
    'package-lock.json': `${JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: { '': manifest } })}\n`,
    'bin/mainworks.mjs': await readFile(launcher, 'utf8'),
    ...files,
  } });
  const image = 'mainworks-trial:local', target = 'gy-compute@warm-build', hostsFile = join(base, 'hosts.json'), sshLog = join(base, 'ssh.log');
  await writeFile(hostsFile, JSON.stringify([{ target, sessions: 2, addedAt: new Date().toISOString() }]));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, WARM_DOCKER_STATE: state, WARM_DOCKER_BASE: image, WARM_SSH_LOG: sshLog };
  const run: ChildRun = (command, args, options) => defaultChildRun(command, args, { ...options, env: { ...env, ...options?.env } });
  let printed = '', local = false;
  const sink = { write(text: string) { printed += text; return true; } } as NodeJS.WritableStream;
  const previousPath = process.env.PATH;
  process.env.PATH = env.PATH;
  process.env.WARM_SSH_LOG = sshLog;
  let code: number;
  try {
    code = await runRemoteSession({ target, worktree: root, homes: [], cli: join(base, 'cli', 'mainworks.mjs'), image, hostsFile, run,
      argv: ['true'], localArgv: [process.execPath, '-e', 'process.exit(0)'], env: {}, startupTimeoutMs: 60_000, onLocal: () => { local = true; }, output: sink, errors: sink });
  } finally { process.env.PATH = previousPath; delete process.env.WARM_SSH_LOG; }
  const tags = existsSync(join(state, 'tags.json')) ? JSON.parse(await readFile(join(state, 'tags.json'), 'utf8')) as Record<string, string> : {};
  const warm = Object.entries(tags).find(([tag]) => tag.startsWith('mainworks-warm:'));
  return {
    code, printed, local, cooldown: await sessionCooldown(target, hostsFile),
    verbs: existsSync(sshLog) ? (await readFile(sshLog, 'utf8')).split('\n').filter(Boolean) : [],
    warmHome: warm ? join(state, 'images', warm[1].slice(7), 'home', 'node') : null,
  };
}

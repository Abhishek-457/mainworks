import { installedSetting, legacyName } from './legacy-names.mjs';
// GY-3214: `npx @cryptob1/mainworks …` on a host with no Mainworks checkout. The published package is this
// launcher alone; the code it runs is a Git checkout of Mainworks's upstream at the commit the
// package was published from, under the install's own directory, so the loop, `mainworks upgrade`
// and the deploy watch move it with Git like any other install.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { currentCliPath, prepareCliRelease } from './cli-release.mjs';
// GY-3711: an existing ~/.config/mainworks is kept; a fresh home gets ~/.config/mainworks (src/install/layout.ts).
const configHome = () => !existsSync(join(homedir(), '.config', legacyName)) || existsSync(join(homedir(), '.config', 'mainworks')) ? join(homedir(), '.config', 'mainworks') : join(homedir(), '.config', legacyName);

/** The release tree this host runs for the repository `args` or the working directory names, cloned and installed on first use. */
export async function releaseRoot(packageRoot, args) {
  const flag = args.findIndex(arg => arg === '--repo' || arg.startsWith('--repo='));
  let repository = flag < 0 ? '' : args[flag].startsWith('--repo=') ? args[flag].slice(7) : args[flag + 1] ?? '';
  if (!repository) {
    try { repository = /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(execFileSync('git', ['config', '--get', 'remote.origin.url'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())?.[1] ?? ''; } catch { /* not a checkout */ }
  }
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(repository);
  if (!match) { console.error('Run this in your repository\'s checkout: npx @cryptob1/mainworks up --repo OWNER/NAME'); process.exit(1); }
  const directory = join(installedSetting('CONFIG_HOME', process.env) ?? configHome(), `${match[1]}-${match[2]}`.toLowerCase().replace(/[^a-z0-9._-]/g, '-'));
  // An installed host runs the release it serves, which the deploy watch moves.
  const current = currentCliPath(directory);
  if (existsSync(join(current, 'bin', 'mainworks.mjs'))) return realpathSync(current);
  const { mainworksCommit: commit, mainworksUpstream: upstream } = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  console.error(`[mainworks] Fetching Mainworks ${commit.slice(0, 12)} into ${directory} (a few minutes, once)`);
  const run = (command, words, options = {}) => {
    // The children's output goes to stderr: stdout is the command's own (up --json).
    if (spawnSync(command, words, { cwd: options.cwd, stdio: ['ignore', 2, 2] }).status !== 0) throw new Error(`${command} ${words.join(' ')} failed`);
  };
  const release = await prepareCliRelease(directory, upstream, commit, run);
  symlinkSync(release, current);
  return release;
}

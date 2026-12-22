import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './git-repo.js';

/**
 * This repository at its served revision (the checkout's HEAD unless named), in a clone under `scratch`
 * that holds no working tree, its origin/main at that revision as on an install serving main.
 */
export async function servedClone(checkout: string, scratch: string, served = git(checkout, 'rev-parse', 'HEAD')) {
  const clone = join(scratch, 'repository');
  // A trial host's checkout belongs to another user: trust it for this clone. Git clears -c for the local upload-pack, so the trust is a global config file.
  const trust = join(scratch, 'gitconfig');
  writeFileSync(trust, '[safe]\n\tdirectory = *\n');
  execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', checkout, clone], { env: { ...process.env, GIT_CONFIG_GLOBAL: trust } });
  // GY-5275: the clone's main is the checkout's local main, which can be months behind; every status read then walks every commit between it and the served revision.
  git(clone, 'update-ref', 'refs/remotes/origin/main', served);
  return { clone, served };
}

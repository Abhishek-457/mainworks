import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** git as a merge trial sees it (GY-5680): `worktree add` checks out a tree holding this repository's mainworks.json and
 * package.json, and `cat-file -e REV:PATH` answers from that tree, failing for a path it lacks, as git does. */
export async function answerCheckout(checkout: { worktree: string }, command: string, args: string[]) {
  if (command !== 'git') return;
  if (args.includes('worktree') && args.includes('add')) {
    checkout.worktree = args[args.indexOf('--detach') + 1]!;
    await mkdir(checkout.worktree, { recursive: true });
    for (const file of ['mainworks.json', 'package.json']) await writeFile(join(checkout.worktree, file), readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
  }
  if (args.includes('cat-file')) {
    const [rev, path] = args.at(-1)!.split(/:(.*)/s);
    if (!checkout.worktree || !existsSync(join(checkout.worktree, path!))) throw Object.assign(new Error('exit 128'), { status: 128, stdout: '', stderr: `fatal: path '${path}' does not exist in '${rev}'` });
  }
}

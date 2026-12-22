import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// GY-5310: the fake git for a declaration-reading merge trial. Its checkout holds this repository's own
// mainworks.json, and `git cat-file -e <sha>:<path>` answers from that checkout, so the trial's
// mainworks.json-first lookup (GY-5075) finds what the commit really holds instead of every name.
export function declarationTrialGit() {
  let worktree: string | null = null;
  return async (command: string, args: string[]): Promise<string | undefined> => {
    if (command !== 'git') return undefined;
    if (args.includes('worktree') && args.includes('add')) {
      worktree = args[args.indexOf('--detach') + 1]!;
      await mkdir(join(worktree, 'scripts'), { recursive: true });
      await writeFile(join(worktree, 'mainworks.json'), readFileSync(new URL('../../mainworks.json', import.meta.url), 'utf8'));
    }
    const probe = args.indexOf('cat-file');
    if (probe >= 0 && args[probe + 1] === '-e') {
      const path = args[probe + 2]!.slice(args[probe + 2]!.indexOf(':') + 1);
      if (!worktree || !existsSync(join(worktree, path))) throw Object.assign(new Error(`fatal: path '${path}' does not exist`), { status: 128, stdout: '' });
    }
    return undefined;
  };
}

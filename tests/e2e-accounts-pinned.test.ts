import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFileSync, type PathLike } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import * as waits from './helpers/until.js';

// GY-5826: e2e:accounts flaked on main. tests/borrowed-session-yield-keeps-attempt.test.ts waited for the session's mirrored
// progress.txt with a look (existsSync) and then a read, and the mirror replaced the file between the two: the session's first
// sync caught the file before its writer finished, so its next frame ran git clean and read-tree over this machine's worktree
// again (src/remote-session.ts, mirror). The read threw ENOENT, the session outlived the test, and the file ran to its 300 s bound.
// The re-run passed.
// Seam: the one interleaving at the file a wait reads — there for the look, gone for the read after it, back for the next —
// through fs.promises.readFile, against the real wait helpers, with no host and no lengthened bound. On the base tip every case
// fails: untilMirrors and readWhenPresent are not there, untilWritten's look-then-read throws the observed ENOENT, and the session
// test still looks before it reads.

const proof = 'unit:e2e-accounts-pinned';

/** The seam at `file`, which holds an unfinished write: the first read finds it taken — the session's mirror runs git clean over this
 * machine's worktree — and the next finds `text`, which its read-tree wrote back. The file is there before, so a look that precedes
 * the read sees it. */
async function takenBeforeFirstRead(file: string, text: string) {
  const promises = fs.promises as unknown as { readFile: (path: PathLike, ...rest: unknown[]) => Promise<unknown> };
  const real = promises.readFile;
  let taken = 0;
  promises.readFile = async (path, ...rest) => {
    if (path !== file || taken) return real(path, ...rest);
    taken++;
    await rm(file);
    try { return await real(path, ...rest); } finally { await writeFile(file, text); }
  };
  syncBuiltinESMExports();
  return { taken: () => taken, restore: () => { promises.readFile = real; syncBuiltinESMExports(); } };
}

test(`${proof} — a mirrored file the mirror takes between a look and its read is not here yet, and the wait still ends on the host's text`, async () => {
  const directory = await temporaryDirectory('e2e-accounts-pinned'), worktree = join(directory, 'GY-1-1'), checkout = join(directory, 'checkout');
  await mkdir(worktree); await mkdir(checkout);
  const progress = `${Date.now()}\n`;
  await writeFile(join(checkout, 'progress.txt'), progress);
  // The session's first sync mirrored the file before its writer finished.
  await writeFile(join(worktree, 'progress.txt'), '');
  const mirror = await takenBeforeFirstRead(join(worktree, 'progress.txt'), progress);
  try {
    assert.equal(await waits.untilMirrors(join(worktree, 'progress.txt'), join(checkout, 'progress.txt'), 'the session\'s work is mirrored here', 5_000, 20), progress);
    assert.equal(mirror.taken(), 1, 'the seam took the mirrored file before exactly one read');
  } finally { mirror.restore(); }
});

test(`${proof} — a mirrored file that still reads differently from the host's is not here yet, and the wait ends on the host's text once they read the same`, async () => {
  const directory = await temporaryDirectory('e2e-accounts-pinned'), worktree = join(directory, 'GY-1-1'), checkout = join(directory, 'checkout');
  await mkdir(worktree); await mkdir(checkout);
  const progress = `${Date.now()}\n`;
  await writeFile(join(checkout, 'progress.txt'), progress);
  await writeFile(join(worktree, 'progress.txt'), 'earlier work\n');
  let settled = false;
  const waiting = waits.untilMirrors(join(worktree, 'progress.txt'), join(checkout, 'progress.txt'), 'the session\'s work is mirrored here', 5_000, 20).then(text => { settled = true; return text; });
  await sleep(50);
  assert.equal(settled, false, 'a mirrored file that reads differently from the host\'s does not end the wait');
  await writeFile(join(worktree, 'progress.txt'), progress);
  assert.equal(await waiting, progress);
});

test(`${proof} — a file another process has created and not yet written is not here yet, and untilWritten still ends with its text`, async () => {
  const directory = await temporaryDirectory('e2e-accounts-pinned'), ranHere = join(directory, '.ran-here');
  await writeFile(ranHere, '');
  const writer = await takenBeforeFirstRead(ranHere, 'true');
  try {
    assert.equal(await waits.untilWritten(ranHere, 'the attempt goes on here', 5_000, 20), 'true');
    assert.equal(writer.taken(), 1, 'the seam took the written file before exactly one read');
  } finally { writer.restore(); }
});

test(`${proof} — the session test waits for the mirrored work and the local attempt's record with one read each, under its own bounds`, () => {
  const source = readFileSync(resolve('tests/borrowed-session-yield-keeps-attempt.test.ts'), 'utf8');
  assert.match(source, /untilMirrors\(join\(worktree, 'progress\.txt'\), join\(checkout, 'progress\.txt'\), 'the session\\'s work is mirrored here', 30_000, 25\)/);
  assert.match(source, /released\.length > 0 \|\| await readWhenPresent\(here\), 'the attempt goes on here or is released', 60_000, 25\)/);
  assert.doesNotMatch(source, /existsSync\(join\(worktree, 'progress\.txt'\)\)/, 'no look precedes the read of the mirrored file');
  assert.doesNotMatch(source, /existsSync\(here\)/, 'no look precedes the read of the local attempt\'s record');
});

test(`${proof} — readWhenPresent treats only a missing file as not yet present, and rethrows other read failures`, async () => {
  const directory = await temporaryDirectory('e2e-accounts-pinned');
  assert.equal(await waits.readWhenPresent(join(directory, 'missing.txt')), undefined);
  await assert.rejects(() => waits.readWhenPresent(directory), (error: NodeJS.ErrnoException) => error.code === 'EISDIR');
});

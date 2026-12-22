import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { GateRecord } from '../src/batch-gate.js';
import { backfillBreakages, breakageReport } from '../src/breakages.js';
import { scopeOf } from '../src/merge-writer/base-failure-hold.js';

// GY-5662 AC-3: the 12-10 breakages, found by hand before the release check recorded them, judged once over this repository's
// own history by the Builder check's selection.

/** This repository's git, with `show COMMIT:PATH` answered by one `git cat-file --batch` process: the dependency map of a real
 * test reads hundreds of files, and a process each outlasts a test file's bound on a loaded host. */
function repositoryGit(root: string) {
  const plain = async (args: string[]) => (await promisify(execFile)('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout;
  const batch = spawn('git', ['-C', root, 'cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'ignore'] });
  let held = Buffer.alloc(0), wake: (() => void) | undefined, turns: Promise<unknown> = Promise.resolve();
  const wakeAll = () => wake?.();
  batch.stdout.on('data', (chunk: Buffer) => { held = Buffer.concat([held, chunk]); wakeAll(); });
  batch.stdout.on('end', wakeAll);
  const wait = async (ready: () => boolean) => {
    while (!ready()) {
      if (batch.stdout.readableEnded) throw new Error('git cat-file --batch ended before it answered');
      await new Promise<void>(resolve => { wake = resolve; });
    }
  };
  const show = (spec: string) => {
    const turn = turns.then(async () => {
      batch.stdin.write(`${spec}\n`);
      await wait(() => held.indexOf(10) >= 0);
      const end = held.indexOf(10), header = held.subarray(0, end).toString().split(' ');
      held = held.subarray(end + 1);
      assert.equal(header[1], 'blob', `${spec} is a blob`);
      const size = Number(header[2]);
      await wait(() => held.length >= size + 1);
      const text = held.subarray(0, size).toString('utf8');
      held = held.subarray(size + 1);
      return text;
    });
    turns = turn.catch(() => {});
    return turn;
  };
  return { plain, git: async (args: string[]) => args[0] === 'show' && args[1]?.includes(':') ? show(args[1]!) : plain(args), close: () => { batch.stdin.end(); batch.kill(); } };
}

test('e2e:breakage-catch-rate — the 12-10 breakages are recorded from this repository\'s history, each with a verdict', { timeout: 280_000 }, async () => {
  const { plain, git, close } = repositoryGit(fileURLToPath(new URL('..', import.meta.url)));
  const shown: string[] = [], read = async (args: string[]) => { if (args[0] === 'show') shown.push(args[1]!); return git(args); };
  try {
    const tip = (await git(['rev-parse', 'HEAD'])).trim();
    const ports = { git: read, files: async (from: string, to: string) => (await git(['diff', '--name-only', from, to])).split('\n').filter(Boolean), testScope: (commit: string, file: string) => scopeOf(read, commit, [file]) };
    // A release-check revert recorded before the first verified commit after the upgrade does not skip the backfill.
    const reverted = { item: 'GY-1', head: tip, mergeSha: tip, before: tip, check: 'e2e:smoke', step: null, tests: [], at: '2026-12-10T17:00:00Z', via: 'release check revert', reached: [] };
    const record: Pick<GateRecord, 'breakages' | 'verifiedAt' | 'breakagesBackfilled'> = { verifiedAt: new Date().toISOString(), breakages: [reverted] };
    await backfillBreakages(ports, record, tip);
    assert.equal(record.breakagesBackfilled, true);
    // The batch answers exactly what `git show` does.
    for (const spec of shown) if (shown.indexOf(spec) % 200 === 0) assert.equal(await git(['show', spec]), await plain(['show', spec]), spec);
    assert.deepEqual(record.breakages![0], reverted, 'the revert\'s record stays');
    const byItem = Object.fromEntries(record.breakages!.map(entry => [entry.item, entry]));
    assert.equal(byItem['GY-5608']?.check, 'e2e:pipeline-gate-known-red');
    assert.equal(byItem['GY-5608']?.mergeSha, 'f1e4f08810f4a97ecbe3fb124ddd8c3011b75f29');
    assert.equal(byItem['GY-5608']?.head, 'd097acbadb907c94401b3273f58511b4c1cdd33c');
    assert.equal(byItem['GY-5025']?.check, 'e2e:sre-and-faults');
    assert.deepEqual(byItem['GY-5025']?.tests, ['tests/sre-report-fault.test.ts']);
    assert.equal(byItem['GY-5025']?.mergeSha, 'f4fc852fc7b59ed2fbaf9a652e4df27de63b6fcd');
    const report = breakageReport(record.breakages, Date.parse('2026-12-10T18:00:00Z'))!;
    const verdicts = [...report.caught, ...report.misses];
    for (const key of ['GY-5608', 'GY-5025']) assert.equal(verdicts.filter(line => line.startsWith(`${key} broke `)).length, 1, `the report gives ${key} one verdict`);
    assert.match(verdicts.find(line => line.startsWith('GY-5608'))!, /^GY-5608 broke e2e:pipeline-gate-known-red at step 1: (caught, its test reaches .+|missed, its test reaches no file GY-5608 changed)$/);
    assert.match(verdicts.find(line => line.startsWith('GY-5025'))!, /^GY-5025 broke e2e:sre-and-faults at step 4 \(sre-report-fault\): (caught, its test reaches .+|missed, its test reaches no file GY-5025 changed)$/);
    // Once judged, the backfill does not run again: a backfilled record later replaced stays replaced.
    record.breakages = [reverted];
    await backfillBreakages(ports, record, tip);
    assert.deepEqual(record.breakages, [reverted]);
    assert.ok(shown.length > 200, 'the selection read the two tests\' dependency maps');
  } finally { close(); }
});

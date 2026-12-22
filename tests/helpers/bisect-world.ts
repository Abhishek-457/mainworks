import { gateRecordPath, readGateRecord, runGate, writeGateRecord, type GateRecord } from '../../src/batch-gate.js';
import type { ServeLanding } from '../../src/merge-writer/serve-revert.js';
import { gatePortsFixture, gateRecord } from './gate-world.js';
import { temporaryDirectory } from './temp-dirs.js';
import { workFixture } from './work-fixture.js';

// GY-5607: main as a list of merges the test lands one at a time, its case e2e:journey failing on
// every commit from `breaks` until `fixed`, and a gate whose step runs past the bound when `slow`
// names it. Each release check reads and writes the gate record on disk, as the loop's checkpoint does.

export const minute = 60_000;
/** Commit `n` of main: 1 is the verified commit, each later one a merge of GY-n. */
export const sha = (n: number) => `c${n}e`.padEnd(40, '0');
export const shaNumber = (commit: string) => Number(commit.slice(1, commit.indexOf('e')));
export const check = 'e2e:journey';

export async function bisectWorld(label: string, options: { tip: number; breaks: number; fixed?: number }) {
  const file = gateRecordPath(await temporaryDirectory(label));
  let clock = Date.parse('2030-01-01T00:00:00Z'), top = options.tip;
  const main = () => Array.from({ length: top - 1 }, (_, index): ServeLanding => {
    const n = index + 2;
    return { sha: sha(n), before: sha(n - 1), subject: `Merge GY-${n}`, item: workFixture({ id: `work-${n}`, key: `GY-${n}`, title: `GY-${n}` }) };
  });
  const fails = (n: number) => n >= options.breaks && !(options.fixed !== undefined && n >= options.fixed);
  /** Every step run, as `n check…`; `slow` makes the next matching step run past the bound. */
  const runs: string[] = [], reverts: string[] = [];
  let slow: ((n: number, checks: readonly string[]) => boolean) | null = null;
  const ports = gatePortsFixture({
    now: () => clock, fetch: async () => sha(top), files: async () => ['src/a.ts'], catalog: async () => ['journey'], core: async () => ['journey'],
    landings: async (from, to) => main().slice(shaNumber(from) - 1, shaNumber(to) - 1),
    run: async (commit, checks) => {
      const n = shaNumber(commit);
      runs.push(`${n} ${checks.join(' ')}`);
      if (slow?.(n, checks)) { slow = null; clock += 46 * minute; }
      return checks.filter(entry => entry === check && fails(n));
    },
    revert: async target => { reverts.push(target.item.key); return { revertSha: 'f'.repeat(40) }; },
  });
  await writeGateRecord(file, gateRecord(sha(1)));
  return {
    runs, reverts, record: () => readGateRecord(file)!,
    /** Lands the next merge on main. */
    land: () => { top += 1; },
    slowAt: (match: (n: number, checks: readonly string[]) => boolean) => { slow = match; },
    /** One release check over the record on disk; returns its outcome and the steps it ran. */
    gate: async () => {
      const record: GateRecord = readGateRecord(file)!, from = runs.length;
      clock += minute;
      try { return { outcome: await runGate(ports, record), ran: runs.slice(from) }; } finally { await writeGateRecord(file, record); }
    },
  };
}

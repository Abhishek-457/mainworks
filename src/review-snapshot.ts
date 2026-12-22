// Concern: GY-5103 — the snapshot of the install's database a product review's served head reads,
// taken within the last day. The copy itself is scripts/review-snapshot.mjs, run as a tool the way
// the page capture is: it starts a throwaway Postgres cluster, and the launcher's own import graph
// must never reach the server's (tests/import-cycles.test.ts).
import { fileURLToPath } from 'node:url';
import type { ChildRun } from './child-runner.js';

export const reviewSnapshotTool = fileURLToPath(new URL('../scripts/review-snapshot.mjs', import.meta.url));

export interface ReviewSnapshot { directory: string; takenAt: string }

/**
 * The snapshot under `root` for the install's own `repository`, taken within the last day: the one
 * on disk while it is fresh, else a new copy of the install's ledger (the install's database from
 * DATABASE_URL, else its recorded deploy settings). Null when no database is named and none is
 * fresh; a copy that fails throws, and the review that asked for it could not run.
 */
export async function recentReviewSnapshot(root: string, repository: string, run: ChildRun, timeoutMs = 30 * 60_000): Promise<ReviewSnapshot | null> {
  const stdout = String(await run(process.execPath, ['--import', import.meta.resolve('tsx'), reviewSnapshotTool, root, repository], { cwd: root, timeoutMs }));
  return JSON.parse(stdout.trim().split('\n').at(-1) || 'null') as ReviewSnapshot | null;
}

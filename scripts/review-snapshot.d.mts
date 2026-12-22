/** Where the review snapshot lives: `<root>/.mainworks/database-snapshot`. */
export function reviewSnapshotDirectory(root: string): string;
export interface ReviewSnapshot { directory: string; takenAt: string }
/**
 * The snapshot under `root`, taken within the last day: the one on disk while it is that fresh,
 * else a new copy of the ledger at `databaseUrl`. Null when none is fresh and no database is named.
 */
export function recentReviewSnapshot(root: string, databaseUrl: string | null, now?: () => Date): Promise<ReviewSnapshot | null>;

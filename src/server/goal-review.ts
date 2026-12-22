// Concern: GY-5104 — `POST /api/work/:id/goal-review`: the loop's coordinator records the goal review
// of the goal this item is first in, with its screenshots, which the item's screenshot route serves.
import type pg from 'pg';
import { z } from 'zod';
import { once } from '../store/mutations.js';
import { save } from '../store.js';
import { decisionWork } from '../store/decision-read.js';
import { demand, type Principal } from '../model.js';
import { goalName } from '../model/project-memory.js';
import { goalReviewStates, type GoalReview } from '../model/goal-review.js';
import { productScreenshotBytesMax, screenshotUpload } from './review-verdict.js';
import type { Services } from './routes.js';

/** Every page a goal review opens (at most four), at both widths. */
const goalScreenshotsMax = 8;
export const goalReviewBodyLimit = goalScreenshotsMax * Math.ceil(productScreenshotBytesMax / 3) * 4 + 200_000;
const goalReviewBodySchema = z.object({
  goal: z.string().trim().min(1).max(120),
  state: z.enum(goalReviewStates),
  items: z.array(z.string().min(1).max(40)).max(500),
  shortfalls: z.array(z.object({ text: z.string().trim().min(1).max(1000), screenshot: z.string().min(1).max(200), key: z.string().max(40).optional() }).strict()).max(50).default([]),
  reason: z.string().trim().min(1).max(1000).optional(),
  evidence: z.object({ reading: z.string().trim().min(1).max(300), at: z.string().datetime(), served: z.string().max(64).nullable().optional() }).strict().optional(),
  screenshots: z.array(screenshotUpload.extend({ name: z.string().regex(/^goal-review-[a-z-]+-\d+\.png$/) })).max(goalScreenshotsMax).default([]),
}).strict();

/**
 * GY-5455: every item of the goal delivered now, as the work index holds a done item. The live loop's own read is open-only
 * (store.ts `coordinationSnapshot`: a cycle's open items and the last day's deliveries), so the items it posts name the
 * day's changes alone; a review recorded with those never covered the goal's older items, and the page — reading every
 * item — said the goal waited for the deploy while the review ran. An item still open, as one the review files, is not
 * one it walked. Read when the review starts ('running'); its verdict carries that set forward.
 */
const deliveredItems = async (db: pg.PoolClient, goal: string) =>
  (await db.query("SELECT closed->>'key' AS key, closed->>'goal' AS goal, closed->'closure' AS closure FROM work_index WHERE stage = 'done'")).rows
    .filter(row => row.goal && goalName(row.goal) === goal && !row.closure).map(row => row.key as string);

export async function recordGoalReview(services: Services, actor: Principal, id: string, body: unknown, key: string) {
  demand(actor.role === 'admin' || actor.role === 'coordinator', 'Only an admin or the loop\'s coordinator records a goal review', 403);
  const data = goalReviewBodySchema.parse(body);
  demand(key && key.length <= 200, 'An Idempotency-Key is required', 400);
  return services.engine.store.transaction(async (db: pg.PoolClient, now: Date) => once(db, actor, key, { id, data: { ...data, screenshots: data.screenshots.map(shot => shot.name) } }, async () => {
    const work = (await decisionWork(db, [id])).find(item => item.id === id || item.key === id);
    demand(work, 'Work item not found', 404);
    if (data.screenshots.length) await db.query("DELETE FROM product_review_screenshots WHERE work_id=$1 AND name LIKE 'goal-review-%'", [work!.id]);
    for (const shot of data.screenshots) {
      const bytes = Buffer.from(shot.bytes, 'base64');
      demand(bytes.length > 0 && bytes.length <= productScreenshotBytesMax, `Screenshot ${shot.name} must be at most ${productScreenshotBytesMax} bytes`, 400);
      await db.query('INSERT INTO product_review_screenshots(work_id,name,media_type,bytes) VALUES($1,$2,$3,$4) ON CONFLICT (work_id,name) DO UPDATE SET media_type=EXCLUDED.media_type, bytes=EXCLUDED.bytes', [work!.id, shot.name, shot.mediaType, bytes]);
    }
    const kept = data.screenshots.length ? data.screenshots.map(shot => shot.name) : work!.goalReview?.goal === data.goal ? work!.goalReview.screenshots : [];
    // The items are read once, as the review starts: its verdict covers those, not one merged while the judge ran.
    const prior = work!.goalReview?.goal === data.goal && data.state !== 'running' ? work!.goalReview.items : await deliveredItems(db, data.goal);
    const review: GoalReview = { goal: data.goal, state: data.state, at: now.toISOString(), items: [...new Set([...data.items, ...prior])], screenshots: kept, shortfalls: data.shortfalls, ...(data.reason ? { reason: data.reason } : {}), ...(data.evidence ? { evidence: data.evidence } : {}) };
    work!.goalReview = review;
    await save(db, work!, actor.id, 'goal-review.recorded', now, { goal: data.goal, state: data.state, shortfalls: data.shortfalls.length });
    return { recorded: true, key: work!.key, goal: data.goal, state: data.state, screenshots: kept };
  }), { itemLock: id });
}

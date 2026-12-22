// Concern: GY-5169 — the loop's one stage list. The delivery stages a change passes, in order.

/**
 * The delivery stages a change passes, in the loop's order. This is the one list the dashboard's
 * stage strip and Guide read: web/stages.ts keys every stage's word and timing by it, so a stage
 * the loop removes, renames or adds fails the web build until the dashboard follows. 193de141b6e6
 * dropped the per-head trial and the item page kept "Test merge".
 * - goal: the owner or the Lead files the item with its criteria.
 * - build: a worker writes the change.
 * - review: another agent checks it.
 * - queue: an approved head waits for the merge writer's next cycle.
 * - merge: the merge writer lands it on main.
 * - verify: the batch gate verifies a commit of main containing it, or reverts it (GY-5163).
 * - deploy: verified main deploys.
 */
export const deliveryStages = ['goal', 'build', 'review', 'queue', 'merge', 'verify', 'deploy'] as const;
export type DeliveryStage = typeof deliveryStages[number];

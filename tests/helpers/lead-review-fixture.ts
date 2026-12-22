// What e2e:lead-review-on-goal-events (tests/lead-review-on-goal-events.test.ts) files for a goal's last item and
// for its reactive-fix spike, as the case's `deliver` takes them, and the review its spike step matches.
// tests/e2e-lead-review-on-goal-events-pinned.test.ts files the same two items and holds them to the rule the Lead's
// plan review judges a merge by, so the case and that rule cannot drift apart unnoticed again (GY-5714).
export const goalLastItem = { title: 'Map columns fit 390 px', file: 'site/map.txt', options: { goal: 'Readable map', type: 'chore' } } as const;
/** Since GY-5597 the plan review counts a merge as a reactive fix when the flow numbers mark it so (a fault, a repair, a hotfix or priority 0), and an ordinary bug is none: GY-5694 titles the case's spike a hotfix, so its merge is the 1 of 2. */
export const reactiveFix = { title: 'Hotfix: fix the broken deploy alert', file: 'site/alert.txt', options: { type: 'bug' } } as const;
/** The reactive-spike review once the goal's item and the fix are the last day's two merges. */
export const spikeReview = /Reactive fixes are 1 of 2 merges in the last 24 hours \(50%, over 30%\)\. Review the plan/;

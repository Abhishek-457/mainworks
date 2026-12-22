import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { flowNumbers, type FlowItem } from '../src/flow-numbers.js';
import type { FlowReport } from '../src/server/flow.js';
import { FlowOutcomeCheck, flowOutcome } from '../web/pages/goals.js';

// GY-5538: a goal whose target names a flow measure reads its outcome as a line naming the measure, its unit and the
// target, with its verdict as the one status badge, and under it what sent work back in each window, largest first.
const now = Date.parse('2026-12-09T10:00:00Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const attempt = (claimed: number, ended: number | null, end: string | null) => ({ claimedAt: ago(claimed), endedAt: ended === null ? null : ago(ended), end });
/** Merged `at` minutes ago on its only attempt. */
const merged = (key: string, at: number, extra: Partial<FlowItem> = {}): FlowItem => ({ key, title: key, stage: 'done', stageEnteredAt: ago(at), mergedAt: ago(at), attempts: [attempt(at + 60, null, null)], events: [], ...extra });
/** Sent back `at` minutes ago, the attempt it ended recorded as the ledger records it. */
const sentBack = (key: string, at: number, reason: string, binding: string | null = null): FlowItem => ({ key, title: key, stage: 'build', stageEnteredAt: ago(at), mergedAt: null, attempts: [attempt(at + 60, at, 'released')], events: [{ kind: 'rework', at: ago(at), reason, binding }] });
/** Its builder's lease lapsed `at` minutes ago: ended with neither a merge nor a rework. */
const lapsed = (key: string, at: number): FlowItem => ({ key, title: key, stage: 'ready', stageEnteredAt: ago(at), mergedAt: null, attempts: [attempt(at + 60, at, 'expired')], events: [] });
/** The report GET /api/flow answers for these histories: each window's numbers as the server computes them. */
const report = (items: FlowItem[]): FlowReport => {
  const window = (hours: number) => flowNumbers(items, hours, now);
  return { '6h': window(6), '24h': window(24), '7d': window(168), attention: null, onboarding: [], asOf: ago(0), ageSeconds: 0 };
};
const review = 'GY-7: reviewer requested changes on 0123abcd', product = 'GY-3: product review requested changes on 0123abcd', conflict = 'GY-5: The base moved: merge conflicts in web/pages/goals.tsx';
/** The page's line for an outcome: its name, figures and target; its verdict's badge, as group and word; and its lines under Sent back. */
const shown = (outcome: NonNullable<ReturnType<typeof flowOutcome>>) => {
  const markup = renderToStaticMarkup(createElement('dl', null, createElement(FlowOutcomeCheck, { outcome })));
  return { line: [outcome.name, [...outcome.figures, outcome.target].join(' · ')].join(' '), badge: /data-status-badge="([\w-]+)"><span class="badge-dot" aria-hidden="true"><\/span>(\w+)/.exec(markup)!.slice(1),
    sentBack: /data-fact="sent-back">([\s\S]*?)<\/dd>/.exec(markup)![1]!.replace(/<\/span>(?=<span class="goal-window")/g, '\n').replace(/<[^>]+>/g, '').split('\n') };
};

test('unit:goal-outcome-sent-back — a first-pass-yield target reads its measure, % and target, Failing in the failing colour, with what sent work back in each window, largest first', () => {
  const outcome = flowOutcome('Keep first-pass yield above 70%', report([
    merged('GY-1', 30), merged('GY-2', 90), sentBack('GY-3', 60, product, '0123abcd:product-verdict:changes-requested'), sentBack('GY-4', 120, product, '0123abcd:product-verdict:changes-requested'),
    sentBack('GY-5', 150, conflict), lapsed('GY-6', 180),
    // Earlier in the day: one more merge and one sent back by review.
    merged('GY-8', 400), sentBack('GY-7', 420, review, '0123abcd:verdict:reviewer'),
  ]));
  assert.deepEqual(outcome, { verdict: 'Failing', name: 'First-pass yield', figures: ['33.3% over 6 h', '37.5% over 24 h'], target: 'target 70%',
    sentBack: [['Product review 2', 'Base moved 1'], ['Product review 2', 'Review 1', 'Base moved 1']] });
  const page = shown(outcome!);
  assert.deepEqual(page, { line: 'First-pass yield 33.3% over 6 h · 37.5% over 24 h · target 70%', badge: ['blocked', 'Failing'],
    sentBack: ['6 h: Product review 2 · Base moved 1', '24 h: Product review 2 · Review 1 · Base moved 1'] });
});

test('unit:goal-outcome-sent-back — a day that clears the target reads Met in the success colour, and says No rework when nothing was sent back', () => {
  const outcome = flowOutcome('First-pass yield 70% or more', report([merged('GY-1', 30), merged('GY-2', 500)]))!;
  assert.deepEqual(shown(outcome), { line: 'First-pass yield 100% over 6 h · 100% over 24 h · target 70%', badge: ['shipped', 'Met'], sentBack: ['No rework'] });
});

test('unit:goal-outcome-sent-back — an under-target names its bound and unit; a window with no reading is Pending; a quiet window beside a reworked one says so', () => {
  const speed = flowOutcome('Small fix to live under 60 minutes', report([merged('GY-9', 20, { reactive: true, createdAt: ago(40), deployedAt: ago(10) })]))!;
  assert.deepEqual([shown(speed).line, shown(speed).badge], ['Small fix to live 30 min over 6 h · 30 min over 24 h · target under 60 min', ['shipped', 'Met']]);
  const attempts = flowOutcome('Attempts per merge under 1.5', report([merged('GY-1', 30), sentBack('GY-2', 60, review, '0123abcd:verdict:reviewer'), lapsed('GY-3', 90), merged('GY-4', 500)]))!;
  assert.equal(shown(attempts).line, 'Attempts per merge 3 over 6 h · 2 over 24 h · target under 1.5');
  assert.deepEqual([attempts.verdict, shown(attempts).badge], ['Failing', ['blocked', 'Failing']]);
  const pending = flowOutcome('First-pass yield 70% or more', report([merged('GY-1', 500)]))!;
  assert.equal(shown(pending).line, 'First-pass yield — over 6 h · 100% over 24 h · target 70%');
  assert.deepEqual([pending.verdict, shown(pending).badge, shown(pending).sentBack], ['Pending', ['moving', 'Pending'], ['No rework']]);
  const oneWindow = flowOutcome('First-pass yield above 70%', report([merged('GY-1', 30), sentBack('GY-2', 500, review, '0123abcd:verdict:reviewer')]))!;
  assert.deepEqual([shown(oneWindow).line, shown(oneWindow).sentBack], ['First-pass yield 100% over 6 h · 50% over 24 h · target 70%', ['6 h: No rework', '24 h: Review 1']]);
});

test('unit:goal-outcome-sent-back — a target naming no measure, or no report read yet, leaves the outcome to the items', () => {
  assert.equal(flowOutcome('Statuses tell the truth on every page', report([merged('GY-1', 30)])), null);
  assert.equal(flowOutcome('First-pass yield above 70%', null), null);
  assert.equal(flowOutcome(null, report([merged('GY-1', 30)])), null);
});

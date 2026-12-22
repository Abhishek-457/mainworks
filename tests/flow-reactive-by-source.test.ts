import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startSeededPostgres } from '../src/e2e/realistic-seed.js';
import { Store } from '../src/store.js';
import { readFlow } from '../src/server/flow.js';
import { flowNumbers, reactiveSources, reactiveSplitText, type FlowNumbers } from '../src/flow-numbers.js';
import { checkFailure } from '../src/batch-gate.js';
import { gateFiledItem, sreFaultItem } from '../src/daemon/control-plane.js';
import { flakeBurstFiling } from '../src/model/flake-burst.js';
import { goalShortfallItem } from '../src/model/goal-review.js';

// GY-5596: over the realistic seed, the flow numbers split reactiveMerges by source, read from the
// prefix each filer puts on the item's title or fault key: goal review, diagnostic failure, main red
// or hotfix, flaky check, fault, other. The counts add up to reactiveMerges in every window; a
// window with no reactive merge carries no split; a merge that arrives shows in the next reading.

const day = 86_400_000;
const sum = (flow: FlowNumbers) => Object.values(flow.reactiveBySource ?? {}).reduce((a, b) => a + (b ?? 0), 0);
const addsUp = (flows: Record<string, FlowNumbers>) => {
  for (const [window, flow] of Object.entries(flows)) {
    assert.equal(sum(flow), flow.reactiveMerges, `${window}: the split adds up to reactiveMerges`);
    if (!flow.reactiveMerges) assert.equal('reactiveBySource' in flow, false, `${window}: no reactive merge, no split`);
    for (const [source, count] of Object.entries(flow.reactiveBySource ?? {})) {
      assert.ok((reactiveSources as readonly string[]).includes(source));
      assert.ok(count! > 0, `${window}: no empty ${source} row`);
    }
  }
};

test('unit:flow-reactive-by-source — over the realistic seed, reactiveMerges splits by source and adds up; a merge arriving shows in the next reading', { timeout: 900_000 }, async () => {
  const postgres = await startSeededPostgres();
  let store: Store | undefined;
  try {
    store = new Store(await postgres.restore('flow_reactive_by_source'));
    await store.init();
    const read = async (now: number) => { const { items: _items, attention: _a, onboarding: _o, limits: _l, outcomes: _r, ...windows } = await readFlow(store!.pool, await store!.fleet(), now); return windows as Record<string, FlowNumbers>; };
    const now = Date.now();
    const before = await read(now);
    addsUp(before);

    // Merged items long settled in the seed, refiled as each filer files its item, merged 30 minutes ago.
    const old = (await store.pool.query(`SELECT w.id FROM work_items w JOIN work_index i USING (id)
      WHERE i.stage = 'done' AND w.document->'delivery'->>'mergedAt' < $1 AND (w.document->>'priority')::int > 0 ORDER BY i.number LIMIT 11`, [new Date(now - 9 * day).toISOString()])).rows.map(row => row.id as string);
    assert.equal(old.length, 11, 'the seed holds eleven merges older than its 7-day window');
    const gate = (kind: 'flake' | 'diagnostic', check: string) => gateFiledItem(checkFailure(kind, check, `The scheduled full run failed ${check}.`), 'main', 'shopfloor/storefront-platform');
    const shortfall = goalShortfallItem('Calm storefront', { id: old[0]!, key: 'GY-1' }, { text: 'The cart total overlaps the checkout button at 390 px', screenshot: 'cart.png' });
    const burst = flakeBurstFiling({ trial: 'the merge trial of GY-9', checks: ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'], machines: [] });
    const refiled: Record<string, unknown>[] = [
      // The Lead raised this goal-review finding to priority 0, which marks it reactive.
      { title: shortfall.title, priority: 0 },
      // The batch gate's filings whole: each carries the gate-repair criterion, which must not decide its source.
      { ...gate('diagnostic', 'test:tests/cart.test.ts') },
      { title: 'Hotfix: checkout answers 500 on an empty cart', priority: 1 },
      { title: 'Base branch main fails test test: tests/cart.test.ts', priority: 1 },
      { ...gate('flake', 'test:tests/stock.test.ts') },
      { ...gateFiledItem(burst, 'main', 'shopfloor/storefront-platform') },
      { ...sreFaultItem({ title: 'The stock sync stopped answering', description: 'Seen by the loop.', reason: 'Filed by the SRE' }) },
      { title: 'Repair the nightly export', priority: 0 },
      // Not reactive: a host fault fixes the host, not the plan (GY-5381), a goal-review finding at its filed priority 1, and an ordinary change.
      { ...gateFiledItem({ key: 'host-cause:disk-full', title: 'Host cause: disk-full', description: 'next: operator — free the disk' }, 'main', 'shopfloor/storefront-platform') },
      { title: shortfall.title, priority: 1 },
      { title: 'Show the order history', priority: 2 },
    ].map(({ title, priority, faultKey, criteria }: Record<string, any>) => ({ title, priority: priority ?? 1, ...(faultKey ? { faultKey } : {}), ...(criteria ? { criteria } : {}) }));
    const merge = (id: string, fields: Record<string, unknown>, at: number) => store!.pool.query(
      `UPDATE work_items SET document = document || $2::jsonb || jsonb_build_object('stageEnteredAt', $3::text, 'delivery', document->'delivery' || jsonb_build_object('mergedAt', $3::text)) WHERE id = $1`,
      [id, JSON.stringify(fields), new Date(at).toISOString()]);
    for (const [index, fields] of refiled.entries()) await merge(old[index]!, fields, now - 30 * 60_000);

    const after = await read(now);
    addsUp(after);
    const added = { 'goal review': 1, 'diagnostic failure': 1, 'main red or hotfix': 2, 'flaky check': 2, fault: 1, other: 1 };
    for (const window of ['6h', '24h', '7d']) {
      assert.equal(after[window]!.merges, before[window]!.merges + 11, `${window}: eleven more merges`);
      assert.equal(after[window]!.reactiveMerges, before[window]!.reactiveMerges! + 8, `${window}: eight of them reactive`);
      assert.deepEqual(after[window]!.reactiveBySource, Object.fromEntries(reactiveSources.flatMap(source => {
        const count = (before[window]!.reactiveBySource?.[source] ?? 0) + added[source];
        return count ? [[source, count]] : [];
      })), `${window}: each source counts its merges`);
    }
    // The page's line for a window reads its total and each source in order.
    assert.match(reactiveSplitText(after['6h'])!, /^\d+ in 6 hours \(goal review \d+, diagnostic failure \d+, main red or hotfix \d+, flaky check \d+, fault \d+, other \d+\)$/);

    // A fault merged since: the next reading counts it.
    const extra = (await store.pool.query(`SELECT w.id FROM work_items w JOIN work_index i USING (id)
      WHERE i.stage = 'done' AND w.document->'delivery'->>'mergedAt' < $1 AND NOT (w.id = ANY($2::uuid[])) ORDER BY i.number LIMIT 1`, [new Date(now - 9 * day).toISOString(), old])).rows[0].id as string;
    await merge(extra, { ...sreFaultItem({ title: 'The image pull stalled', description: 'Seen by the loop.', reason: 'Filed by the SRE' }) }, now + 60_000);
    const next = await read(now + 120_000);
    addsUp(next);
    assert.equal(next['6h']!.reactiveBySource!.fault, after['6h']!.reactiveBySource!.fault! + 1);
    assert.equal(next['6h']!.reactiveMerges, after['6h']!.reactiveMerges! + 1);
  } finally {
    await store?.close();
    await postgres.stop();
  }
});

test('unit:flow-reactive-by-source — a window with no reactive merge carries no split and no line', () => {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const merged = (key: string, minutes: number, reactive: boolean) => ({ key, title: key, stage: 'done', stageEnteredAt: at(minutes), mergedAt: at(minutes), reactive, attempts: [], events: [] });
  const items = [merged('GY-1', 30, false), merged('GY-2', 12 * 60, true)];
  const six = flowNumbers(items, 6, Date.now()), day = flowNumbers(items, 24, Date.now());
  assert.equal(six.reactiveMerges, 0);
  assert.equal('reactiveBySource' in six, false);
  assert.equal(reactiveSplitText(six), null);
  assert.deepEqual(day.reactiveBySource, { other: 1 });
  assert.equal(reactiveSplitText(day), '1 in 24 hours (other 1)');
});

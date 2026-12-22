import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Work } from '../src/model.js';
import { checkFailure } from '../src/batch-gate.js';
import { controlPlaneUpgradeItem, gateFiledItem, heldRevertItem, sreFaultItem, stepStallItem } from '../src/daemon/control-plane.js';
import { relandItemFor } from '../src/merge-writer/serve-revert.js';
import { mainworksRepository } from '../src/scenarios.js';

// GY-5788, the owner's lesson of 12-11: each real escaped bug gets one enforceable lesson or a test
// that fails without the fix, and only where a check could have caught it; never a written reminder
// alone. Escaped bugs reach the loop as the batch gate's known reds, flakes and diagnostics on main,
// the hotfix it files when a culprit's revert is held, a served commit's revert (its re-land), and
// the control plane's own faults. This file runs every one of those real filers and holds each bug
// item they file to a criterion bound to a check that runs — a unit pin, a declared check or an E2E
// case — never to a manual proof alone. A manual proof stays only where no check could catch the
// fault: a host cause, filed as a chore.

type Criterion = { id: string; text: string; proofs: readonly string[] };
type Filed = { type: string; criteria: readonly Criterion[] };

/** A proof the merge trial runs, as opposed to a person's word. */
const isCheck = (proof: string) => /^(unit|integration|check|e2e):/.test(proof);

/** Why `item` breaks the lesson, or null when it keeps it. */
function broken(item: Filed): string | null {
  if (item.type !== 'bug') return null;
  const pinned = item.criteria.find(criterion => criterion.proofs.length && criterion.proofs.every(isCheck) && /fixed at its cause|fails without the fix|fails on the base tip/i.test(criterion.text));
  return pinned ? null : `no criterion binds the fix to a check that fails without it: ${JSON.stringify(item.criteria)}`;
}

const otherRepository = 'example/app';
const capabilities = [undefined, { unitRunner: true }, { unitRunner: false }, { unitRunner: false, coreCase: 'smoke' }, { unitRunner: true, preMergeChecks: ['lint'] }, { unitRunner: false, preMergeChecks: ['lint'] }];
const checks = ['test:tests/a-b.test.ts', 'test:tests/a-pinned.test.ts', 'e2e:smoke', 'test:lint', 'typecheck'];

/** Every item the real filers produce for an escaped bug, named by where it came from. */
function escapedBugItems(): [string, Filed][] {
  const items: [string, Filed][] = [];
  for (const repository of [mainworksRepository, otherRepository]) for (const caps of capabilities) for (const check of checks) {
    for (const kind of ['known-red', 'flake', 'diagnostic'] as const) {
      const failure = checkFailure(kind, check, 'it failed on main');
      items.push([`${kind} ${check} in ${repository} (${JSON.stringify(caps)})`, gateFiledItem(failure, 'main', repository, caps)]);
    }
    items.push([`held revert ${check} in ${repository} (${JSON.stringify(caps)})`, heldRevertItem({ title: 'Hotfix: main is red', description: 'held', key: `held-revert:GY-1:${check}` }, check, 'main', repository, caps)]);
  }
  items.push(['control-plane upgrade', controlPlaneUpgradeItem({ failedStep: 'install', failedReason: 'npm ci failed', verified: 'a'.repeat(40) } as Parameters<typeof controlPlaneUpgradeItem>[0])]);
  items.push(['loop step stall', stepStallItem('merge', mainworksRepository)]);
  items.push(['SRE fault', sreFaultItem({ title: 'The dashboard drops a column', description: 'seen live', reason: 'reported' })]);
  const delivered = { id: 'w-1', key: 'GY-1', title: 'A change', type: 'bug', priority: 2, criteria: [{ id: 'AC-1', text: 'It works', proofs: ['manual:looks-right'] }] } as unknown as Work;
  const reland = relandItemFor(delivered, { serve: 'e'.repeat(40), failingCase: 'smoke', failingStep: null, failingReason: 'the page is blank', mergeSha: 'f'.repeat(40), baseBranch: 'main' });
  items.push(['re-land after a serve revert', reland]);
  return items;
}

test('unit:lesson-5b9e9700-enforced — every escaped bug the loop files binds a check that fails without the fix, never a written reminder alone', () => {
  const items = escapedBugItems();
  assert.ok(items.filter(([, item]) => item.type === 'bug').length > 20, 'the filers produce bug items to judge');
  for (const [from, item] of items) assert.equal(broken(item), null, from);
});

test('unit:lesson-5b9e9700-enforced — a manual proof alone stays only where no check could catch the fault: a host cause, filed as a chore', () => {
  // A re-land carries the reverted item's own criteria as they were; the loop writes every other item's AC-1.
  for (const [from, item] of escapedBugItems().filter(([from]) => !from.startsWith('re-land'))) {
    const manualOnly = item.criteria.some(criterion => criterion.id === 'AC-1' && criterion.proofs.every(proof => proof.startsWith('manual:')));
    assert.ok(!manualOnly || item.type === 'chore', `${from}: a bug's fix is pinned by a check, not a manual proof`);
  }
  const host = gateFiledItem({ title: 'Host cause on main: disk full', description: 'the trial host ran out of disk', key: 'host-cause:disk-full' }, 'main', mainworksRepository);
  assert.equal(host.type, 'chore', 'a host cause is no code bug');
  assert.deepEqual(host.criteria[0]!.proofs, ['manual:host-cause-resolved']);
});

test('unit:lesson-5b9e9700-enforced — the check refuses a bug item that only writes a reminder', () => {
  const filed = gateFiledItem(checkFailure('known-red', 'test:tests/a-b.test.ts', 'it failed on main'), 'main', mainworksRepository);
  assert.equal(broken(filed), null);
  // The same item with its pin swapped for a written reminder, or its pin dropped, is refused.
  const reminder = { ...filed, criteria: filed.criteria.map(criterion => criterion.id === 'AC-1' ? { ...criterion, proofs: ['manual:remember-this'] } : criterion) };
  assert.match(broken(reminder) ?? '', /no criterion binds the fix/);
  const unpinned = { ...filed, criteria: filed.criteria.filter(criterion => criterion.id !== 'AC-1').map(criterion => ({ ...criterion, text: 'The batch gate passes again' })) };
  assert.match(broken(unpinned) ?? '', /no criterion binds the fix/);
});

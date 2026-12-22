import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useArchitectureWorld } from './helpers/architecture-world.js';

// GY-4981 AC-1: served after the districts, the fixture's shrink (assembly and painting merged into
// finishing, quality let go, services renamed gateway) answers retired components with merged_into, lays
// out as a campus with a lot for each, the merged cell a size class larger, the renamed one in place;
// the rollback serves the districts again.
const w = useArchitectureWorld('architecture-world-shrink');

test('e2e:architecture-shrink-merge-rename — the shrink answers merged_into for the merge and null for the removal, lays out a campus with two lots and a hall, and the rename keeps its place', async () => {
  const documents = await w.replay();
  const id = (revision: string, name: string) => documents[revision]!.components.find(entry => entry.name === name)!.id;

  await w.serve('growth');
  const growth = await w.layout((await w.read()).knowledge);
  assert.equal(growth.campus.style, 'districts');
  await w.serve('dependency change and docs-only commit');
  const before = await w.layout((await w.read()).knowledge);
  const at = (layout: typeof before, name: string) => layout.placements.find(entry => entry.name === name)!;

  await w.serve('shrink');
  const map = await w.read();
  assert.deepEqual([map.served, map.shown, map.pending], [w.sha('shrink'), w.sha('shrink'), null]);
  assert.equal(map.knowledge.components.length, 13);
  assert.deepEqual([...map.knowledge.retired].sort((a, b) => a.name.localeCompare(b.name)), [
    { id: id('growth', 'src/painting'), name: 'src/painting', merged_into: id('growth', 'src/assembly') },
    { id: id('growth', 'src/quality'), name: 'src/quality', merged_into: null },
  ], 'painting merged into the cell that keeps assembly\'s id; quality was let go');
  assert.equal(id('shrink', 'src/finishing'), id('growth', 'src/assembly'));
  assert.equal(id('shrink', 'src/gateway'), id('growth', 'src/services'), 'the rename keeps its id');

  const shrink = await w.layout(map.knowledge);
  assert.equal(shrink.campus.style, 'campus', 'fifteen components shrink to thirteen: districts become a campus');
  assert.deepEqual(shrink.lots.map(lot => ({ name: lot.former_name, merged_into: lot.merged_into_name, left: lot.remaining_revisions })).sort((a, b) => a.name.localeCompare(b.name)), [
    { name: 'src/painting', merged_into: 'src/finishing', left: 10 },
    { name: 'src/quality', merged_into: null, left: 10 },
  ]);
  assert.equal(at(before, 'src/assembly').size_class, 'house');
  assert.equal(at(shrink, 'src/finishing').size_class, 'hall', 'the merged cell is a size class larger');
  assert.deepEqual([at(shrink, 'src/finishing').x, at(shrink, 'src/finishing').y], [at(before, 'src/assembly').x, at(before, 'src/assembly').y], 'the merged cell stands where assembly stood');
  assert.deepEqual([at(shrink, 'src/gateway').x, at(shrink, 'src/gateway').y], [at(before, 'src/services').x, at(before, 'src/services').y], 'the renamed building keeps its place');

  await w.serve('rollback');
  const rolled = await w.read();
  assert.equal(rolled.shown, w.sha('rollback'));
  const back = await w.layout(rolled.knowledge);
  assert.equal(back.campus.style, 'districts', 'the rollback grows back to districts');
  assert.deepEqual(back.placements.map(entry => entry.name).sort(), growth.placements.map(entry => entry.name).sort());
});

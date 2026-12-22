import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useArchitectureWorld } from './helpers/architecture-world.js';

// GY-4981 AC-2: the map's displayed revision follows the serve record back and forth over the fixture:
// districts, the shrink, back to the districts (a rollback), forward to the shrink, then the rollback commit.
const w = useArchitectureWorld('architecture-world-rollback');

test('e2e:architecture-served-revision-rollback — on the fixture, the shown revision follows the serve record from growth to shrink, back to growth as a rollback, forward again and to the rollback commit', async () => {
  await w.replay();
  const read = async () => { const map = await w.read(); return { shown: map.shown, served: map.served, pending: map.pending, rolledBackFrom: map.rolledBackFrom, main: map.main, components: map.knowledge.components.length }; };
  const [growth, shrink, rollback] = [w.sha('growth'), w.sha('shrink'), w.sha('rollback')];

  await w.serve('growth');
  assert.deepEqual(await read(), { shown: growth, served: growth, pending: null, rolledBackFrom: null, main: rollback, components: 15 });
  await w.serve('shrink');
  assert.deepEqual(await read(), { shown: shrink, served: shrink, pending: null, rolledBackFrom: null, main: rollback, components: 13 });
  await w.serve('growth');
  assert.deepEqual(await read(), { shown: growth, served: growth, pending: null, rolledBackFrom: shrink, main: rollback, components: 15 }, 'serving growth again is a rollback from the shrink');
  await w.serve('shrink');
  assert.deepEqual(await read(), { shown: shrink, served: shrink, pending: null, rolledBackFrom: null, main: rollback, components: 13 }, 'forward again');
  await w.serve('rollback');
  assert.deepEqual(await read(), { shown: rollback, served: rollback, pending: null, rolledBackFrom: null, main: rollback, components: 15 }, 'the rollback commit shows the districts again');
});

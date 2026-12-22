import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRevisions } from '../fixtures/architecture-world/make-revisions.mjs';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useArchitectureWorld } from './helpers/architecture-world.js';

// GY-4981 AC-1: the fixture repository builds the same commits and trees on every run, and served one
// revision at a time it grows on the map from a workshop through a courtyard of buildings to districts.
const w = useArchitectureWorld('architecture-world-growth');

test('e2e:architecture-growth-workshop-to-districts — the fixture builds the same commits every run; served in turn, the API\'s graph lays out as workshop, courtyard and districts with each building\'s size class', async () => {
  const again = makeRevisions(await temporaryDirectory('architecture-world-again'));
  assert.deepEqual(again.revisions, w.world.revisions, 'the same source builds the same commits and trees');
  assert.deepEqual(again.branch, w.world.branch);

  await w.replay();
  const sizes = (names: string[]) => Object.fromEntries(names.map(name => [name, name === 'src (root modules)' ? 'shed' : 'house']));
  const growth = ['src (root modules)', 'src/assembly', 'src/billing', 'src/inventory', 'src/maintenance', 'src/packing', 'src/painting', 'src/quality', 'src/scheduler', 'src/services', 'src/shipping', 'src/storage', 'src/workshop', 'web/components', 'web/pages'];
  const steps = [
    { name: 'workshop', style: 'workshop', components: ['src (root modules)', 'src/workshop'] },
    { name: 'storage', style: 'workshop', components: ['src (root modules)', 'src/storage', 'src/workshop'] },
    { name: 'services', style: 'courtyard', components: ['src (root modules)', 'src/scheduler', 'src/services', 'src/storage', 'src/workshop'] },
    { name: 'growth', style: 'districts', components: growth },
  ];
  for (const step of steps) {
    await w.serve(step.name);
    const map = await w.read();
    const sha = w.sha(step.name);
    assert.deepEqual({ served: map.served, shown: map.shown, pending: map.pending, rolledBackFrom: map.rolledBackFrom }, { served: sha, shown: sha, pending: null, rolledBackFrom: null }, `${step.name} serves and shows`);
    const layout = await w.layout(map.knowledge);
    assert.equal(layout.revision, sha);
    assert.equal(layout.campus.style, step.style, `${step.name} is a ${step.style}`);
    assert.deepEqual(Object.fromEntries(layout.placements.map(entry => [entry.name, entry.size_class])), sizes(step.components), `${step.name}'s buildings and size classes`);
    assert.deepEqual(layout.lots, [], 'nothing has been let go while it grows');
  }
  const districts = (await w.layout((await w.read()).knowledge)).districts.map(entry => entry.id).sort();
  assert.deepEqual(districts, ['src', 'web'], 'the districts are src and web');
});

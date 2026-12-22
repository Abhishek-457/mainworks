import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { knowledgeAt, type Knowledge } from '../src/architecture/knowledge.js';
import { extractArchitecture, type Component, type Edge } from '../src/architecture/extract.js';
import { spiralCoord } from '../src/architecture/layout.js';
import { OWN_BUILDINGS, SLOT, buildTown, buildingSize, largestModuleLines, placeLabels, roadShown, selectedKey, shapeOf, frameBounds, freeRegion, type Box, type Shape, type TagLabel } from '../web/pages/map-town.js';

/** The shapes design/map/README.md gives the roles. */
const shapes: readonly Shape[] = ['tower', 'warehouse', 'tanks', 'plant', 'depot', 'office', 'hut'];

// GY-5117 AC-1, AC-2 and AC-4: the town the 3D Map and its 2D twin draw is a pure function of the
// knowledge base at the shown revision. One building per component, in the district the layout engine
// gives it, sized by its lines and shaped by its role as design/map/README.md maps them; a district's
// overflow shares one labelled block; links are roads; lots never overlap; labels never overlap.

let counter = 0;
const component = (name: string, path: string, lines: number, extra: Partial<Component> = {}): Component => {
  const id = extra.id ?? `c_${String(++counter).padStart(12, '0')}`;
  const modules = lines ? Array.from({ length: Math.max(1, Math.ceil(lines / 40)) }, (_, index) => `${path}/module_${index}.ts`) : [];
  return { id, name, kind: 'module', rule: 'source-directory', district: path.split('/')[0]!, paths: [path], manifest: null, responsibility: { text: `Does ${name}.`, rule: 'names' },
    size: { modules: modules.length, lines, bytes: lines * 40, excluded: 0 }, modules, keyFiles: [], fingerprint: '', recent: [], ...extra };
};
const knowledge = (components: Component[], edges: Edge[] = []): Knowledge =>
  ({ ...(knowledgeAt({ schema: 'mainworks.architecture/1', revision: 'r'.repeat(40), previous_revision: null, components, edges, retired: [], unknown: [], warnings: [], stats: { blobs: 0, blobs_read: 0, blobs_cached: 0 } }, [], [])) });
const link = (from: Component, to: Component, confidence: Edge['confidence'] = 'observed', kind: Edge['kind'] = 'import'): Edge =>
  ({ from: from.id, to: to.id, kind, confidence, evidence: [{ path: from.modules[0] ?? from.paths[0]!, line: 1, text: `import { ${to.name} } from './${to.name}';` }] });
/** `count` modules of varied size under one directory. */
const pack = (directory: string, count: number, seed: number) => {
  let state = seed >>> 0;
  const next = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
  return Array.from({ length: count }, (_, index) => component(`${directory}/part_${String(index).padStart(3, '0')}`, `${directory}/part_${String(index).padStart(3, '0')}`, Math.round(next() * 4000)));
};

test('unit:map-town — a building is sized by its lines: more lines is never smaller, and the smallest and largest are bounded', () => {
  const sizes = [0, 1, 40, 400, 1500, 3500, 7000, 13000, 24000, 90112].map(buildingSize);
  for (let index = 1; index < sizes.length; index++) {
    assert.ok(sizes[index]!.width >= sizes[index - 1]!.width && sizes[index]!.height >= sizes[index - 1]!.height, `lines ${index}: no smaller than fewer lines`);
    assert.ok(sizes[index]!.depth >= sizes[index - 1]!.depth);
  }
  assert.ok(sizes.at(-1)!.width > sizes[0]!.width && sizes.at(-1)!.height > sizes[0]!.height, 'the largest component is a larger building than the smallest');
  for (const size of sizes) { assert.ok(size.width >= 3.5 && size.width <= 10, `width ${size.width} is a footprint a lot slot of ${SLOT} holds`); assert.ok(size.height >= 2.4 && size.height <= 24, `height ${size.height}`); }
  assert.deepEqual(buildingSize(13146), buildingSize(13146));
});

test('unit:map-town — a building is shaped by its role as design/map/README.md maps it: storage tanks, loops towers, services offices, jobs plants, and by words and size for the rest', () => {
  const largest = 10000;
  const shape = (name: string, lines: number, extra: Partial<Component> = {}, purpose?: string) => {
    const made = component(name, name, lines, extra);
    return shapeOf({ ...made, purpose: purpose ?? made.responsibility.text }, largest);
  };
  assert.equal(shape('store', 0, { kind: 'storage', tables: [{ name: 'items', evidence: [] }] }), 'tanks');
  assert.equal(shape('store', 0, { kind: 'module', tables: [{ name: 'items', evidence: [] }] }), 'tanks');
  assert.equal(shape('daemon', 9000, { deploy: { command: 'node daemon', entries: ['daemon/index.ts'], evidence: [], libraries: [], wings: [{ name: 'mainLoop', evidence: [] }] } }), 'tower');
  assert.equal(shape('server', 90000, { kind: 'service' }), 'office');
  assert.equal(shape('nightly', 500, { kind: 'job' }), 'plant');
  assert.equal(shape('src/merge-writer', 7267, {}, 'Trials an approved head on main, then pushes it.'), 'plant', 'its name says it merges');
  assert.equal(shape('src/model', 13146, {}, 'The domain model.'), 'warehouse', 'a large core module');
  assert.equal(shape('src/store', 3578, {}, 'Postgres persistence, split under src/store/.'), 'tanks');
  assert.equal(shape('src/guide', 150, {}, 'The procedure a launched session loads on demand.'), 'hut', 'a small module is a hut whatever it says');
  assert.equal(shape('src/install', 5676, {}, 'Installs and upgrades the control plane.'), 'depot');
  assert.equal(shape('src/dispatch', 1478, {}, 'Chooses an account and launches a Builder.'), 'depot');
  assert.equal(shape('src/daemon', 9373, {}, 'The loop: wakes, sweeps and advances the line.'), 'tower');
  assert.equal(shape('src/server', 6449, {}, 'The HTTP API and the pages you are looking at.'), 'office');
  assert.equal(shape('web/pages', 4982, {}, 'The dashboard pages.'), 'office');
  assert.equal(shape('src/model', 13146), 'warehouse', 'a large core module');
  assert.equal(shape('src/guide', 150), 'hut', 'a small module');
  assert.equal(shape('react', 0, { kind: 'external', rule: 'external-package', paths: [] }), 'hut', 'a third-party package of no lines of its own here');
  assert.equal(shape('src/engine', 2099), 'office');
  for (const lines of [0, 1, 99, 2500, 9999, 10001]) assert.ok(shapes.includes(shape('x', lines)), `lines ${lines} gives one of the reference's shapes`);
  // A repository of small modules: its own largest sets the scale, so it has a warehouse and huts too.
  const small = [900, 400, 300, 200, 12, 30].map(lines => ({ made: component(`small_${lines}`, `small_${lines}`, lines), lines }));
  const shapesOf = small.map(entry => shapeOf({ ...entry.made, purpose: 'A plain module.' }, 900));
  assert.ok(shapesOf.includes('warehouse') && shapesOf.includes('hut') && shapesOf.includes('office'), JSON.stringify(shapesOf));
});

test('unit:map-town — every component is one building in the layout engine\'s district, at a place of its own; a district past its lots keeps its largest and groups the rest into one block', () => {
  const parts = pack('packages', 300, 7);
  const billing = component('billing', 'billing', 800);
  const town = buildTown(knowledge([...parts, billing], parts.slice(1).map((part, index) => link(part, parts[index]!))));
  assert.equal(town.buildings.length, OWN_BUILDINGS + 1);
  assert.deepEqual(town.blocks.map(block => [block.district, block.count]), [['packages', 300 - OWN_BUILDINGS]]);
  const ids = [...town.buildings.map(entry => entry.id), ...town.blocks.flatMap(block => block.ids)];
  assert.equal(new Set(ids).size, 301, 'every component appears exactly once');
  assert.deepEqual([...ids].sort(), [...parts, billing].map(entry => entry.id).sort());
  // The buildings of a district that stand on their own are its largest; nothing grouped is larger than the smallest of them.
  const lines = new Map([...parts, billing].map(entry => [entry.id, entry.size.lines]));
  const own = town.buildings.filter(entry => entry.district === 'packages');
  const smallestOwn = Math.min(...own.map(entry => lines.get(entry.id)!));
  assert.equal(own.length, OWN_BUILDINGS);
  assert.ok(town.blocks[0]!.ids.every(id => lines.get(id)! <= smallestOwn), 'nothing grouped is larger than the smallest building on its own');
  assert.ok(town.blocks[0]!.ids.some(id => lines.get(id)! < smallestOwn), 'and the block does hold something');
  // Each building sits on a slot of the layout engine's spiral in its district, and no two share a place.
  const places = town.buildings.map(entry => `${entry.district}:${entry.slot}`);
  assert.equal(new Set(places).size, places.length, 'no two buildings share a slot');
  for (const entry of town.buildings) {
    const district = town.districts.find(lot => lot.id === entry.district)!;
    const { gx, gy } = spiralCoord(entry.slot);
    assert.deepEqual([Math.round((entry.x - district.x) / SLOT), Math.round((entry.z - district.z) / SLOT)], [gx, gy], `${entry.name} stands at its slot`);
    assert.ok(entry.slot < OWN_BUILDINGS);
    assert.ok(Math.abs(entry.x - district.x) + entry.size.width / 2 <= district.half, `${entry.name} stands inside its lot`);
    assert.ok(Math.abs(entry.z - district.z) + entry.size.depth / 2 <= district.halfDepth, `${entry.name} stands inside its lot`);
  }
  assert.deepEqual(town.districts.map(lot => lot.id), ['billing', 'packages'], 'districts in the layout engine\'s order');
});

test('unit:map-town — district lots never overlap, whatever their sizes, and the factory and the yard stand clear of them all inside the base', () => {
  let seed = 11;
  const next = (bound: number) => { seed = (Math.imul(seed, 48271) + 11) >>> 1; return seed % bound; };
  for (const districts of [1, 2, 3, 5, 8, 14]) for (let round = 0; round < 12; round++) {
    const components = Array.from({ length: districts }, (_, index) => pack(`d${index}`, 1 + next(40), next(10000))).flat();
    const town = buildTown(knowledge(components));
    assert.equal(town.buildings.length + town.blocks.reduce((sum, block) => sum + block.ids.length, 0), components.length);
    for (let i = 0; i < town.districts.length; i++) for (let j = i + 1; j < town.districts.length; j++) {
      const a = town.districts[i]!, b = town.districts[j]!;
      const apart = Math.abs(a.x - b.x) >= a.half + b.half || Math.abs(a.z - b.z) >= a.halfDepth + b.halfDepth;
      assert.ok(apart, `lots ${a.id} and ${b.id} overlap`);
    }
    for (const lot of town.districts) {
      const clear = (thing: { x: number; z: number; width: number; depth: number }) => Math.abs(thing.x - lot.x) >= thing.width / 2 + lot.half || Math.abs(thing.z - lot.z) >= thing.depth / 2 + lot.halfDepth;
      assert.ok(clear(town.factory), `the factory stands clear of ${lot.id}`);
      assert.ok(clear(town.yard), `the yard stands clear of ${lot.id}`);
    }
    for (const thing of [...town.districts, town.factory, town.yard]) {
      const [width, depth] = 'half' in thing ? [thing.half * 2, thing.halfDepth * 2] : [thing.width, thing.depth];
      assert.ok(thing.x - width / 2 >= town.bounds.minX - 1e-9 && thing.x + width / 2 <= town.bounds.maxX + 1e-9, `${'id' in thing ? thing.id : 'building'} lies inside the base`);
      assert.ok(thing.z - depth / 2 >= town.bounds.minZ - 1e-9 && thing.z + depth / 2 <= town.bounds.maxZ + 1e-9);
    }
    assert.ok(town.bounds.maxX > town.bounds.minX && town.bounds.maxZ > town.bounds.minZ);
  }
});

test('unit:map-town — links are roads: one road per pair of buildings, carrying how many links the knowledge base states between them and whether any is inferred', () => {
  const a = component('api', 'api', 900), b = component('billing', 'billing', 400), c = component('web', 'web', 1500), d = component('extra', 'extra', 50);
  const town = buildTown(knowledge([a, b, c, d], [
    link(a, b), link(a, b, 'observed', 'data'), link(b, a, 'inferred', 'event'), link(c, a), link(c, c), link(c, d, 'observed', 'deploy'),
  ]));
  const road = (from: string, to: string) => town.roads.find(entry => entry.from === from && entry.to === to)!;
  assert.deepEqual(town.roads.map(entry => [entry.from, entry.to]).sort(), [[a.id, b.id], [a.id, c.id], [c.id, d.id]].sort());
  assert.deepEqual([road(a.id, b.id).links, road(a.id, b.id).confidence], [3, 'inferred'], 'two observed and one inferred link: one road, drawn as inferred');
  assert.deepEqual([road(a.id, c.id).links, road(a.id, c.id).confidence], [1, 'observed']);
  assert.equal(road(c.id, d.id).confidence, 'observed');
  // A link to a building grouped in a block ends at the block, and two grouped buildings share the block, so no road runs inside it.
  const parts = pack('packages', 30, 3);
  const smallest = [...parts].sort((x, y) => x.size.lines - y.size.lines)[0]!;
  assert.equal(parts.filter(entry => entry.size.lines === smallest.size.lines).length, 1, 'one package is the smallest');
  const bySize = [...parts].sort((x, y) => x.size.lines - y.size.lines);
  const second = bySize[1]!, largestPart = bySize.at(-1)!;
  const big = buildTown(knowledge([...parts, a], [link(a, smallest), link(smallest, second), link(a, largestPart), link(a, second), link(a, second, 'inferred', 'data')]));
  assert.equal(big.blocks.length, 1);
  assert.deepEqual([...big.blocks[0]!.ids].sort(), bySize.slice(0, parts.length - OWN_BUILDINGS).map(entry => entry.id).sort(), 'the block holds the smallest of the district');
  // Every link to a grouped building ends at the block, on one road; two grouped buildings share the block, so no road runs inside it.
  assert.deepEqual(big.roads.map(entry => [entry.from, entry.to, entry.toBlock ?? entry.fromBlock, entry.links, entry.confidence]).sort(), [[a.id, largestPart.id, null, 1, 'observed'], ['block:packages', a.id, 'packages', 3, 'inferred']].sort());
  // GY-5390: no road shows with nothing hovered or selected; a district, hovered or zoomed to with nothing selected, shows the roads of its buildings and block.
  assert.deepEqual(big.roads.filter(road => roadShown(road, [selectedKey(null), null])), []);
  assert.equal(selectedKey(null, { kind: 'district', id: 'packages' }), 'district:packages');
  assert.equal(selectedKey({ kind: 'building', id: a.id }, { kind: 'district', id: 'packages' }), a.id, 'a selected building, not its district, names the roads');
  assert.equal(big.roads.filter(road => roadShown(road, ['district:packages'])).length, 2);
  assert.equal(big.roads.filter(road => roadShown(road, ['district:elsewhere'])).length, 0, 'another district shows none of them');
});

test('unit:map-town — the base takes the larger of the room beside the minimap and the room above it, and fits whole inside it', () => {
  const bounds = { minX: -132, maxX: 132, minZ: -104, maxZ: 104 };
  const box = (room: Box) => [room.left, room.top, room.width, room.height];
  // Wide, with the side card: the room beside the minimap is the larger.
  const wide = freeRegion(bounds, { width: 1280, height: 570 }, 356, [{ left: 12, top: 373, width: 230, height: 185 }]);
  assert.deepEqual(box(wide), [254, 0, 670, 570]);
  // Narrow: the room above the minimap.
  const narrow = freeRegion(bounds, { width: 358, height: 472 }, 0, [{ left: 12, top: 322, width: 170, height: 138 }]);
  assert.deepEqual(box(narrow), [0, 0, 358, 310]);
  // GY-5331: with the status card top left too, the base stands beside both, never under the card.
  const carded = freeRegion(bounds, { width: 1048, height: 570 }, 0, [{ left: 12, top: 373, width: 230, height: 185 }, { left: 12, top: 12, width: 360, height: 355 }]);
  assert.deepEqual(box(carded), [384, 0, 664, 570]);
  // A short card on a narrow view leaves the band under it and above the minimap, which holds the base larger.
  const short = freeRegion(bounds, { width: 600, height: 570 }, 0, [{ left: 12, top: 373, width: 230, height: 185 }, { left: 12, top: 12, width: 360, height: 60 }]);
  assert.deepEqual(box(short), [0, 84, 600, 277]);
  // Before the minimap is on the page, the room is the view, clear of the side card.
  assert.deepEqual(box(freeRegion(bounds, { width: 1280, height: 570 }, 356, [])), [0, 0, 924, 570]);
  // The view holds the bounds with a margin inside the room, centred in it.
  for (const [size, room] of [[{ width: 1280, height: 570 }, wide], [{ width: 358, height: 472 }, narrow], [{ width: 1048, height: 570 }, carded], [{ width: 600, height: 570 }, short]] as const) {
    const view = frameBounds(bounds, room, size), scale = size.width / view.w;
    const left = (bounds.minX - view.x) * scale, right = (bounds.maxX - view.x) * scale, top = (bounds.minZ - view.y) * scale, bottom = (bounds.maxZ - view.y) * scale;
    assert.ok(left >= room.left && right <= room.left + room.width && top >= room.top && bottom <= room.top + room.height, `the base lies inside the room ${box(room)}`);
    assert.ok(Math.abs(left - room.left - (room.left + room.width - right)) < 1 && Math.abs(top - room.top - (room.top + room.height - bottom)) < 1, `the base is centred in the room ${box(room)}`);
    assert.ok(right - left < room.width && bottom - top < room.height, 'a margin stays around the base');
  }
});

test('unit:map-town — labels never overlap: every district sign is placed, and a building name that would overlap one is left out', () => {
  let seed = 5;
  const next = (bound: number) => { seed = (Math.imul(seed, 48271) + 11) >>> 1; return seed % bound; };
  // GY-5332: at a phone's width, where signs slide, and at a wide one, where they step.
  for (const view of [{ width: 390, height: 300 }, { width: 1280, height: 720 }]) for (let round = 0; round < 40; round++) {
    const labels: TagLabel[] = Array.from({ length: 1 + next(12) }, (_, index) => ({ id: `d${index}`, kind: 'district', x: next(view.width), y: next(200), width: 40 + next(80), height: 20, order: index }));
    labels.push(...Array.from({ length: 30 }, (_, index): TagLabel => ({ id: `b${index}`, kind: 'building', x: next(view.width), y: next(200), width: 30 + next(70), height: 16, order: 100 + index })));
    labels.push({ id: 'sel', kind: 'selected', x: next(view.width), y: next(200), width: 60, height: 16, order: -1 });
    // The minimap stands in the corner bottom left: no label is placed over it.
    const placed = placeLabels(labels, view, [{ left: 12, top: view.height - 78, width: 170, height: 66 }]);
    for (const label of labels.filter(entry => entry.kind === 'district' || entry.kind === 'selected')) assert.ok(placed.has(label.id), `${label.kind} ${label.id} is always placed`);
    const boxes = [...placed].map(([id, box]) => ({ id, ...box }));
    for (let i = 0; i < boxes.length; i++) {
      const a = boxes[i]!;
      assert.ok(a.left >= 0 && a.left + labels.find(entry => entry.id === a.id)!.width <= view.width, `${a.id} lies inside the view`);
      assert.ok(!(a.left < 182 && a.left + labels.find(entry => entry.id === a.id)!.width > 12 && a.top < view.height - 12 && a.top + labels.find(entry => entry.id === a.id)!.height > view.height - 78), `${a.id} is clear of the minimap`);
      for (let j = i + 1; j < boxes.length; j++) {
        const b = boxes[j]!;
        const apart = a.left + labels.find(entry => entry.id === a.id)!.width <= b.left || b.left + labels.find(entry => entry.id === b.id)!.width <= a.left || a.top + labels.find(entry => entry.id === a.id)!.height <= b.top || b.top + labels.find(entry => entry.id === b.id)!.height <= a.top;
        assert.ok(apart, `labels ${a.id} and ${b.id} overlap`);
      }
    }
  }
});

test('unit:map-town — GY-5332: in a phone\'s view district signs that meet slide into the row of their lots inside the view; a sign that cannot slide steps, as every sign does in a wide view', () => {
  // Three lots 50 px apart in a row, each with its sign 60 px wide hung under it: the signs meet at their places.
  const signs = ['west', 'middle', 'east'].map((id, index): TagLabel => ({ id, kind: 'district', x: 75 + index * 50, y: 100, width: 60, height: 20, order: index }));
  const spots = (labels: TagLabel[], view: { width: number; height: number }) => [...placeLabels(labels, view, [{ left: 12, top: 222, width: 170, height: 66 }])].map(([id, box]) => [id, box.left, box.top]);
  // A phone: every sign keeps its row, each slid right by the least that clears the one before it, clear of the minimap and inside the view.
  assert.deepEqual(spots(signs, { width: 390, height: 300 }), [['west', 45, 80], ['middle', 108, 80], ['east', 171, 80]]);
  // A view too narrow to slide a sign clear: the signs step up and down instead, never left out.
  assert.deepEqual(spots(signs, { width: 100, height: 300 }), [['west', 38, 80], ['middle', 38, 57], ['east', 38, 103]]);
  // A wide view keeps its rule: a sign that meets another steps up or down and stays over its own lot.
  assert.deepEqual(spots(signs, { width: 1280, height: 720 }), [['west', 45, 80], ['middle', 95, 57], ['east', 145, 80]]);
});

test('integration:map-town — this repository\'s own knowledge base: every component once, storage as tanks, lots apart, and the largest component the widest building', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const document = await extractArchitecture({ repo: root, revision: 'HEAD' });
  const world = knowledgeAt(document, [], []);
  const town = buildTown(world);
  const internals = world.components.filter(entry => entry.kind !== 'external');
  assert.ok(internals.length > 25);
  assert.deepEqual(town.buildings.map(entry => entry.id).sort(), world.components.map(entry => entry.id).sort(), 'every component, external packages included, is one building');
  assert.deepEqual(town.blocks, [], 'no district of this repository overflows its lots');
  const byId = new Map(town.buildings.map(entry => [entry.id, entry]));
  for (const entry of world.components) {
    assert.equal(byId.get(entry.id)!.district, entry.district, `${entry.name} stands in its district`);
    assert.equal(byId.get(entry.id)!.lines, entry.size.lines);
  }
  assert.equal(byId.get(world.components.find(entry => entry.kind === 'storage')!.id)!.shape, 'tanks');
  assert.equal(byId.get(world.components.find(entry => entry.name === 'src/daemon')!.id)!.shape, 'tower');
  assert.equal(byId.get(world.components.find(entry => entry.name === 'src/install')!.id)!.shape, 'depot');
  const largest = [...world.components].sort((a, b) => b.size.lines - a.size.lines)[0]!;
  const widest = [...town.buildings].sort((a, b) => b.size.width - a.size.width)[0]!;
  assert.equal(widest.id, largest.id);
  assert.equal(town.roads.reduce((sum, road) => sum + road.links, 0), world.edges.length, 'every link is carried by a road');
  for (let i = 0; i < town.districts.length; i++) for (let j = i + 1; j < town.districts.length; j++) {
    const a = town.districts[i]!, b = town.districts[j]!;
    assert.ok(Math.abs(a.x - b.x) >= a.half + b.half || Math.abs(a.z - b.z) >= a.halfDepth + b.halfDepth, `lots ${a.id} and ${b.id} overlap`);
  }
  assert.equal(largestModuleLines(world), Math.max(...world.components.filter(entry => entry.kind === 'module' || entry.kind === 'library').map(entry => entry.size.lines)), 'the scale of a repository is its largest module');
});

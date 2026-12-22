import type { Knowledge, KnowledgeComponent, RuledEdge } from '../../src/architecture/knowledge';
import type { Figure } from '../../src/architecture/overlays';
import { DEFAULT_MAP_PREFERENCE } from '../../src/model/map-preferences';
import { layoutArchitecture, spiralCoord, type ArchitectureLayout } from '../../src/architecture/layout';
import { mapTheme, type MapThemeTokens } from './map-themes';

/**
 * GY-5117: the town the Map draws, a pure function of the knowledge base at the shown revision and the
 * layout engine's districts. One building per component, in its district's lot, sized by its lines and
 * shaped by its role as design/map/README.md maps them; a district's overflow shares one labelled
 * block; every link is a road. The 3D scene (Three.js) and the 2D view (SVG) draw the same town.
 * GY-5118: its colours are the viewer's theme's — a roof colour per district, and the line's own.
 */

export type Shape = 'tower' | 'warehouse' | 'tanks' | 'plant' | 'depot' | 'office' | 'hut';

/** World units between two slots of the layout engine's spiral (90 of its own units): the widest building is 10. */
export const SLOT = 15;
/** The buildings of a district that stand on their own slots: slots 0..23 of the layout engine's spiral, a 5×5 block. The rest share one block on slot 24. */
export const OWN_BUILDINGS = 24;
const LOT_MARGIN = 2.5;
const LOT_GAP = 10;
const MIN_LOT_HALF = 8;
const FACTORY_GAP = 14;

const clamp = (low: number, high: number, value: number) => Math.min(high, Math.max(low, value));

/** A building's footprint and height from its component's lines: nothing is smaller than a hut's 4.6 by 3.2, so it reads as a building at the whole base's zoom, nothing larger than 10 wide or 24 tall. */
export function buildingSize(lines: number): { width: number; depth: number; height: number } {
  const root = Math.sqrt(Math.max(0, lines));
  const width = clamp(4.6, 10, 2.6 + root / 12.5);
  return { width, depth: width * 0.78, height: clamp(3.2, 24, 2.4 + root / 11) };
}

/** GY-5330: the buildings of a district named on the whole base — its largest — so the base reads at a glance. */
export const MAIN_PER_DISTRICT = 2;
/**
 * GY-5332: a phone's scene, this many CSS pixels wide or less. The 3D camera looks from higher up, so the base keeps its
 * plan's shape, and the whole base names its districts only: the largest buildings' names show once near, hovered or selected.
 */
export const PHONE_WIDTH = 650;

/** The lines of the repository's largest module or library: the scale a module is large or small against. */
export function largestModuleLines(knowledge: Pick<Knowledge, 'components'>): number {
  return Math.max(0, ...knowledge.components.filter(component => component.kind === 'module' || component.kind === 'library').map(component => component.size.lines));
}

/** Role words, in design/map/README.md's order; a component's own name and the knowledge base's one line on it are read for them. */
const roleWords: readonly [Shape, RegExp][] = [
  ['tanks', /\b(storage|persist\w*|databases?|postgres|sqlite)\b/i],
  ['tower', /\b(loops?|daemon|schedul\w*|orchestrat\w*|coordinat\w*|cycles?|wakes?|sweeps?|supervis\w*)\b/i],
  ['plant', /\b(gates?|deploy\w*|releases?|publish\w*|reverts?|rollouts?|merges?|ship\w*|builds?|pipeline|ci)\b/i],
  ['depot', /\b(launch\w*|install\w*|provision\w*|bootstrap|runners?|dispatch\w*|executors?|runtimes?|hosts?|machines?)\b/i],
  ['office', /\b(services?|api|http|servers?|interfaces?|ui|pages?|routes?|clients?|cli|commands?|dashboard|endpoints?|web|frontend|handlers?|views?)\b/i],
];

/**
 * A component's shape by its role, as design/map/README.md maps them: tanks for storage, a tower for
 * control and a loop, an office for a service, a plant for a job (gates and deploy); a small module is
 * a hut; then the role words of its name and purpose; a large core module is a warehouse; the rest
 * are offices.
 */
export function shapeOf(component: Pick<KnowledgeComponent, 'kind' | 'name' | 'purpose' | 'size' | 'tables' | 'deploy'>, largest: number): Shape {
  if (component.kind === 'storage' || component.tables?.length) return 'tanks';
  if (component.deploy?.wings.length) return 'tower';
  if (component.kind === 'service') return 'office';
  if (component.kind === 'job') return 'plant';
  const { lines } = component.size;
  if (lines <= Math.max(150, largest * 0.02)) return 'hut';
  const text = `${component.name} ${component.purpose}`;
  for (const [shape, words] of roleWords) if (words.test(text)) return shape;
  return largest > 0 && lines >= largest * 0.25 ? 'warehouse' : 'office';
}

export interface TownBuilding {
  id: string;
  name: string;
  /** The building's name on a label: the last path of its name. */
  label: string;
  district: string;
  /** Its slot on the layout engine's spiral inside its district. */
  slot: number;
  shape: Shape;
  lines: number;
  /** GY-5330: one of its district's largest, named on the whole base. */
  main: boolean;
  size: { width: number; depth: number; height: number };
  x: number;
  z: number;
}

/** The buildings of a district past its lots, as one block that names how many it holds. */
export interface TownBlock {
  district: string;
  ids: string[];
  count: number;
  x: number;
  z: number;
  size: { width: number; depth: number; height: number };
}

export interface TownDistrict {
  id: string;
  label: string;
  index: number;
  colour: string;
  x: number;
  z: number;
  half: number;
  halfDepth: number;
  /** The buildings of this district that stand on their own. */
  buildings: string[];
  block: boolean;
}

/** A road between two buildings (or a block): every link the knowledge base states between them. */
export interface TownRoad {
  from: string;
  to: string;
  links: number;
  /** The links' confidence as the Map states it on a link: inferred when any of them is. */
  confidence: RuledEdge['confidence'];
  /** The district whose block an end is, when it is one. */
  fromBlock: string | null;
  toBlock: string | null;
  /** The districts its ends stand in. */
  fromDistrict: string;
  toDistrict: string;
  x: { from: number; to: number };
  z: { from: number; to: number };
}

export interface Town {
  buildings: TownBuilding[];
  blocks: TownBlock[];
  districts: TownDistrict[];
  roads: TownRoad[];
  factory: { x: number; z: number; width: number; depth: number; height: number };
  yard: { x: number; z: number; width: number; depth: number };
  /** The Mainworks line's colour: the factory's and the yard's, in the viewer's theme. */
  line: string;
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
}

const BLOCK_SIZE = { width: 13, depth: 13, height: 4 };
const FACTORY = { width: 22, depth: 10, height: 5 };
const YARD = { width: 11, depth: 8 };
interface Anchor { key: string; block: string | null; district: string; x: number; z: number }

/**
 * The town of a knowledge base on the layout engine's districts: each district's largest
 * {@link OWN_BUILDINGS} components stand on the engine's slot spiral in the engine's slot order, the
 * rest share one block; district lots sit on the engine's district spiral, packed row and column so
 * no two overlap; the factory and its yard stand south of the lots; links are roads. `theme` gives a
 * roof colour per district and the line's own colour.
 */
export function buildTown(knowledge: Knowledge, layout: ArchitectureLayout = layoutArchitecture(knowledge, null, { seed: knowledge.revision }), theme: Pick<MapThemeTokens, 'districts' | 'line'> = mapTheme(DEFAULT_MAP_PREFERENCE.theme)): Town {
  const largest = largestModuleLines(knowledge);
  const components = new Map(knowledge.components.map(component => [component.id, component]));
  const anchors = new Map<string, Anchor>();
  const colourOf = (district: { index: number }) => theme.districts[district.index % theme.districts.length]!;

  // 1. Buildings and blocks in their districts, on the layout engine's slot spiral, in the district's own coordinates.
  const buildings: TownBuilding[] = [];
  const blocks: TownBlock[] = [];
  const districts: TownDistrict[] = [];
  for (const district of layout.districts) {
    const placed = layout.placements.filter(entry => entry.district === district.id);
    const byLines = [...placed].sort((a, b) => components.get(b.id)!.size.lines - components.get(a.id)!.size.lines || a.slot - b.slot || a.id.localeCompare(b.id));
    // The engine's slot order keeps neighbours together, so the buildings keep it on their compact slots.
    const own = byLines.slice(0, OWN_BUILDINGS).sort((a, b) => a.slot - b.slot || a.id.localeCompare(b.id));
    const rest = byLines.slice(OWN_BUILDINGS).map(entry => entry.id);
    let half = MIN_LOT_HALF, halfDepth = MIN_LOT_HALF;
    own.forEach((entry, slot) => {
      const component = components.get(entry.id)!;
      const size = buildingSize(component.size.lines);
      const { gx, gy } = spiralCoord(slot);
      const x = gx * SLOT, z = gy * SLOT;
      buildings.push({ id: entry.id, name: component.name, label: component.name.split('/').pop()!, district: district.id, slot, shape: shapeOf(component, largest), lines: component.size.lines, main: byLines.indexOf(entry) < MAIN_PER_DISTRICT, size, x, z });
      anchors.set(entry.id, { key: entry.id, block: null, district: district.id, x, z });
      half = Math.max(half, Math.abs(x) + size.width / 2 + LOT_MARGIN);
      halfDepth = Math.max(halfDepth, Math.abs(z) + size.depth / 2 + LOT_MARGIN);
    });
    if (rest.length) {
      const { gx, gy } = spiralCoord(OWN_BUILDINGS);
      const x = gx * SLOT, z = gy * SLOT;
      blocks.push({ district: district.id, ids: rest, count: rest.length, x, z, size: BLOCK_SIZE });
      for (const id of rest) anchors.set(id, { key: `block:${district.id}`, block: district.id, district: district.id, x, z });
      half = Math.max(half, Math.abs(x) + BLOCK_SIZE.width / 2 + LOT_MARGIN);
      halfDepth = Math.max(halfDepth, Math.abs(z) + BLOCK_SIZE.depth / 2 + LOT_MARGIN);
    }
    districts.push({ id: district.id, label: district.label, index: district.index, colour: colourOf(district), x: 0, z: 0, half, halfDepth, buildings: own.map(entry => entry.id), block: rest.length > 0 });
  }

  // 2. District lots on the layout engine's district spiral: each column as wide and each row as deep as its widest lot, so no two lots overlap.
  const columnHalf = new Map<number, number>(), rowHalf = new Map<number, number>();
  for (const lot of districts) {
    const { gx, gy } = spiralCoord(lot.index);
    columnHalf.set(gx, Math.max(columnHalf.get(gx) ?? 0, lot.half));
    rowHalf.set(gy, Math.max(rowHalf.get(gy) ?? 0, lot.halfDepth));
  }
  const along = (cell: number, halves: Map<number, number>) => {
    const sign = Math.sign(cell);
    let at = 0;
    for (let step = sign; step !== cell + sign; step += sign) at += sign * ((halves.get(step - sign) ?? 0) + LOT_GAP + (halves.get(step) ?? 0));
    return at;
  };
  const byDistrict = new Map(districts.map(lot => [lot.id, lot]));
  for (const lot of districts) {
    const { gx, gy } = spiralCoord(lot.index);
    lot.x = along(gx, columnHalf);
    lot.z = along(gy, rowHalf);
  }
  for (const item of [...buildings, ...blocks, ...anchors.values()]) { item.x += byDistrict.get(item.district)!.x; item.z += byDistrict.get(item.district)!.z; }

  // 3. Roads: one per pair a link runs between, carrying every link the knowledge base states between them.
  const roads = new Map<string, TownRoad>();
  for (const edge of knowledge.edges as RuledEdge[]) {
    const from = anchors.get(edge.from), to = anchors.get(edge.to);
    if (!from || !to || from.key === to.key) continue;
    const [a, b] = [from, to].sort((left, right) => left.key.localeCompare(right.key));
    const key = `${a.key}->${b.key}`;
    const road = roads.get(key) ?? { from: a.key, to: b.key, links: 0, confidence: edge.confidence, fromBlock: a.block, toBlock: b.block, fromDistrict: a.district, toDistrict: b.district, x: { from: a.x, to: b.x }, z: { from: a.z, to: b.z } };
    road.links += 1;
    if (edge.confidence === 'inferred') road.confidence = 'inferred';
    roads.set(key, road);
  }

  // 4. The factory south of the lots and the yard beside it; then the whole base is centred on the origin.
  const minX = Math.min(...districts.map(lot => lot.x - lot.half)), maxX = Math.max(...districts.map(lot => lot.x + lot.half));
  const minZ = Math.min(...districts.map(lot => lot.z - lot.halfDepth)), maxZ = Math.max(...districts.map(lot => lot.z + lot.halfDepth));
  const factory = { x: (minX + maxX) / 2, z: maxZ + FACTORY_GAP + FACTORY.depth / 2, ...FACTORY };
  // The yard sits east of the factory, clear of the minimap's corner in the south-west.
  const yard = { x: factory.x + factory.width / 2 + LOT_GAP + YARD.width / 2, z: factory.z + (FACTORY.depth - YARD.depth) / 2, ...YARD };
  const left = Math.min(minX, factory.x - factory.width / 2), right = Math.max(maxX, yard.x + yard.width / 2);
  const shiftX = -(left + right) / 2, shiftZ = -(minZ + factory.z + factory.depth / 2) / 2;
  for (const item of [...districts, ...buildings, ...blocks, factory, yard]) { item.x += shiftX; item.z += shiftZ; }
  for (const road of roads.values()) { road.x.from += shiftX; road.x.to += shiftX; road.z.from += shiftZ; road.z.to += shiftZ; }

  return {
    buildings, blocks, districts, roads: [...roads.values()],
    factory, yard, line: theme.line,
    bounds: { minX: left - 4 + shiftX, maxX: right + 4 + shiftX, minZ: minZ - 4 + shiftZ, maxZ: factory.z + factory.depth / 2 + 4 },
  };
}

/** GY-5390: whether a road is drawn: only while one of its ends is hovered or selected (`ends`: building ids, `block:<district>` or `district:<district>` for any building in it); none on the whole base. */
export const roadShown = (road: Pick<TownRoad, 'from' | 'to' | 'fromDistrict' | 'toDistrict'>, ends: readonly (string | null | undefined)[]) => ends.some(end => end
  && (road.from === end || road.to === end || `district:${road.fromDistrict}` === end || `district:${road.toDistrict}` === end));

/** The building or block a selection names, for its roads; with nothing selected, the district the Map is zoomed to. */
export const selectedKey = (selection: MapSelection, zoom?: MapZoom) => selection?.kind === 'building' ? selection.id : selection?.kind === 'block' ? `block:${selection.id}`
  : !selection && zoom?.kind === 'district' ? `district:${zoom.id}` : null;

export type TagKind = 'district' | 'block' | 'selected' | 'hovered' | 'building';

export interface TagLabel {
  id: string;
  kind: TagKind;
  /** What the label reads on the page: district, block, factory, yard or building. */
  tag?: 'district' | 'block' | 'factory' | 'yard' | 'building';
  /** Where the label hangs from: the middle of its bottom edge, in CSS pixels of the view. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Among labels of one kind, the lower comes first. */
  order: number;
}

const KIND_ORDER: Record<TagKind, number> = { district: 0, block: 1, selected: 2, hovered: 3, building: 4 };

/**
 * Where each label goes so no two overlap (AC-4): districts' signs first and always, then the blocks',
 * the selected building's name, the hovered one's, then the names of the buildings around; a label
 * tries its place and a few steps up and down, and a building's name that finds none is left out.
 * `occupied` is what already stands on the view (the minimap, bottom left): no label is placed over it.
 * GY-5332: in a phone's view, up to {@link PHONE_WIDTH} wide, a label that meets another at its place is first slid
 * sideways by the least that clears it, inside the view, so the districts' signs stay in the rows of their lots instead
 * of stepping up or down over the base.
 */
export function placeLabels(labels: readonly TagLabel[], view: { width: number; height: number }, occupied: readonly { left: number; top: number; width: number; height: number }[] = []): Map<string, { left: number; top: number }> {
  const placed: { left: number; top: number; right: number; bottom: number }[] = occupied.map(box => ({ left: box.left, top: box.top, right: box.left + box.width, bottom: box.top + box.height }));
  const result = new Map<string, { left: number; top: number }>();
  const phone = view.width <= PHONE_WIDTH;
  const ordered = [...labels].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.order - b.order || a.id.localeCompare(b.id));
  /** What is already placed that a label of this size at `left`, `top` would overlap. */
  const meets = (left: number, top: number, label: TagLabel) => placed.filter(other => left < other.right && left + label.width > other.left && top < other.bottom && top + label.height > other.top);
  /** GY-5332: the least slide sideways, right or left, that clears `hits` and stays inside the view; none when there is none. */
  const slide = (left: number, top: number, label: TagLabel, hits: { right: number; left: number }[]): number | undefined => {
    const moves = [Math.max(...hits.map(other => other.right + 3 - left)), Math.min(...hits.map(other => other.left - 3 - label.width - left))]
      .filter(move => left + move >= 2 && left + move + label.width <= view.width - 2).sort((a, b) => Math.abs(a) - Math.abs(b));
    return moves.find(move => !meets(left + move, top, label).length);
  };
  for (const label of ordered) {
    const left = clamp(2, Math.max(2, view.width - label.width - 2), label.x - label.width / 2);
    const base = label.y - label.height;
    const step = label.height + 3;
    const offsets = [0, -step, step, -2 * step, 2 * step, -3 * step, 3 * step, -4 * step, 4 * step];
    // A district's sign, a block's, the selected building's name and the hovered one's always find a place: past their own steps they go on down the view until they do.
    if (label.kind !== 'building') for (let count = 5; base + count * step + label.height <= view.height; count++) offsets.push(count * step);
    for (const offset of offsets) {
      const top = base + offset;
      if (top < 0 || top + label.height > view.height) continue;
      // The label stands at its place, or slid beside what it meets (in a phone's view); else it tries its next step.
      const hits = meets(left, top, label);
      const at = !hits.length ? 0 : phone ? slide(left, top, label, hits) : undefined;
      if (at === undefined) continue;
      placed.push({ left: left + at, top, right: left + at + label.width, bottom: top + label.height });
      result.set(label.id, { left: left + at, top });
      break;
    }
  }
  return result;
}

/** The stations of the Mainworks line, as the factory's board lists them. */
export const LINE_STATIONS = ['Ready', 'Build', 'Review', 'Merge', 'Gate', 'Live'] as const;
export type LineStation = typeof LINE_STATIONS[number];
/** The factory board's counts: the six stations, and GY-5459 the items held behind a reverted dependency, shown only while there are any. */
export type StationCounts = Record<LineStation | 'Held', number>;
export const FACTORY_ID = 'mainworks-line';

/** How the Map can be placed: the whole base, or one district's lot. */
export type MapZoom = { kind: 'campus' } | { kind: 'district'; id: string };
/** What the Map can have selected: a building, a district's block, the factory or the yard. */
export type MapSelection = { kind: 'building'; id: string } | { kind: 'block'; id: string } | { kind: 'factory' } | { kind: 'yard' } | null;

/** The label width a text of `text.length` characters takes at the Map's label size, before anything is measured. */
export const labelWidth = (text: string) => 18 + text.length * 7.1;

/** Whether `id` (a building, `block:<district>`, the factory or the yard) is what the Map has selected. */
export function isSelected(selection: MapSelection, id: string): boolean {
  return (selection?.kind === 'building' && selection.id === id) || (selection?.kind === 'block' && `block:${selection.id}` === id)
    || (selection?.kind === 'factory' && id === FACTORY_ID) || (selection?.kind === 'yard' && id === 'yard');
}

/** Where reaching `id` takes the Map: a building's card in its district, a district's lot for its block or its sign, the factory or the yard on the whole base. */
export function navigationFor(town: Pick<Town, 'buildings'>, id: string): { zoom: MapZoom; selection: MapSelection } {
  const building = town.buildings.find(entry => entry.id === id);
  if (building) return { zoom: { kind: 'district', id: building.district }, selection: { kind: 'building', id } };
  if (id.startsWith('block:')) return { zoom: { kind: 'district', id: id.slice('block:'.length) }, selection: { kind: 'block', id: id.slice('block:'.length) } };
  if (id.startsWith('district:')) return { zoom: { kind: 'district', id: id.slice('district:'.length) }, selection: null };
  return { zoom: { kind: 'campus' }, selection: id === 'yard' ? { kind: 'yard' } : { kind: 'factory' } };
}
export const LABEL_HEIGHT = 20;
/** How long a click waits for a second click, which would make it a double-click that flies instead. */
export const DOUBLE_CLICK_MS = 220;

export type View = { x: number; y: number; w: number; h: number };
/** A rectangle in the view's CSS pixels. */
export interface Box { left: number; top: number; width: number; height: number }

/**
 * The room the base has in a view of `size`: the side card (`insetRight` wide, on the right) and what covers the
 * scene's left side — the minimap in the corner bottom left, the status card top left (GY-5331) — leave it. The base
 * stands beside each cover or clear of it (below one at the top, above one at the bottom), whichever way holds it
 * largest, so nothing of the base stands under any of them.
 */
export function freeRegion(bounds: Town['bounds'], size: { width: number; height: number }, insetRight: number, covers: readonly Box[], gap = 12): Box {
  const right = Math.max(1, size.width - insetRight);
  const width = Math.max(1, bounds.maxX - bounds.minX), depth = Math.max(1, bounds.maxZ - bounds.minZ);
  let best: Box = { left: 0, top: 0, width: right, height: size.height }, bestScale = -Infinity;
  // Every way of clearing each cover, beside ones first so a tie keeps the base beside them.
  for (let way = 0; way < 2 ** covers.length; way++) {
    let left = 0, top = 0, bottom = size.height;
    covers.forEach((cover, index) => {
      if (!(way >> index & 1)) left = Math.max(left, cover.left + cover.width + gap);
      else if (cover.top + cover.height / 2 < size.height / 2) top = Math.max(top, cover.top + cover.height + gap);
      else bottom = Math.min(bottom, cover.top - gap);
    });
    const room: Box = { left, top, width: right - left, height: bottom - top };
    const scale = Math.min(room.width / width, room.height / depth);
    if (scale > bestScale) { best = room; bestScale = scale; }
  }
  return best;
}

/** The top left corner the page floats over the scene on a wide screen: the gate alarm while main is red, over the status card (GY-5120, GY-5331); on a phone it stacks under the scene. */
export const statusCardOf = (scene: Element) => scene.closest('[data-map-scene]')?.parentElement?.querySelector('[data-map-corner]') ?? null;

/** What covers the scene on the page, in `scene`'s own pixels: the minimap and the status card, each where it shows over the scene. */
export function coversOf(scene: Element, minimap: Element | null | undefined): Box[] {
  const here = scene.getBoundingClientRect();
  if (!here.height) return [];
  return [minimap, statusCardOf(scene)].flatMap(element => {
    const rect = element?.getBoundingClientRect();
    if (!rect?.height || rect.right <= here.left || rect.left >= here.right || rect.bottom <= here.top || rect.top >= here.bottom) return [];
    return [{ left: rect.left - here.left, top: rect.top - here.top, width: rect.width, height: rect.height }];
  });
}

/** The view, of `size`'s shape, that holds `bounds` with a margin inside `room`, centred there. */
export function frameBounds(bounds: Town['bounds'], room: Box, size: { width: number; height: number }, margin = 0.06): View {
  const width = Math.max(1, bounds.maxX - bounds.minX), depth = Math.max(1, bounds.maxZ - bounds.minZ);
  const scale = Math.max(1e-6, Math.min(room.width * (1 - margin * 2) / width, room.height * (1 - margin * 2) / depth));
  return {
    x: (bounds.minX + bounds.maxX) / 2 - (room.left + room.width / 2) / scale,
    y: (bounds.minZ + bounds.maxZ) / 2 - (room.top + room.height / 2) / scale,
    w: size.width / scale, h: size.height / scale,
  };
}

/** Context attributes the 3D renderer requests; the availability check passes the same ones so both agree. */
export const WEBGL_ATTRIBUTES: WebGLContextAttributes = { antialias: true, powerPreference: 'low-power' };

/** Whether this browser can draw the 3D scene (Three.js requires WebGL 2). Server-side rendering has no canvas, so it draws the 2D view. */
export function webglAvailable(): boolean {
  if (typeof document === 'undefined') return false;
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('webgl2', WEBGL_ATTRIBUTES);
  context?.getExtension('WEBGL_lose_context')?.loseContext();
  return Boolean(context);
}

/** What hovering `id` (a building, `block:<district>`, the factory or the yard) says. */
export interface HoverCard {
  id: string;
  name: string;
  colour: string;
  purpose: string;
  detail: string;
  /** A building's links as one line, "depends on N / used by M" (GY-5112); nothing for the rest. */
  links: string | null;
  /** Who holds an item that changes it (GY-5112). */
  working: Figure[];
  /** Its last three merged items (GY-5112). */
  recent: KnowledgeComponent['recent'];
}

const shapeWords: Record<Shape, string> = {
  tower: 'a tower, for control and loops', warehouse: 'a warehouse, for a large core module', tanks: 'tanks, for storage', plant: 'a plant, for gates and deploy',
  depot: 'a depot, for launch and install', office: 'an office, for a service or interface', hut: 'a hut, for a small module',
};

/** GY-5112: a building's hover summary read from the knowledge base and live overlays. */
export interface BuildingHoverCardData {
  id: string;
  name: string;
  purpose: string;
  dependsOn: number;
  usedBy: number;
  working: Figure[];
  recent: KnowledgeComponent['recent'];
}

export function buildingHoverCardData(knowledge: Pick<Knowledge, 'components' | 'edges'>, figures: readonly Figure[], id: string): BuildingHoverCardData | null {
  const component = knowledge.components.find(entry => entry.id === id);
  if (!component) return null;
  const dependsOn = new Set(knowledge.edges.filter(edge => edge.from === id && edge.to !== id).map(edge => edge.to)).size;
  const usedBy = new Set(knowledge.edges.filter(edge => edge.to === id && edge.from !== id).map(edge => edge.from)).size;
  const working = figures.filter(figure => figure.counts.some(entry => entry.building === id));
  const recent = (component.recent ?? []).slice(0, 3);
  return { id: component.id, name: component.name, purpose: component.purpose, dependsOn, usedBy, working, recent };
}

export function hoverCard(town: Town, knowledge: Pick<Knowledge, 'components' | 'edges'>, figures: readonly Figure[], waiting: number, lineTotal: number, id: string): HoverCard | null {
  const lotOf = (district: string) => town.districts.find(entry => entry.id === district)!;
  const plain = { links: null as string | null, working: [] as Figure[], recent: [] as KnowledgeComponent['recent'] };
  const building = town.buildings.find(entry => entry.id === id);
  if (building) {
    const summary = buildingHoverCardData(knowledge, figures, id);
    return {
      id: building.id, name: building.name, colour: lotOf(building.district).colour,
      purpose: summary?.purpose ?? '',
      detail: `${building.lines.toLocaleString('en-US')} lines · ${shapeWords[building.shape]}`,
      links: summary ? `depends on ${summary.dependsOn} / used by ${summary.usedBy}` : null,
      working: summary?.working ?? [],
      recent: summary?.recent ?? [],
    };
  }
  const block = town.blocks.find(entry => `block:${entry.district}` === id);
  if (block) return { id, name: `${block.count} more in ${lotOf(block.district).label}`, colour: lotOf(block.district).colour, purpose: `The smaller buildings of ${lotOf(block.district).label} share one block. Click to list them.`, detail: `${block.count} buildings`, ...plain };
  if (id === FACTORY_ID) return { id, name: 'Mainworks line', colour: town.line, purpose: 'Every item on the line, from the same snapshot as the Work page.', detail: `${lineTotal} item${lineTotal === 1 ? '' : 's'}`, ...plain };
  if (id === 'yard') return { id, name: 'Waiting yard', colour: town.line, purpose: waiting ? `${waiting} released item${waiting === 1 ? '' : 's'} with no files yet. A crate leaves when dispatch picks an account for it.` : 'Released items with no files yet wait here.', detail: `${waiting} waiting`, ...plain };
  // A building the shown revision no longer has: nothing to say.
  return null;
}

/** What the 3D scene and the 2D view both draw, and how they hand a click back to the page. */
export interface SceneProps {
  town: Town;
  /** The knowledge base the town was built from: what each building is for and what it links to. */
  knowledge: Pick<Knowledge, 'components' | 'edges'>;
  figures: readonly Figure[];
  /** GY-5119: "stuck 42m" for each item the stall detector names, by key: its bot tilts and dims under a red tag. */
  stuck: Readonly<Record<string, string>>;
  zoom: MapZoom;
  selection: MapSelection;
  /** Items waiting in the yard: released or claimed with no files yet. */
  waiting: number;
  /** The factory's board: the items at each station of the line, and those held behind a reverted dependency. */
  stations: StationCounts;
  lineTotal: number;
  /** Each building's size class as the layout engine names it (shed, house, hall, tower). */
  sizeClasses: Readonly<Record<string, string>>;
  /** Changes whenever the view should fly to its zoom and selection. */
  focus: number;
  /** The minimap's mark for where the camera looks, which the scene keeps at its target. */
  cameraMark?: { current: SVGGElement | null };
  /** The minimap itself, in the corner bottom left: the base takes the room it and the status card leave, and no label is placed over either. */
  minimap?: { current: SVGSVGElement | null };
  /** GY-5118: whether anything may move — a flight glides and the base is alive; never under prefers-reduced-motion or while paused, when a flight jumps and nothing is drawn but on change. */
  motion: boolean;
  onNavigate(zoom: MapZoom, selection: MapSelection): void;
}

/** How high a building of `shape` rises for its size's height: where its name hangs and its record on the page ends. */
export function shapeTop(shape: Shape, size: { width: number; depth: number; height: number }): number {
  const { width, depth, height } = size;
  switch (shape) {
    case 'tower': return height * 1.27 + 4.7;
    case 'warehouse': return height * 0.6 + depth * 0.2;
    case 'tanks': return height * 0.55 + width * 0.2;
    case 'plant': return height * 1.75;
    case 'depot': return height * 0.55;
    case 'hut': return height * 1.05;
    default: return height + 1.15;
  }
}

/** What the two views both need of the knowledge base to draw the same town: changes only when what is drawn would. */
export function knowledgeFingerprint(knowledge: Pick<Knowledge, 'revision' | 'components' | 'edges'>): string {
  return `${knowledge.revision}\n${knowledge.components.map(component => `${component.id}\t${component.name}\t${component.district}\t${component.size.lines}\t${component.purpose}\t${component.kind}\t${component.tables?.length ?? ''}\t${component.deploy?.wings.length ?? ''}`).join('\n')}\n${knowledge.edges.map(edge => `${edge.from}>${edge.to}\t${edge.kind}\t${edge.confidence}\t${edge.table ?? ''}`).join('\n')}`;
}

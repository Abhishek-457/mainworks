import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { Figure } from '../../src/architecture/overlays';
import {
  FACTORY_ID, LABEL_HEIGHT, PHONE_WIDTH, hoverCard, isSelected as selected, labelWidth, navigationFor, placeLabels, roadShown, selectedKey, frameBounds, freeRegion, coversOf, statusCardOf,
  type Box, type MapSelection, type MapZoom, type SceneProps, type TagKind, type TagLabel, type TownBuilding, type View,
} from './map-town';
import { FactoryBoard, Hover } from './map-parts';

/**
 * GY-5117: the Map's 2D view — the same town from above, a little from the south-east, drawn with SVG
 * so a browser without WebGL has it (AC-3). The same districts, buildings, blocks, factory, yard and
 * roads as the 3D scene, the same labels under the same rule, the same clicks. The base takes the room
 * the side card and the minimap leave; the factory's board is the page's own, so its six station counts
 * never pile up whatever the zoom. GY-5332: on a phone the whole base names its districts only, as the 3D scene does.
 */

/** How far a building's roof rises up-left for its height: the town seen from above. */
const RISE = 0.32;
/** A label's text size in CSS pixels, whatever the zoom. */
const FONT = 12;
const SIGN_HEIGHT = 22;
/** The width, in town units, of the box under a building that names who is changing it: one slot. */
const FIGURE_BOX = 13;

/** What a thing on the base answers — a hover, a click, a double-click and the keyboard's focus — in the SVG and on the page's board alike. */
type Handlers = Record<'onPointerEnter' | 'onPointerLeave' | 'onFocus' | 'onBlur', () => void> & { onClick: (event: ReactMouseEvent) => void };
/** The district's colour, for the stylesheet: every part of what stands in the lot is tinted from it. */
const style = (colour: string): CSSProperties => ({ '--lot': colour } as CSSProperties);

export default function MapScene2D({ town, knowledge, figures, stuck, zoom, selection, waiting, stations, lineTotal, sizeClasses, focus, cameraMark, minimap, motion, onNavigate, insetRight = 0 }: SceneProps & { insetRight?: number }) {
  const host = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const board = useRef<HTMLButtonElement>(null);
  // The view needs a shape before the scene is measured: a plain one stands in for the first moment (and for a page rendered on the server).
  const [size, setSize] = useState({ width: 1280, height: 720 });
  /** What covers the scene: the minimap bottom left and the status card top left. */
  const [covers, setCovers] = useState<Box[]>([]);
  const [hovered, setHovered] = useState<string | null>(null);
  const [labels, setLabels] = useState<Map<string, { left: number; top: number }>>(new Map());
  /** The factory board's size on the page, read once it shows; until then a guess from its text. */
  const [boardSize, setBoardSize] = useState({ width: labelWidth(`Mainworks line · ${lineTotal}`) + 80, height: 50 });
  const drag = useRef<{ x: number; y: number; view: View } | null>(null);
  const swallowClick = useRef(false);
  const flight = useRef(0);

  useEffect(() => {
    const element = host.current!;
    const measure = () => {
      setSize({ width: element.clientWidth, height: element.clientHeight });
      const next = coversOf(element, minimap?.current);
      setCovers(current => JSON.stringify(current) === JSON.stringify(next) ? current : next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    // The status card grows as what needs the owner loads: the base is fitted to the room it leaves.
    const statusCard = statusCardOf(element);
    if (statusCard) observer.observe(statusCard);
    measure();
    return () => observer.disconnect();
  }, [minimap]);
  useLayoutEffect(() => {
    const element = board.current;
    if (element?.offsetWidth && (element.offsetWidth !== boardSize.width || element.offsetHeight !== boardSize.height)) setBoardSize({ width: element.offsetWidth, height: element.offsetHeight });
  });

  // The side card covers the scene's right side on a wide screen, the minimap its corner bottom left and the status card its top left: the base takes the largest room they leave.
  const room = useMemo(() => freeRegion(town.bounds, size, insetRight, covers), [town, size, insetRight, covers]);
  const elementShape = size.width / size.height;
  const home = useMemo(() => frameBounds(town.bounds, room, size), [town, room, size]);
  const lots = useMemo(() => new Map(town.districts.map(lot => [lot.id, lot])), [town]);
  /** The view `width` units wide with the host's shape, whose centre of interest `(x, z)` sits in the middle of the room. */
  const around = (x: number, z: number, width: number): View => {
    const scale = size.width / width, h = width * size.height / size.width;
    return { x: x - (room.left + room.width / 2) / scale, y: z - (room.top + room.height / 2) / scale, w: width, h };
  };
  /** Where the view goes for a zoom and selection: the whole base, else the selected building or block, else the district's lot. */
  const targetFor = (at: MapZoom, picked: MapSelection): View => {
    if (at.kind === 'campus') return home;
    const width = Math.max(home.w * 0.2, 46);
    if (picked?.kind === 'building' || picked?.kind === 'block') {
      const x = picked.kind === 'building' ? town.buildings.find(entry => entry.id === picked.id)?.x : town.blocks.find(entry => entry.district === picked.id)?.x;
      const z = picked.kind === 'building' ? town.buildings.find(entry => entry.id === picked.id)?.z : town.blocks.find(entry => entry.district === picked.id)?.z;
      if (x !== undefined && z !== undefined) return around(x, z, width);
    }
    const lot = town.districts.find(entry => entry.id === at.id);
    return lot ? around(lot.x, lot.z, Math.max(lot.half, lot.halfDepth) * 2 * 1.6) : home;
  };
  // The view starts where its zoom and selection put it, so even a page rendered before any effect draws the right base.
  const [view, setView] = useState<View>(() => targetFor(zoom, selection));
  // The view is resized, or the base is redrawn from a new knowledge base: the view snaps to where it was going.
  useEffect(() => { cancelAnimationFrame(flight.current); setView(targetFor(zoom, selection)); }, [home]); // eslint-disable-line react-hooks/exhaustive-deps
  // A click, a link or the Whole base button: the view flies there — or, with motion off, jumps.
  useEffect(() => {
    const target = targetFor(zoom, selection), from = view;
    cancelAnimationFrame(flight.current);
    if (!motion) { setView(target); return; }
    const started = performance.now(), duration = 650;
    const step = (now: number) => {
      const t = Math.min(1, (now - started) / duration), eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      setView({ x: from.x + (target.x - from.x) * eased, y: from.y + (target.y - from.y) * eased, w: from.w + (target.w - from.w) * eased, h: from.h + (target.h - from.h) * eased });
      if (t < 1) flight.current = requestAnimationFrame(step);
    };
    flight.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(flight.current);
  }, [focus]); // eslint-disable-line react-hooks/exhaustive-deps

  // The wheel zooms around the pointer and does not scroll the page.
  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const bounds = element.getBoundingClientRect();
      cancelAnimationFrame(flight.current);
      setView(current => {
        const w = Math.min(home.w * 1.3, Math.max(home.w * 0.12, current.w * (event.deltaY > 0 ? 1.18 : 1 / 1.18))), h = w / elementShape;
        const px = (event.clientX - bounds.left) / bounds.width, py = (event.clientY - bounds.top) / bounds.height;
        return { x: current.x + (current.w - w) * px, y: current.y + (current.h - h) * py, w, h };
      });
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [home.w, elementShape]);

  const near = view.w <= home.w * 0.55;
  // GY-5703: the scale the SVG draws at — it is drawn at the measured size and fits the view by its smaller scale — so text sized by it is FONT px in every frame, even one drawn before the view catches up with a resize.
  const scale = Math.min(size.width / view.w, size.height / view.h);
  // The minimap's mark shows where the view looks and how much it holds.
  useEffect(() => {
    const mark = cameraMark?.current;
    if (!mark) return;
    const [dot, ring] = mark.children as unknown as [SVGCircleElement | undefined, SVGCircleElement | undefined];
    mark.setAttribute('transform', `translate(${view.x + view.w / 2},${view.y + view.h / 2})`);
    ring?.setAttribute('r', String(view.w / 2));
    dot?.setAttribute('r', String(Math.max(view.w / 60, 1.5)));
  }, [view, cameraMark]);
  const screen = (x: number, z: number) => ({ x: (x - view.x) / view.w * size.width, y: (z - view.y) / view.h * size.height });
  const selectedId = selection?.kind === 'building' ? selection.id : null;
  const isSelected = (id: string) => selected(selection, id);

  // Labels under the Map's one rule (AC-4): district signs always, a block's name and the factory's board always, the selected and the hovered building's, and the names of the buildings around once near; none over the minimap.
  useEffect(() => {
    if (!(scale > 0) || !size.width) return;
    const candidates: TagLabel[] = [];
    const push = (id: string, kind: TagKind, tag: TagLabel['tag'], x: number, z: number, text: string, order: number, box?: { width: number; height: number }) => {
      const point = screen(x, z);
      if (point.x < -30 || point.x > size.width + 30 || point.y < -30 || point.y > size.height + 30) return;
      candidates.push({ id, kind, tag, x: point.x, y: point.y, width: box?.width ?? labelWidth(text), height: box?.height ?? (kind === 'building' ? LABEL_HEIGHT : SIGN_HEIGHT), order });
    };
    for (const lot of town.districts) push(`district:${lot.id}`, 'district', 'district', lot.x, lot.z + lot.halfDepth + 2.2 + 5 / scale, lot.label, lot.index);
    for (const block of town.blocks) push(`block:${block.district}`, 'block', 'block', block.x, block.z - block.size.depth / 2 - RISE * block.size.height, `${block.count} more`, 0);
    push(FACTORY_ID, 'block', 'factory', town.factory.x, town.factory.z - town.factory.depth / 2 - RISE * town.factory.height, 'Mainworks line', 0, boardSize);
    if (waiting > 0) push('yard', 'block', 'yard', town.yard.x, town.yard.z - town.yard.depth / 2, `Waiting · ${Math.min(waiting, 99)}`, 1);
    const centre = { x: room.left + room.width / 2, y: room.top + room.height / 2 };
    for (const building of town.buildings) {
      const x = building.x, z = building.z - building.size.depth / 2 - RISE * building.size.height;
      if (building.id === selectedId) push(building.id, 'selected', 'building', x, z, building.label, 0);
      else if (building.id === hovered) push(building.id, 'hovered', 'building', x, z, building.label, 0);
      // GY-5330: a district's largest buildings are named on the whole base too; GY-5332: not on a phone, which has no room for them.
      else if (near || (size.width > PHONE_WIDTH && building.main)) {
        const point = screen(x, z);
        push(building.id, 'building', 'building', x, z, building.label, Math.round((point.x - centre.x) ** 2 + (point.y - centre.y) ** 2));
      }
    }
    setLabels(placeLabels(candidates, size, covers));
  }, [town, view, size, near, hovered, selectedId, scale, waiting, covers, boardSize, room]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (id: string) => { const next = navigationFor(town, id); onNavigate(next.zoom, next.selection); };
  // A click selects and flies at once; the second click of a double-click (detail > 1) is ignored so the view does not re-pick what moved under the pointer.
  const handlers = (id: string): Handlers => ({
    onPointerEnter: () => setHovered(id), onPointerLeave: () => setHovered(current => current === id ? null : current),
    onClick: event => { if (event.detail <= 1) pick(id); },
    onFocus: () => setHovered(id), onBlur: () => setHovered(current => current === id ? null : current),
  });
  const card = hovered ? hoverCard(town, knowledge, figures, waiting, lineTotal, hovered) : null;
  const anchor = (() => {
    const thing = hovered ? town.buildings.find(entry => entry.id === hovered) ?? (hovered === FACTORY_ID ? town.factory : hovered === 'yard' ? town.yard : town.blocks.find(entry => `block:${entry.district}` === hovered)) : undefined;
    if (!thing) return null;
    const extent = 'size' in thing ? thing.size : thing;
    const point = screen(thing.x + extent.width / 2, thing.z - extent.depth / 2);
    // The card stands beside the thing, its foot at the thing's roof: clear of the side card, and never below the view.
    const cardHeight = card ? 96 + (card.links ? 22 : 0) + (card.working.length ? 26 + card.working.length * 17 : 0) + (card.recent.length ? 26 + card.recent.length * 17 : 0) : 0;
    return { left: Math.max(4, Math.min(size.width - insetRight - 300, point.x + 10)), top: Math.max(4, Math.min(size.height - cardHeight - 4, point.y - 24 - cardHeight)) };
  })();

  const pointerDown = (event: ReactPointerEvent<SVGSVGElement>) => { if (event.button === 0) drag.current = { x: event.clientX, y: event.clientY, view }; };
  // A drag pans the view; the pointer may leave the scene while it does, so its move and release are read from the window.
  useEffect(() => {
    const move = (event: PointerEvent) => {
      const start = drag.current;
      if (!start) return;
      const dx = event.clientX - start.x, dy = event.clientY - start.y;
      if (!swallowClick.current && Math.hypot(dx, dy) < 4) return;
      swallowClick.current = true;
      cancelAnimationFrame(flight.current);
      setView({ ...start.view, x: start.view.x - dx / (size.width / start.view.w), y: start.view.y - dy / (size.height / start.view.h) });
    };
    const up = () => { drag.current = null; };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    return () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
  }, [size.width, size.height]);
  const swallow = (event: ReactMouseEvent<SVGSVGElement>) => { if (swallowClick.current) { event.stopPropagation(); event.preventDefault(); swallowClick.current = false; } };

  /** Where a placed label sits in the town's units. */
  const placed = (id: string, text: string, height = LABEL_HEIGHT) => {
    const box = labels.get(id);
    if (!box || !(scale > 0)) return null;
    return { x: view.x + box.left / scale, y: view.y + box.top / scale, w: labelWidth(text) / scale, h: height / scale, cx: view.x + (box.left + labelWidth(text) / 2) / scale, baseline: view.y + (box.top + height - 5) / scale };
  };
  const sign = (id: string, text: string, colour: string, tag: TagLabel['tag'], attributes: Record<string, string> = {}) => {
    // A sign that has found no place yet keeps its name in the page, out of sight.
    const box = placed(id, text, SIGN_HEIGHT);
    return <g className="map-tag map-sign" data-tag={tag} data-tag-id={id.replace(/^(district|block):/, '')} {...attributes} {...handlers(id)}
      transform={box ? `translate(${box.x},${box.y})` : 'scale(0)'} display={box ? undefined : 'none'} role="button" tabIndex={0} aria-label={text}>
      <rect width={box?.w ?? 0} height={box?.h ?? 0} rx={(box?.h ?? 0) / 2} fill={colour}/>
      <text x={(box?.w ?? 0) / 2} y={(box?.h ?? 0) - 5 / scale} textAnchor="middle" style={{ fontSize: FONT / scale }}>{text}</text>
    </g>;
  };

  // Painted from the north-west back, so a building covers what stands behind its roof.
  const painted = [...town.buildings].sort((a, b) => a.z + a.x - (b.z + b.x));
  if (!(Number.isFinite(scale) && scale > 0)) return <div ref={host} className="map-canvas" data-map-canvas data-view="2d" data-zoom={zoom.kind} data-near="false" data-motion={motion ? 'on' : 'off'}/>;
  return <div ref={host} className="map-canvas" data-map-canvas data-view="2d" data-zoom={zoom.kind} data-near={near ? 'true' : 'false'} data-motion={motion ? 'on' : 'off'}>
    <svg ref={svg} className="map-flat" width={size.width} height={size.height} viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`} role="img" aria-label="The base from above"
      onPointerDown={pointerDown} onClickCapture={swallow} onDoubleClickCapture={swallow}>
      <rect x={view.x} y={view.y} width={view.w} height={view.h} className="map-ground"/>
      <g className="map-roads">
        {/* GY-5390: a road shows only while one of its ends is hovered or selected. */}
        {town.roads.map(road => { const shown = roadShown(road, [selectedKey(selection, zoom), hovered]); return <line key={`${road.from}->${road.to}`} className={road.confidence === 'inferred' ? 'map-road map-road-inferred' : 'map-road'}
          data-road={`${road.from}->${road.to}`} data-links={road.links} data-confidence={road.confidence} data-shown={shown} display={shown ? undefined : 'none'}
          x1={road.x.from} y1={road.z.from} x2={road.x.to} y2={road.z.to} strokeWidth={0.45 + 0.14 * Math.min(4, road.links)}/>; })}
      </g>
      {town.districts.map(lot => <g key={lot.id} data-lot={lot.id} className="map-district" style={style(lot.colour)} role="button" tabIndex={-1} aria-label={`${lot.label} district`}
        onClick={() => onNavigate({ kind: 'district', id: lot.id }, null)} onPointerEnter={() => setHovered(`district:${lot.id}`)} onPointerLeave={() => setHovered(current => current === `district:${lot.id}` ? null : current)}>
        <rect className="map-zone" x={lot.x - lot.half} y={lot.z - lot.halfDepth} width={lot.half * 2} height={lot.halfDepth * 2} rx={1.6}/>
        <rect className="map-kerb" x={lot.x - lot.half} y={lot.z - lot.halfDepth} width={lot.half * 2} height={lot.halfDepth * 2} rx={1.6}/>
      </g>)}
      {town.blocks.map(block => <g key={block.district} data-block={block.district} data-count={block.count} data-x={block.x} data-z={block.z}
        className={isSelected(`block:${block.district}`) ? 'map-block selected' : 'map-block'} style={style(lots.get(block.district)!.colour)}
        transform={`translate(${block.x},${block.z})`} {...handlers(`block:${block.district}`)} role="button" tabIndex={0} aria-label={`${block.count} more buildings in ${lots.get(block.district)!.label}`}>
        <polygon className="map-wall" points={`${-block.size.width / 2},${block.size.depth / 2} ${block.size.width / 2},${block.size.depth / 2} ${block.size.width / 2 - RISE * block.size.height},${block.size.depth / 2 - RISE * block.size.height} ${-block.size.width / 2 - RISE * block.size.height},${block.size.depth / 2 - RISE * block.size.height}`}/>
        <rect className="map-roof" x={-block.size.width / 2 - RISE * block.size.height} y={-block.size.depth / 2 - RISE * block.size.height} width={block.size.width} height={block.size.depth} rx={0.5}/>
      </g>)}
      <g data-factory-body="true" data-x={town.factory.x} data-z={town.factory.z}
        className={isSelected(FACTORY_ID) ? 'map-factory selected' : 'map-factory'} style={style(town.line)} transform={`translate(${town.factory.x},${town.factory.z})`}
        {...handlers(FACTORY_ID)} role="button" tabIndex={0} aria-label="The Mainworks line">
        <rect className="map-footprint" x={-town.factory.width / 2} y={-town.factory.depth / 2} width={town.factory.width} height={town.factory.depth} rx={0.8}/>
        <polygon className="map-wall" points={`${-town.factory.width / 2},${town.factory.depth / 2} ${town.factory.width / 2},${town.factory.depth / 2} ${town.factory.width / 2 - RISE * town.factory.height},${town.factory.depth / 2 - RISE * town.factory.height} ${-town.factory.width / 2 - RISE * town.factory.height},${town.factory.depth / 2 - RISE * town.factory.height}`}/>
        <rect className="map-roof" x={-town.factory.width / 2 - RISE * town.factory.height} y={-town.factory.depth / 2 - RISE * town.factory.height} width={town.factory.width} height={town.factory.depth} rx={0.8}/>
      </g>
      <g data-yard="true" data-count={waiting} className={isSelected('yard') ? 'map-yard selected' : 'map-yard'} style={style(town.line)} transform={`translate(${town.yard.x},${town.yard.z})`}
        {...handlers('yard')} role="button" tabIndex={0} aria-label="The waiting yard">
        <rect className="map-yard-body" x={-town.yard.width / 2} y={-town.yard.depth / 2} width={town.yard.width} height={town.yard.depth} rx={0.8}/>
        {Array.from({ length: Math.min(12, waiting) }, (_, index) => <rect key={index} className="map-crate" x={-town.yard.width / 2 + 0.8 + (index % 6) * 1.7} y={-town.yard.depth / 2 + 0.8 + Math.floor(index / 6) * 1.9} width={1.3} height={1.3} rx={0.2}/>)}
      </g>
      {painted.map(building => <FlatBuilding key={building.id} building={building} colour={lots.get(building.district)!.colour} figures={figures} stuck={stuck} scale={scale}
        selected={isSelected(building.id)} hovered={hovered === building.id} sizeClass={sizeClasses[building.id]} {...handlers(building.id)}/>)}
      <g className="map-labels">
        {town.districts.map(lot => sign(`district:${lot.id}`, lot.label, lot.colour, 'district', { 'data-district': lot.id, 'data-tag-id': lot.id }))}
        {town.blocks.map(block => sign(`block:${block.district}`, `${block.count} more`, lots.get(block.district)!.colour, 'block', { 'data-tag-id': block.district }))}
        {waiting > 0 && sign('yard', `Waiting · ${Math.min(waiting, 99)}`, town.line, 'yard', { 'data-tag-id': 'yard' })}
        {town.buildings.map(building => {
          // A name that has found no place yet (far, neither hovered nor selected) stays in the page, out of sight.
          const box = placed(building.id, building.label);
          return <text key={building.id} className={building.id === selectedId ? 'map-tag map-building-label selected' : 'map-tag map-building-label'} data-tag="building" data-tag-id={building.id}
            x={box?.cx ?? 0} y={box?.baseline ?? 0} textAnchor="middle" style={{ fontSize: FONT / scale }} display={box ? undefined : 'none'} {...handlers(building.id)}>{building.label}</text>;
        })}
      </g>
    </svg>
    {/* The factory's board is the page's own, placed like every other label: its six station counts are laid out by the page, never by the view's scale. */}
    <div className="map-overlay map-overlay-flat">
      <FactoryBoard ref={board} lineTotal={lineTotal} stations={stations} aria-pressed={isSelected(FACTORY_ID)} {...handlers(FACTORY_ID)}
        style={{ display: labels.get(FACTORY_ID) ? undefined : 'none', transform: (() => { const spot = labels.get(FACTORY_ID); return spot ? `translate(${spot.left.toFixed(1)}px,${spot.top.toFixed(1)}px)` : undefined; })() }}
        data-x={town.factory.x} data-z={town.factory.z}/>
    </div>
    {card && anchor && <div className="map-tip" data-map-tooltip data-map-hover-card={card.id} role="tooltip" style={{ left: anchor.left, top: anchor.top }}><Hover card={card}/></div>}
  </div>;
}

/** One building from above: its footprint, its walls and its roof rising up-left with its role's mark, and under it who is changing it. */
function FlatBuilding({ building, colour, figures, stuck, scale, selected, hovered, sizeClass, ...events }: { building: TownBuilding; colour: string; figures: readonly Figure[]; stuck: Readonly<Record<string, string>>; scale: number; selected: boolean; hovered: boolean; sizeClass?: string } & Handlers) {
  const { width: w, depth: d, height: h } = building.size;
  const rise = RISE * h;
  const here = figures.filter(figure => figure.at === building.id);
  const markers = figures.filter(figure => figure.at !== building.id && figure.counts.some(entry => entry.building === building.id));
  const lines = here.reduce((sum, figure) => sum + 1 + (stuck[figure.key] ? 1 : 0) + (figure.previous ? 1 : 0) + (figure.contested.length ? 1 : 0), 0) + markers.length;
  return <g data-building={building.id} data-name={building.name} data-district={building.district} data-main={building.main} data-shape={building.shape} data-lines={building.lines}
    data-width={w} data-depth={d} data-height={h} data-x={building.x} data-z={building.z} data-size-class={sizeClass}
    className={selected ? 'map-building selected' : hovered ? 'map-building hovered' : 'map-building'} style={style(colour)} transform={`translate(${building.x},${building.z})`}
    role="button" tabIndex={0} aria-label={`${building.name}: ${building.lines.toLocaleString('en-US')} lines`} aria-pressed={selected} {...events}>
    <rect className="map-footprint" x={-w / 2} y={-d / 2} width={w} height={d} rx={0.4}/>
    <polygon className="map-wall" points={`${-w / 2},${d / 2} ${w / 2},${d / 2} ${w / 2 - rise},${d / 2 - rise} ${-w / 2 - rise},${d / 2 - rise}`}/>
    <polygon className="map-wall map-wall-side" points={`${w / 2},${-d / 2} ${w / 2},${d / 2} ${w / 2 - rise},${d / 2 - rise} ${w / 2 - rise},${-d / 2 - rise}`}/>
    <rect className="map-roof" x={-w / 2 - rise} y={-d / 2 - rise} width={w} height={d} rx={0.4}/>
    <Glyph shape={building.shape} x={-rise} y={-rise} w={w} d={d}/>
    {lines > 0 && <foreignObject className="map-figure-box" x={-FIGURE_BOX / 2} y={d / 2 + 2} width={FIGURE_BOX} height={lines * 11 / scale}>
      <div className="map-figures" style={{ fontSize: `${9 / scale}px`, lineHeight: `${11 / scale}px` }}>
        {here.map(figure => <div key={`${figure.key}-${figure.role}`} className={stuck[figure.key] ? 'map-figure stuck' : 'map-figure'} data-figure={figure.key}>
          {stuck[figure.key] && <div className="map-stuck" data-stuck={figure.key}>{figure.key} · {stuck[figure.key]}</div>}
          <div className="map-figure-line" title={`${figure.role} ${figure.name}`}>{figure.role} {figure.name}</div>
          {figure.previous && <div className="map-figure-line map-figure-note" title={`previously ${figure.previous}`}>previously {figure.previous}</div>}
          {figure.contested.length > 0 && <div className="map-figure-line map-figure-note contested" title={`Shared file: ${figure.contested.join(', ')}`}>Shared file: {figure.contested.join(', ')}</div>}
        </div>)}
        {markers.map(figure => <div key={`${figure.key}-${figure.role}`} className="map-figure-line map-marker" data-marker={figure.key} title={`${figure.key} ${figure.title}`}>◆ {figure.key}</div>)}
      </div>
    </foreignObject>}
  </g>;
}

/** The mark a building's role leaves on its roof, the way the 3D scene's shapes read from above. */
function Glyph({ shape, x, y, w, d }: { shape: TownBuilding['shape']; x: number; y: number; w: number; d: number }) {
  switch (shape) {
    case 'tanks': return <g className="map-glyph map-glyph-tanks">{[-0.22, 0.22].flatMap(a => [-0.22, 0.22].map(b => <circle key={`${a}${b}`} cx={x + a * w} cy={y + b * d} r={w * 0.17} fill="none" strokeWidth={1.2}/>))}</g>;
    case 'tower': return <rect className="map-glyph map-glyph-tower" x={x - w * 0.2} y={y - d * 0.24} width={w * 0.4} height={d * 0.48} fill="none" strokeWidth={1.2}/>;
    case 'plant': return <g className="map-glyph map-glyph-plant">{[-0.18, 0.18].map(a => <circle key={a} cx={x + a * w} cy={y - d * 0.1} r={w * 0.1} fill="none" strokeWidth={1.2}/>)}<rect x={x - w * 0.3} y={y + d * 0.12} width={w * 0.6} height={d * 0.14} fill="none" strokeWidth={1.2}/></g>;
    case 'depot': return <g className="map-glyph map-glyph-depot">{[-0.28, 0, 0.28].map(a => <rect key={a} x={x + a * w - w * 0.1} y={y - d * 0.28} width={w * 0.2} height={d * 0.56} fill="none" strokeWidth={1.2}/>)}<rect x={x - w * 0.4} y={y + d * 0.36} width={w * 0.8} height={d * 0.1} fill="none" strokeWidth={1.2}/></g>;
    case 'warehouse': return <g className="map-glyph map-glyph-warehouse">{[-0.25, 0, 0.25].map(a => <path key={a} d={`M${x + a * w - w * 0.12},${y + d * 0.3} l${w * 0.12},${-d * 0.6} l${w * 0.12},${d * 0.6}`} fill="none" strokeWidth={1.2}/>)}<rect x={x - w * 0.2} y={y + d * 0.36} width={w * 0.4} height={d * 0.1} fill="none" strokeWidth={1.2}/></g>;
    case 'hut': return <path className="map-glyph map-glyph-hut" d={`M${x - w * 0.3},${y + d * 0.3} L${x},${y - d * 0.3} L${x + w * 0.3},${y + d * 0.3} Z`} fill="none" strokeWidth={1.2}/>;
    default: return <g className="map-glyph map-glyph-office">{[-0.15, 0.15].map(a => <rect key={a} x={x + a * w - w * 0.1} y={y - d * 0.1} width={w * 0.2} height={d * 0.2} fill="none" strokeWidth={1.2}/>)}<circle cx={x + w * 0.28} cy={y - d * 0.22} r={w * 0.08} fill="none" strokeWidth={1.2}/></g>;
  }
}
